/**
 * The account's jobs on this computer (the desktop ComfyUI plan,
 * stage 5). Signed in, the person can make this computer their account's own
 * GPU machine: the editor page links it (/api/worker/desktop-gpu-link, with its
 * session) and hands the answer here; while they are Available and Local AI has
 * something ready, this polls /api/worker/pending as `gpu-desktop-…`, runs the
 * plain stills it is given on the ComfyUI it uses (comfy.ts runFleetStill),
 * uploads the pictures and reports back, as the AWS panel does
 * (workers/gpu-panel/gpu-panel.mjs). Busy, off, or nothing ready: it stops
 * polling, and the row lapses so jobs go to the cloud again.
 *
 * It polls every 15 s. The poll says that it has nothing to run, and the site
 * may then leave this computer alone for a time (createQuiet in
 * workers/ai-image-video/src/wake-cadence.mjs). When the kinds of work it can
 * take change meanwhile, it polls at once, also when none is left.
 *
 * The worker token is kept encrypted with the system keychain (safeStorage).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { app, type IpcMainEvent, type IpcMainInvokeEvent, ipcMain, safeStorage } from "electron";
import {
	DESKTOP_TOOL_KIND,
	type DesktopFleetForm,
	desktopFleetForm,
	desktopRunsArgs,
	desktopProductMeshResult,
	desktopRunsInterview,
	desktopRunsProductMesh,
	desktopRunsScene,
	desktopRunsTalkingScene,
	productMeshImage,
	sceneSpeaks,
	desktopStillResult,
	desktopUpscaleResult,
	INTERVIEW_ON_DESKTOP,
	STILL_HOST_KIND,
	STILL_VISION_KIND,
	TALKING_KIND,
} from "../../lib/desktop/comfy/fleet-job";
import { STILL_FRAMES } from "../../workers/gpu-panel/panel-host.mjs";
import { uploadJobArtifact } from "../../workers/ai-image-video/src/artifact-upload.mjs";
import { answerWithinMs, createQuiet, createQuietLoop, isLastWrite, isUnansweredPatch, patchUntilAnswered } from "../../workers/ai-image-video/src/wake-cadence.mjs";
import { WAN_5B_KIND } from "../../lib/desktop/comfy/wan-5b";
import { inLocalQueue, localReadyKinds, runFleetProductMesh, runFleetStill, runFleetUpscale } from "./comfy";
import { ensureFaceVenv, hostReady, interviewToolsInstalled, runHostedInterview, runHostedScene, runHostedStill, visionInstalled } from "./comfy-jobs-host";
import { realEsrganPaths } from "./native/realesrgan";
import { log } from "./log";
import { linkAddressOk, linkBelongsToSite } from "../../lib/desktop/account-link";
import { liveOrigin } from "./origins";
import { secretsUnavailableReason } from "./secrets";

interface Link {
	instanceId: string;
	appBaseUrl: string;
	/** safeStorage-encrypted, base64. */
	token: string;
	available: boolean;
}

export interface FleetState {
	linked: boolean;
	available: boolean;
	instanceId: string | null;
	/** Kinds reported ready on the last poll; empty: not taking jobs. */
	readyKinds: string[];
	/** The job running now. */
	current: { jobId: string; tool: string; percent: number } | null;
	lastDone: { tool: string; at: number } | null;
	lastError: string | null;
}

const POLL_MS = 15_000;
/**
 * While a job runs, it checks in this often, whatever its progress (the
 * site's MACHINE_CHECKIN_MS, lib/mcp/job-staleness.ts). The first check-in
 * also tells the site so (checkInEveryMs), and the site then calls the job
 * stalled after two missed check-ins instead of the tool's long window.
 */
export const CHECK_IN_MS = 10_000;
/** Also removed by site.ts when the person switches site. */
const linkFile = () => path.join(app.getPath("userData"), "local-ai-account.json");

const state: FleetState = { linked: false, available: false, instanceId: null, readyKinds: [], current: null, lastDone: null, lastError: null };
let busy = false;

/** Whether the site left this computer alone. */
const quiet = createQuiet();
const poll = createQuietLoop({
	quiet,
	run: tick,
	delay: () => POLL_MS,
	look,
	lookMs: POLL_MS,
	onError: (err) => {
		state.lastError = err instanceof Error ? err.message : String(err);
	},
});

