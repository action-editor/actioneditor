/**
 * The still a 3090 makes for editor_generate_image and editor_compose_image.
 * Batch, the nudity check, face match, required text, background cutout, and the
 * per-person body hold all live here so a Lightning studio runs the same job.
 */

import { randomInt } from "node:crypto";
import { composeWorkflowName } from "./comfy-bundle-status.mjs";
import { STILL_TIMEOUT_MS } from "./comfy-jobs.mjs";
import { applyRequiredText, extendEditedStill, removeStillBackground, splitReferenceRoles } from "./frame-extend.mjs";
import { gateGeneratedBatch } from "./gate-still.mjs";
import { chooseReferenceUrls } from "./reference-choose.mjs";
import { pickBackgroundIndex, promptForPhotoEdit, splitGeneratePrompt } from "./reference-pick.mjs";

function composeEditPrompt(job) {
	const scene = job.args?.scenePrompt;
	if (typeof scene === "string" && scene.trim()) return splitGeneratePrompt(scene).edit;
	return job.args?.editPrompt || job.args?.prompt;
}

function photoEditPrompt(job) {
	return promptForPhotoEdit(job.args?.scenePrompt, job.args?.prompt);
}

function stillRecipeFrom(produced, job) {
	const recipe =
		produced?.generationRecipe && typeof produced.generationRecipe === "object"
			? { ...produced.generationRecipe }
			: null;
	if (!recipe) return null;
	const callerPrompt = String(job.args?.scenePrompt || job.args?.prompt || "").trim();
	if (callerPrompt) recipe.prompt = callerPrompt;
	if (typeof job.args?.replayOf === "string" && job.args.replayOf) recipe.replayOf = job.args.replayOf;
	if (Array.isArray(job.args?.images) && job.args.images.length) {
		recipe.images = job.args.images.filter((url) => typeof url === "string");
	}
	if (typeof job.args?.shape === "string" && !recipe.shape) recipe.shape = job.args.shape;
	return recipe;
}

/** The largest seed, and the seed of picture `index` in a batch: the app's lib/image/seed.ts. */
const SEED_MAX = 0xffffffff;
function seedAt(first, index) {
	return ((first - 1 + index) % SEED_MAX) + 1;
}

/**
 * The saved graphs hold seed 1, so a job that names none would draw the same picture every time, and
 * a batch the same picture `count` times. Each job draws from its own seed, each picture from the next.
 *
 * @returns {Promise<{
 *   mode: "compose" | "txt2img",
 *   contentType: string,
 *   backgroundRemoved: boolean,
 *   discarded: object[],
 *   generationRecipe: { seed?: number, prompt?: string, width?: number, height?: number, replayOf?: string, images?: string[], shape?: string } | null,
 *   kept: { bytes: Uint8Array, nsfw: boolean, face: number | null, body: number | null, png: boolean }[],
 * }>}
 */