function readRawLink(): Link | null {
	try {
		const raw = JSON.parse(fs.readFileSync(linkFile(), "utf8")) as Partial<Link>;
		if (typeof raw.instanceId !== "string" || typeof raw.appBaseUrl !== "string" || typeof raw.token !== "string") return null;
		return { instanceId: raw.instanceId, appBaseUrl: raw.appBaseUrl, token: raw.token, available: raw.available === true };
	} catch {
		return null;
	}
}

/**
 * The saved link, only while it is for the site the app signs in to now
 * (site.ts). A link made on another site, or an older app's link to any other
 * address, is dropped with its token: jobs are taken from the chosen site and
 * no other, and its worker token is sent nowhere else.
 */
function readLink(): Link | null {
	const link = readRawLink();
	if (!link) return null;
	if (!linkBelongsToSite(link.appBaseUrl, liveOrigin())) {
		log("local-ai", "the account link was for another site: forgotten");
		forgetLink();
		return null;
	}
	return link;
}

/** Drop the link and its token, and stop polling. The site changed, or the person signed out. */
export function forgetLink(): string | null {
	const instanceId = readRawLink()?.instanceId ?? null;
	writeLink(null);
	poll.stop();
	return instanceId;
}

function writeLink(link: Link | null): void {
	if (!link) {
		fs.rmSync(linkFile(), { force: true });
	} else {
		fs.mkdirSync(path.dirname(linkFile()), { recursive: true });
		fs.writeFileSync(linkFile(), JSON.stringify(link, null, 2), { mode: 0o600 });
	}
	state.linked = Boolean(link);
	state.available = Boolean(link?.available);
	state.instanceId = link?.instanceId ?? null;
}

function tokenOf(link: Link): string {
	return safeStorage.decryptString(Buffer.from(link.token, "base64"));
}

/** The address a link may name (lib/desktop/account-link.ts). */
export { linkAddressOk };

function query(link: Link, kinds: string[]): URLSearchParams {
	return new URLSearchParams({
		instanceId: link.instanceId,
		gpuMode: "comfy",
		maxContexts: "1",
		contexts: busy ? "1" : "0",
		// The app routes an own machine by its own-gpu tag (lib/fleet/own-gpu.ts).
		imageTag: "own-gpu",
		appVersion: app.getVersion(),
		localKinds: kinds.join(","),
	});
}

/**
 * A write of the job's row. The one that ends the job is sent again while the site does not answer, and so
 * is the one that starts it (`again`). `skipped`: the site left it out, the job is not this computer's.
 */
async function patchJob(link: Link, body: Record<string, unknown>, again = isLastWrite(body)): Promise<{ skipped?: boolean }> {
	const send = async (): Promise<{ ok: boolean; status: number; error?: string; skipped?: boolean }> => {
		try {
			const res = await fetch(`${link.appBaseUrl}/api/worker/jobs?instanceId=${encodeURIComponent(link.instanceId)}`, {
				method: "PATCH",
				headers: { "content-type": "application/json", authorization: `Bearer ${tokenOf(link)}` },
				body: JSON.stringify({ ...body, instance_id: link.instanceId, claimed_by: link.instanceId }),
				signal: AbortSignal.timeout(answerWithinMs(body)),
			});
			const { skipped } = (await res.json().catch(() => ({}))) as { skipped?: boolean };
			return { ok: res.ok, status: res.status, skipped };
		} catch (err) {
			return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
		}
	};
	const reply = again ? await patchUntilAnswered(send, body, { log: (line) => log("local-ai", line) }) : await send();
	if (reply.ok) return reply;
	throw Object.assign(new Error(reply.error ?? `The job update was refused (${reply.status}).`), { unanswered: isUnansweredPatch(reply) });
}

/**
 * Writes that the job runs here, and says whether it does: not when another machine has it by now. Sent until
 * it is answered: a start may have landed without its answer, and the site gives a running job to nobody.
 */
async function startJob(link: Link, jobId: string, progress: number): Promise<boolean> {
	const reply = await patchJob(link, { jobId, status: "running", progress, progressMessage: "Starting on your computer" }, true);
	return reply.skipped !== true;
}

/**
 * Reports a failed job. Not one that is finished, when the site never answered the write that says so: most
 * errors are final, while a job nobody checks in on is run again.
 */
async function jobFailed(link: Link, jobId: string, err: unknown): Promise<void> {
	const message = err instanceof Error ? err.message : String(err);
	state.lastError = message;
	log("local-ai", `account job ${jobId} failed: ${message}`);
	if ((err as { unanswered?: boolean } | null)?.unanswered === true) return;
	await patchJob(link, { jobId, status: "error", error: message }).catch(() => {});
}

interface PendingJob {
	jobId?: string;
	tool?: string;
	args?: Record<string, unknown>;
	uploadUrl?: string | null;
}

async function download(url: string, file: string): Promise<void> {
	const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
	if (!res.ok) throw new Error(`A picture could not be downloaded (${res.status}).`);
	const bytes = new Uint8Array(await res.arrayBuffer());
	if (bytes.byteLength > 50 * 1024 * 1024) throw new Error("A picture is larger than 50 MB.");
	fs.writeFileSync(file, bytes);
}

async function runOne(link: Link, job: PendingJob): Promise<void> {
	const jobId = String(job.jobId);
	const tool = String(job.tool);
	if (tool === "editor_interview") {
		if (desktopRunsInterview(tool, job.args, { host: hostReady(), interview: interviewReady() })) return runInterview(link, job);
		await patchJob(link, { jobId, status: "error", error: "This computer does not run this interview; it goes back to the cloud." }).catch(() => {});
		return;
	}
	// A talking scene: the box's runSceneJob in the job host, its lines in the app's Kokoro, S2V on built-in nodes.
	if ((tool === "editor_animate_scene" || tool === "editor_animate_image") && sceneSpeaks(job.args ?? {})) {
		const kinds = state.readyKinds ?? [];
		if (!desktopRunsTalkingScene(tool, job.args, { host: hostReady(), s2v: kinds.includes(TALKING_KIND), klein: kinds.includes("image_edit") })) {
			await patchJob(link, { jobId, status: "error", error: "This computer does not run that job; it goes back to the cloud." }).catch(() => {});
			return;
		}
		return runBoxJob(link, job, "talking scene", runHostedScene);
	}
	if (tool === "editor_animate_image" || tool === "editor_generate_product_mesh") {
		const kinds = state.readyKinds ?? [];
		const takes =
			tool === "editor_animate_image"
				? desktopRunsScene(tool, job.args, { host: hostReady(), i2v: kinds.includes("i2v"), klein: kinds.includes("image_edit") })
				: desktopRunsProductMesh(tool, job.args, { mesh: kinds.includes("product_mesh") });
		if (!takes) {
			await patchJob(link, { jobId, status: "error", error: "This computer does not run that job; it goes back to the cloud." }).catch(() => {});
			return;
		}
		return tool === "editor_animate_image" ? runBoxJob(link, job, "animate image", runHostedScene) : runProductMesh(link, job);
	}
	if (!desktopRunsArgs(tool, job.args) && hostReady() && desktopRunsArgs(tool, job.args, { host: true, vision: visionInstalled() })) {
		return runHosted(link, job);
	}
	const form = desktopFleetForm(tool, job.args, STILL_FRAMES as readonly (readonly (string | number)[])[]);
	if ("error" in form) {
		await patchJob(link, { jobId, status: "error", error: form.error });
		return;
	}
	if (!(await startJob(link, jobId, 6))) return;
	busy = true;
	state.current = { jobId, tool, percent: 0 };
	log("local-ai", `account job ${jobId} (${tool}) started`);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "action-editor-account-job-"));
	try {
		const images: string[] = [];
		for (const [index, url] of form.imageUrls.entries()) {
			const file = path.join(dir, `ref${index + 1}`);
			await download(url, file);
			images.push(file);
		}
		let last = 0;
		if (form.kind === "upscale") {
			await runUpscale(link, jobId, job, form, images[0], dir);
			return;
		}
		const result = await runFleetStill(form.kind, form.fields, images, dir, (percent) => {
			if (state.current) state.current.percent = percent;
			if (percent - last < 10) return;
			last = percent;
			void patchJob(link, { jobId, status: "running", progress: Math.min(95, 10 + Math.round(percent * 0.8)), progressMessage: "Drawing on your computer" }).catch(() => {});
		});
		if (!result.ok) throw new Error(result.error);
		const urls: (string | null)[] = [];
		for (const [index, file] of result.files.entries()) {
			let target: string | null = null;
			if (job.uploadUrl) {
				const u = new URL(job.uploadUrl);
				u.searchParams.set("part", String(index + 1));
				u.searchParams.set("ext", file.type === "image/jpeg" ? "jpg" : file.type === "image/webp" ? "webp" : "png");
				target = u.toString();
			}
			urls.push(target ? await uploadJobArtifact(target, fs.readFileSync(file.path), file.type) : null);
		}
		if (!urls.some(Boolean)) throw new Error("The pictures were made but could not be uploaded.");
		await patchJob(link, {
			jobId,
			status: "done",
			result: desktopStillResult(tool, urls, {
				prompt: form.fields.prompt,
				...(result.seed ? { seed: result.seed } : {}),
				...(result.width ? { width: result.width } : {}),
				...(result.height ? { height: result.height } : {}),
			}),
		});
		state.lastDone = { tool, at: Date.now() };
		state.lastError = null;
		log("local-ai", `account job ${jobId} done (${urls.filter(Boolean).length} picture(s))`);
	} catch (err) {
		await jobFailed(link, jobId, err);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
		state.current = null;
		busy = false;
	}
}