export async function runStillJob(given, deps) {
	const asked = Math.floor(Number(given?.args?.seed));
	const firstSeed = asked > 0 ? seedAt(asked, 0) : randomInt(1, SEED_MAX + 1);
	const job = { ...given, args: { ...(given?.args ?? {}), seed: firstSeed } };
	const runLockedWorkflow = deps?.runLockedWorkflow;
	const fetchBytes = deps?.fetchBytes;
	const reportProgress = typeof deps?.reportProgress === "function" ? deps.reportProgress : () => {};
	if (typeof runLockedWorkflow !== "function") throw new Error("Still job has no workflow runner.");
	if (typeof fetchBytes !== "function") throw new Error("Still job has no download.");

	const imageCount =
		job.tool === "editor_generate_image"
			? Math.min(16, Math.max(1, Math.round(Number(job.args?.count) || 1)))
			: 1;
	const stillWorkflow = job.tool === "editor_compose_image" ? composeWorkflowName(job.args?.editModel) : "txt2img";
	const refImages = Array.isArray(job.args?.images)
		? job.args.images.filter((url) => typeof url === "string" && url.trim())
		: [];
	const extendPlan = job.args?.extendFrame?.plan;
	const keepScene = Boolean(job.args?.keepScene);
	const finish = { backgroundRemoved: false };
	const pickRefs =
		job.tool === "editor_compose_image" &&
		refImages.length > 1 &&
		(keepScene || extendPlan === "sides" || extendPlan === "ends");
	const chosenRefs = pickRefs
		? await chooseReferenceUrls(job.args?.scenePrompt || job.args?.prompt, refImages, fetchBytes)
		: refImages;
	const multiStill = job.tool === "editor_compose_image" && keepScene && chosenRefs.length > 1;
	let suppliedPlate = null;
	let platePeople = null;
	const explicitBackground =
		job.tool === "editor_compose_image" &&
		typeof job.args?.backgroundImage === "string" &&
		job.args.backgroundImage.trim();
	if (explicitBackground) {
		const raw = await fetchBytes(job.args.backgroundImage.trim());
		const sourceUrls = refImages.filter((url) => url !== job.args.backgroundImage.trim());
		const people = [];
		for (const url of sourceUrls) {
			const bytes = await fetchBytes(url);
			if (bytes?.length) people.push(Buffer.from(bytes));
		}
		if (!raw?.length) throw new Error("Could not download the background photo.");
		if (!people.length) throw new Error("Add a photo to pull onto the background.");
		suppliedPlate = Buffer.from(raw);
		platePeople = people;
	} else if (job.tool === "editor_compose_image" && chosenRefs.length > 1) {
		const roles = await splitReferenceRoles(chosenRefs, fetchBytes);
		const plateAt = pickBackgroundIndex(
			roles.map((item) => item?.role ?? null),
			`${job.args?.scenePrompt ?? ""} ${job.args?.prompt ?? ""}`,
		);
		const people = roles.filter((item, index) => item && index !== plateAt && item.role !== "plate");
		if (plateAt != null && roles[plateAt]?.bytes && people.length) {
			suppliedPlate = roles[plateAt].bytes;
			platePeople = people.map((item) => item.bytes);
		}
	}
	const runStill = (inputs) => {
		// An outpaint (frame extend) keeps the plate's pixels through klein's inpaint
		// latent; the 2511 graph has none, so those passes stay on klein.
		const name = inputs?.workflow || (inputs?.outpaintMask ? composeWorkflowName() : stillWorkflow);
		// Every pass of the job draws from its seed (a graph with no seed leaves it out).
		const rest = { seed: firstSeed, ...(inputs ?? {}) };
		delete rest.workflow;
		return runLockedWorkflow({
			name,
			inputs: rest,
			timeoutMs: STILL_TIMEOUT_MS,
		});
	};
	const produced = suppliedPlate
		? {
				bytes: await extendEditedStill({
					editedBytes: platePeople[0],
					subjects: platePeople,
					plateBytes: suppliedPlate,
					reframePlate: job.args?.reframePlate === true,
					frame: job.args.extendFrame ?? { plan: "sides" },
					jobId: job.jobId,
					backgroundPrompt: job.args?.backgroundPrompt,
					scenePrompt: job.args?.scenePrompt || job.args?.prompt,
					removeBackground: false,
					finish,
					runStill,
				}),
			}
		: multiStill
			? await (async () => {
					if (!chosenRefs.length) throw new Error("Could not download the reference photos.");
					const subjects = [];
					const editPrompt = composeEditPrompt(job);
					const placeOnly = editPrompt === "Keep each person from their own photo.";
					for (const url of chosenRefs) {
						reportProgress({
							progress: 40,
							message: placeOnly ? "Keeping each photo" : "Editing a reference at its own size",
							phase: "edit",
							stage: "creating",
							source: "worker",
						});
						try {
							if (placeOnly) {
								const bytes = await fetchBytes(url);
								if (bytes) subjects.push(Buffer.from(bytes));
								continue;
							}
							const one = await runStill({
								prompt: editPrompt,
								images: [url],
								skipComposeBodyLock: true,
								keepScene: true,
								holdPhysique: true,
								requireFace: false,
							});
							if (one?.bytes) subjects.push(one.bytes);
						} catch (err) {
							console.warn("[comfy] reference edit skipped:", err?.message ?? err);
						}
					}
					if (!subjects.length) throw new Error("same-size edit produced no image");
					reportProgress({
						progress: 88,
						message: "Building the new background",
						phase: "extend",
						stage: "creating",
						source: "worker",
					});
					return {
						bytes: await extendEditedStill({
							editedBytes: subjects[0],
							subjects,
							frame: job.args.extendFrame ?? { plan: "same" },
							jobId: job.jobId,
							backgroundPrompt: job.args?.backgroundPrompt,
							scenePrompt: job.args?.scenePrompt,
							removeBackground: job.args?.removeBackground === true,
							finish,
							runStill,
						}),
					};
				})()
			: extendPlan === "sides"
				? await (async () => {
						const url = chosenRefs[0];
						const raw = url ? await fetchBytes(url) : null;
						if (!raw?.length) throw new Error("Could not download the reference photo.");
						return { bytes: Buffer.from(raw) };
					})()
				: await runLockedWorkflow({
						name: stillWorkflow,
						inputs: {
							...(job.args ?? {}),
							...(extendPlan
								? {
										prompt: composeEditPrompt(job),
										images: chosenRefs,
										skipComposeBodyLock: true,
									}
								: {
										prompt: photoEditPrompt(job),
										images: chosenRefs,
										skipComposeBodyLock: true,
									}),
						},
						timeoutMs: STILL_TIMEOUT_MS,
						...(imageCount > 1 ? { progressBand: { lo: 10, hi: 10 + (1 / imageCount) * 78 } } : {}),
					});

	const contentType = produced?.contentType ?? "application/octet-stream";
	let bytes = produced?.bytes ?? null;
	if (
		!suppliedPlate &&
		!multiStill &&
		bytes &&
		job.tool === "editor_compose_image" &&
		(job.args?.extendFrame?.plan === "ends" ||
			job.args?.extendFrame?.plan === "sides" ||
			(keepScene && job.args?.scenePrompt))
	) {
		reportProgress({
			progress: 88,
			message:
				job.args?.extendFrame?.plan === "sides"
					? "Building the new background"
					: job.args?.extendFrame?.plan === "ends"
						? "Extending the frame"
						: "Placing people",
			phase: "extend",
			stage: "creating",
			source: "worker",
		});
		bytes = await extendEditedStill({
			editedBytes: bytes,
			frame: job.args.extendFrame ?? { plan: "same" },
			jobId: job.jobId,
			backgroundPrompt: job.args?.backgroundPrompt,
			scenePrompt: job.args?.scenePrompt,
			removeBackground: job.args?.removeBackground === true,
			finish,
			runStill,
		});
	}
	if (!bytes) throw new Error(`${stillWorkflow} produced no bytes`);
	const caption = String(job.args?.scenePrompt || job.args?.prompt || "");
	const wantClear = job.args?.removeBackground === true;
	if (wantClear && !finish.backgroundRemoved) {
		const matted = await removeStillBackground(bytes, runStill, job.jobId);
		bytes = matted.bytes;
		finish.backgroundRemoved = matted.removed;
	}
	bytes = await applyRequiredText(bytes, caption);
	const stills = [{ bytes, backgroundRemoved: finish.backgroundRemoved }];
	for (let i = 1; i < imageCount; i++) {
		const lo = 10 + (i / imageCount) * 78;
		const hi = 10 + ((i + 1) / imageCount) * 78;
		const more = await runLockedWorkflow({
			name: "txt2img",
			inputs: { ...job.args, seed: seedAt(firstSeed, i) },
			timeoutMs: STILL_TIMEOUT_MS,
			progressBand: { lo, hi },
		});
		if (more?.bytes) {
			let next = more.bytes;
			let removed = false;
			if (wantClear) {
				const matted = await removeStillBackground(next, runStill, job.jobId);
				next = matted.bytes;
				removed = matted.removed;
			}
			next = await applyRequiredText(next, caption);
			stills.push({ bytes: next, backgroundRemoved: removed });
		}
	}
	let refBytes = null;
	if (typeof job.args?.referenceImage === "string" && job.args.referenceImage) {
		try {
			refBytes = await fetchBytes(job.args.referenceImage);
		} catch {
			refBytes = null;
		}
	}
	const batch = await gateGeneratedBatch(stills, {
		referenceBytes: refBytes,
		minFace: job.args?.minFaceSimilarity,
		minBody: job.args?.minBodySimilarity,
		requireFace: job.args?.requireFace,
		// Stamped by the relay from the account's cloud nudity setting.
		strict: job.args?.__nudenetStrict === true,
	});
	reportProgress({
		progress: 97,
		message: "Saving",
		phase: "upload",
		stage: "saving",
		source: "worker",
	});
	const backgroundRemoved =
		job.args?.removeBackground === true && stills.length > 0 && stills.every((still) => still.backgroundRemoved);
	const kept = batch.kept.map((img) => {
		const src = stills.find((still) => still.bytes === img.bytes);
		return {
			bytes: img.bytes,
			nsfw: img.nsfw,
			face: img.face,
			body: img.body,
			png: Boolean(src?.backgroundRemoved),
		};
	});
	return {
		mode: job.tool === "editor_compose_image" ? "compose" : "txt2img",
		contentType,
		backgroundRemoved,
		discarded: batch.discarded,
		generationRecipe: stillRecipeFrom(produced, job),
		kept,
	};
}

/** Same part names a 3090 uses when it saves a batch. */
/**
 * @param {{ contentType?: string, kept?: { bytes?: Uint8Array, png?: boolean, nsfw?: boolean, face?: number | null, body?: number | null }[] }} still
 * @param {string} uploadUrl
 * @param {(url: string, bytes: Uint8Array, type: string) => Promise<string>} upload
 */
export async function uploadStillKeepers(still, uploadUrl, upload) {
	const kept = [];
	const rows = Array.isArray(still?.kept) ? still.kept : [];
	for (const [i, img] of rows.entries()) {
		const png = img.png === true;
		let url = null;
		if (uploadUrl && img.bytes && typeof upload === "function") {
			const target = new URL(uploadUrl);
			target.searchParams.set("part", String(i + 1));
			target.searchParams.set("ext", png ? "png" : "jpg");
			url = await upload(target.toString(), img.bytes, png ? "image/png" : still.contentType || "image/jpeg");
		}
		kept.push({ url, nsfw: img.nsfw, face: img.face, body: img.body });
	}
	return kept;
}