/**
 * A still variant (keep-scene, a background plate, cutout, reference face,
 * held physique): the box's own still job, through the job host.
 */
async function runHosted(link: Link, job: PendingJob): Promise<void> {
	const jobId = String(job.jobId);
	const tool = String(job.tool);
	if (!(await startJob(link, jobId, 6))) return;
	busy = true;
	state.current = { jobId, tool, percent: 0 };
	log("local-ai", `account job ${jobId} (${tool}, box still job) started`);
	try {
		let last = 0;
		const still = await inLocalQueue((origin) =>
			runHostedStill({ jobId, tool, args: job.args ?? {} }, origin, (percent, message) => {
				if (state.current) state.current.percent = percent;
				if (percent - last < 10) return;
				last = percent;
				void patchJob(link, { jobId, status: "running", progress: Math.min(95, Math.max(6, percent)), progressMessage: message || "Drawing on your computer" }).catch(() => {});
			}),
		);
		// The box's own upload and result (controller.mjs): one part per kept still.
		const kept: { url: string | null; nsfw: boolean; face: number | null; body: number | null }[] = [];
		for (const [index, item] of still.kept.entries()) {
			let target: string | null = null;
			if (job.uploadUrl) {
				const u = new URL(job.uploadUrl);
				u.searchParams.set("part", String(index + 1));
				u.searchParams.set("ext", item.png ? "png" : "jpg");
				target = u.toString();
			}
			const url = target ? await uploadJobArtifact(target, item.bytes, item.png ? "image/png" : "image/jpeg") : null;
			if (url) kept.push({ url, nsfw: item.nsfw, face: item.face, body: item.body });
		}
		const recipe = still.generationRecipe as { seed?: number; width?: number; height?: number } | null;
		await patchJob(link, {
			jobId,
			status: "done",
			result: {
				ok: kept.length > 0,
				provider: "comfy",
				mode: still.mode,
				url: kept[0]?.url ?? null,
				kept,
				backgroundRemoved: still.backgroundRemoved,
				discarded: still.discarded,
				tool,
				ranOn: "desktop",
				...(recipe?.seed ? { seed: recipe.seed } : {}),
				...(recipe?.width ? { width: recipe.width } : {}),
				...(recipe?.height ? { height: recipe.height } : {}),
				...(recipe ? { generationRecipe: recipe } : {}),
			},
		});
		state.lastDone = { tool, at: Date.now() };
		state.lastError = null;
		log("local-ai", `account job ${jobId} done (${kept.length} picture(s), box still job)`);
	} catch (err) {
		await jobFailed(link, jobId, err);
	} finally {
		state.current = null;
		busy = false;
	}
}

let venvTried = false;

/** The interview's ambient beds are in (D19 keeps it off). */
function interviewReady(): boolean {
	return INTERVIEW_ON_DESKTOP && hostReady() && interviewToolsInstalled();
}

/**
 * A street interview: the box's own job (interview-job.mjs) through the job
 * host, its parts and video uploaded under the job's link as a box does, and
 * the box's own result (interviewResult). The box's progress (line previews
 * included) goes to the row as it comes.
 */
async function runInterview(link: Link, job: PendingJob): Promise<void> {
	return runBoxJob(link, job, "street interview", (j, origin, io) => runHostedInterview(j, origin, { esrgan: realEsrganPaths() }, io));
}

type BoxJobIo = Parameters<typeof runHostedScene>[2];

/**
 * A job the job host runs with the box's own code (an interview, an Animate
 * image): parts and the main file go under the job's upload link as a box
 * puts them, progress goes to the row as it comes, the result is the box's.
 */
async function runBoxJob(
	link: Link,
	job: PendingJob,
	what: string,
	run: (job: { jobId: string; tool: string; args: Record<string, unknown> }, origin: string, io: BoxJobIo) => Promise<Record<string, unknown>>,
): Promise<void> {
	const jobId = String(job.jobId);
	const tool = String(job.tool);
	if (!(await startJob(link, jobId, 3))) return;
	busy = true;
	state.current = { jobId, tool, percent: 0 };
	log("local-ai", `account job ${jobId} (${what}) started`);
	const target = (params: Record<string, string>): string | null => {
		if (!job.uploadUrl) return null;
		const u = new URL(job.uploadUrl);
		for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
		return u.toString();
	};
	try {
		let lastSent = 0;
		let lastParts = 0;
		let lastKey = "";
		const result = await inLocalQueue((origin) =>
			run({ jobId, tool, args: job.args ?? {} }, origin, {
				onProgress: (progress) => {
					const percent = Number(progress.progress) || 0;
					if (state.current) state.current.percent = percent;
					// A voice or clip that landed goes at once (the dialog shows it before the join); a plain percent at most every few seconds.
					// ComfyUI's step reports carry no parts: they keep the count the last report had.
					const parts = Array.isArray(progress.parts) ? progress.parts.length : lastParts;
					const key = `${progress.progress ?? ""}|${progress.message ?? ""}|${progress.value ?? ""}|${progress.max ?? ""}|${parts}`;
					if (key === lastKey) return;
					const now = Date.now();
					if (parts === lastParts && now - lastSent < 2000) return;
					lastKey = key;
					lastParts = parts;
					lastSent = now;
					void patchJob(link, { jobId, status: "running", progress }).catch(() => {});
				},
				uploadPart: async (part, bytes, contentType, ext) => {
					const url = target({ part, ext });
					return url ? uploadJobArtifact(url, bytes, contentType) : null;
				},
				uploadMain: async (bytes, contentType) => {
					const url = target({ ext: "mp4" });
					return url ? uploadJobArtifact(url, bytes, contentType) : null;
				},
			}),
		);
		await patchJob(link, { jobId, status: "done", result });
		state.lastDone = { tool, at: Date.now() };
		state.lastError = null;
		log("local-ai", `account job ${jobId} done (${what})`);
	} catch (err) {
		await jobFailed(link, jobId, err);
	} finally {
		state.current = null;
		busy = false;
	}
}

/** An account product 3D (TripoSR, D16): the photo is downloaded, the GLB goes up under the job's link. */
async function runProductMesh(link: Link, job: PendingJob): Promise<void> {
	const jobId = String(job.jobId);
	const tool = String(job.tool);
	if (!(await startJob(link, jobId, 6))) return;
	busy = true;
	state.current = { jobId, tool, percent: 0 };
	log("local-ai", `account job ${jobId} (product 3D) started`);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "action-editor-account-job-"));
	try {
		const photo = path.join(dir, "photo");
		await download(String(productMeshImage(job.args ?? {})), photo);
		const bytes = new Uint8Array(fs.readFileSync(photo));
		let last = 0;
		const out = await runFleetProductMesh(bytes, "", dir, (percent) => {
			if (state.current) state.current.percent = percent;
			if (percent - last < 10) return;
			last = percent;
			void patchJob(link, { jobId, status: "running", progress: Math.min(95, 10 + Math.round(percent * 0.8)), progressMessage: "Making the model on your computer" }).catch(() => {});
		});
		if (!out.ok) throw new Error(out.error);
		let target: string | null = null;
		if (job.uploadUrl) {
			const u = new URL(job.uploadUrl);
			u.searchParams.set("ext", "glb");
			target = u.toString();
		}
		const url = target ? await uploadJobArtifact(target, fs.readFileSync(out.file), "model/gltf-binary") : null;
		if (!url) throw new Error("The model was made but could not be uploaded.");
		await patchJob(link, { jobId, status: "done", result: desktopProductMeshResult(url) });
		state.lastDone = { tool, at: Date.now() };
		state.lastError = null;
		log("local-ai", `account job ${jobId} done (product 3D)`);
	} catch (err) {
		await jobFailed(link, jobId, err);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
		state.current = null;
		busy = false;
	}
}

/** An account upscale: the source is downloaded, Real-ESRGAN runs, the file goes up. */
async function runUpscale(link: Link, jobId: string, job: PendingJob, form: DesktopFleetForm, source: string, dir: string): Promise<void> {
	let last = 0;
	const out = await runFleetUpscale(source, form.video === true, form.fields, dir, (percent) => {
		if (state.current) state.current.percent = percent;
		if (percent - last < 10) return;
		last = percent;
		void patchJob(link, { jobId, status: "running", progress: Math.min(95, 10 + Math.round(percent * 0.8)), progressMessage: "Upscaling on your computer" }).catch(() => {});
	});
	if (!out.ok) throw new Error(out.error);
	let target: string | null = null;
	if (job.uploadUrl) {
		const u = new URL(job.uploadUrl);
		u.searchParams.set("ext", out.type === "video/mp4" ? "mp4" : "png");
		target = u.toString();
	}
	const url = target ? await uploadJobArtifact(target, fs.readFileSync(out.file), out.type) : null;
	if (!url) throw new Error("The upscaled file was made but could not be uploaded.");
	const scale = form.fields.scale ? Number(form.fields.scale) : null;
	await patchJob(link, { jobId, status: "done", result: desktopUpscaleResult(url, { width: out.width, height: out.height, scale }) });
	state.lastDone = { tool: "editor_upscale_video", at: Date.now() };
	state.lastError = null;
	log("local-ai", `account upscale ${jobId} done`);
}

/** The tools runOne knows: the stills and upscale, and the box jobs the job host runs. */
const BOX_JOB_TOOLS: ReadonlySet<string> = new Set(["editor_animate_image", "editor_animate_scene", "editor_generate_product_mesh", "editor_interview"]);
export const takesTool = (tool: string): boolean => Boolean(DESKTOP_TOOL_KIND[tool]) || BOX_JOB_TOOLS.has(tool);

/** The kinds of the account's work this computer can take now. */
async function readyKinds(): Promise<string[]> {
	let kinds = await localReadyKinds();
	if (kinds.length && hostReady() && kinds.includes("image_edit")) {
		kinds.push(STILL_HOST_KIND);
		if (visionInstalled()) kinds.push(STILL_VISION_KIND);
	}
	// A small Mac's 5B: the account's Animate image (stand-ups and shot changes need the 14B's end
	// frame) goes to the cloud or the account's own GPU machine; the editor's own button still runs here.
	if (kinds.includes(WAN_5B_KIND)) kinds = kinds.filter((kind) => kind !== "i2v" && kind !== WAN_5B_KIND);
	return kinds;
}

/** What this computer would report: the site is not asked. A job runs inside a turn of the loop, so a look never meets one. */
async function look(): Promise<{ idle: boolean; report: string }> {
	const link = readLink();
	return { idle: true, report: link?.available ? String(query(link, await readyKinds())) : "" };
}

async function tick(): Promise<void> {
	const link = readLink();
	if (!link?.available || busy) return;
	const kinds = await readyKinds();
	// The job host takes the still variants once its face venv is made (stage 7); made once, in the background.
	if (kinds.includes("image_edit") && !hostReady() && !venvTried) {
		venvTried = true;
		void ensureFaceVenv().catch((err) => log("local-ai", `face tools' Python not made: ${err instanceof Error ? err.message : err}`));
	}
	state.readyKinds = kinds;
	// Nothing ready: no poll, so the row lapses and the account's jobs run in the cloud. One poll
	// first when the site left this computer alone, or it would count on it until that time is over.
	if (!kinds.length && !quiet.silent) return;
	const params = query(link, kinds);
	const wish = quiet.ask({ idle: kinds.length > 0, report: String(params) });
	for (const [key, value] of Object.entries(wish ?? {})) params.set(key, String(value));
	const res = await fetch(`${link.appBaseUrl}/api/worker/pending?${params}`, {
		headers: { authorization: `Bearer ${tokenOf(link)}` },
		signal: AbortSignal.timeout(30_000),
	});
	if (res.status === 401) {
		state.lastError = "The account link was refused. Turn Available off and on again to link this computer anew.";
		return;
	}
	if (!res.ok) return;
	const body = (await res.json().catch(() => ({}))) as { comfyJobs?: PendingJob[] };
	const next = kinds.length ? (body.comfyJobs ?? []).find((job) => job?.jobId && job.tool && takesTool(job.tool)) : undefined;
	quiet.answer(body, Boolean(next));
	if (next) await runOne(link, next);
}

let checkInTimer: NodeJS.Timeout | null = null;
let checkedIn: { jobId: string; at: number } | null = null;

/** Every second: a check-in for the running job when one is due. Started with the poll loop. */
function ensureCheckIns(): void {
	if (checkInTimer) return;
	checkInTimer = setInterval(() => {
		const job = state.current;
		const link = readLink();
		if (!job || !link) {
			checkedIn = null;
			return;
		}
		const now = Date.now();
		const first = checkedIn?.jobId !== job.jobId;
		if (!first && now - (checkedIn?.at ?? 0) < CHECK_IN_MS) return;
		checkedIn = { jobId: job.jobId, at: now };
		// The first one says this app checks in; later ones keep the step as it is.
		void patchJob(link, first ? { jobId: job.jobId, status: "running", progress: { checkInEveryMs: CHECK_IN_MS } } : { jobId: job.jobId, status: "running" }).catch(
			() => {},
		);
	}, 1_000);
	checkInTimer.unref?.();
}

function startPolling(firstMs: number): void {
	ensureCheckIns();
	poll.start(firstMs);
}

/** Start polling if the person left it Available when the app last ran. */
export function startAccountJobs(): void {
	const link = readLink();
	writeLink(link);
	if (link?.available) startPolling(POLL_MS);
}

type Trusted = (event: IpcMainEvent | IpcMainInvokeEvent) => boolean;

export function registerAccountJobsIpc(trustedSender: Trusted): void {
	const guard =
		<A extends unknown[], R>(fn: (...args: A) => Promise<R> | R) =>
		async (event: IpcMainInvokeEvent, ...args: A): Promise<R | { ok: false; error: string }> => {
			if (!trustedSender(event)) return { ok: false, error: "not allowed" };
			try {
				return await fn(...args);
			} catch (err) {
				return { ok: false, error: err instanceof Error ? err.message : String(err) };
			}
		};
	ipcMain.handle("desktop:local-ai-account-state", guard(() => ({ ok: true as const, ...state })));
	// The page linked this computer (POST /api/worker/desktop-gpu-link): keep it and go Available.
	ipcMain.handle(
		"desktop:local-ai-account-link",
		guard((raw: unknown) => {
			const given = (raw ?? {}) as { instanceId?: unknown; controlToken?: unknown; appBaseUrl?: unknown };
			const instanceId = String(given.instanceId ?? "");
			const token = String(given.controlToken ?? "");
			const named = String(given.appBaseUrl ?? "").replace(/\/$/, "");
			// Jobs come from the site the app signs in to, whatever the page says: the address it
			// names must be that site's own, and the link keeps the site's origin.
			const appBaseUrl = liveOrigin();
			if (!/^gpu-desktop-[a-z0-9_-]+$/i.test(instanceId)) return { ok: false as const, error: "The link did not name this computer." };
			if (!/^[A-Za-z0-9_-]{16,}$/.test(token)) return { ok: false as const, error: "The link did not include a worker token." };
			if (!linkAddressOk(`${named}/`)) return { ok: false as const, error: "The link did not include the app's address." };
			if (!linkBelongsToSite(named, appBaseUrl) || !linkAddressOk(`${appBaseUrl}/`)) {
				log("local-ai", "an account link for another address than the chosen site: refused");
				return { ok: false as const, error: "The link is for another site than the one this app signs in to." };
			}
			const why = secretsUnavailableReason();
			if (why) return { ok: false as const, error: why };
			writeLink({ instanceId, appBaseUrl, token: safeStorage.encryptString(token).toString("base64"), available: true });
			state.lastError = null;
			startPolling(0);
			return { ok: true as const };
		}),
	);
	// Busy: stop taking jobs (the page also turns the row off). The link stays for Available again.
	ipcMain.handle(
		"desktop:local-ai-account-busy",
		guard(() => {
			const link = readLink();
			if (link) writeLink({ ...link, available: false });
			poll.stop();
			return { ok: true as const, instanceId: link?.instanceId ?? null };
		}),
	);
	// Sign out, or "Forget this computer": drop the link and its token.
	ipcMain.handle(
		"desktop:local-ai-account-forget",
		guard(() => ({ ok: true as const, instanceId: forgetLink() })),
	);
}
