/**
 * File generated keepers into the MCP account's My Files (HighLevel).
 * Stills (generate / compose) get no library row unless args.saveToLibrary
 * is set. Other media types are filed in the library folder Generated/.
 * Worker Comfy uploads stage in Supabase `fleet/{userId}/…` only because the
 * box cannot hold a GHL token; the canonical URL after this step is GHL —
 * except meshes, Blender object bakes, and set rooms: HighLevel rejects `.glb`,
 * so the model goes to a folder of the person's own storage (lib/storage/models.ts)
 * and is attached to the object or `user_sets` room named in the job args. With
 * no folder the result says so and keeps no address of ours.
 * Never persist discarded nude bytes.
 *
 * A HighLevel workflow's job (its arguments carry a save stamp, lib/storage/workflow-save.ts)
 * takes none of that: its files go to the stamp's place ({@link copyToWorkflowSave}) or the
 * job fails ({@link WorkflowSaveError}, which the callers turn into a failed job, never a
 * warning on a finished one). No My Files, no folder of the person's, no "Save to" pick.
 */

import { isBlenderObjectTool, isMeshGenerateTool } from "@/lib/fleet/features";
import { hasWorkflowSaveArg, WORKFLOW_SAVE_ARG, type WorkflowSave } from "@/lib/fleet/workflow-stamp";
import { parseGenerateShape, shapeFromDimensions } from "@/lib/image/gen";
import { recordGeneratePrompt } from "@/lib/image/generate-history";
import {
	dropFleetStagingObject,
	isFleetArtifactPath,
	parseSupabaseObjectUrl,
} from "@/lib/mcp/hosted-import";
import { LIVE_JOB_STATUSES } from "@/lib/mcp/job-queue";
import { stampDerived } from "@/lib/media/provenance";
import { isOwnFolderFileUrl, keepGeneratedModel } from "@/lib/storage/models";
import { outputFileOwner } from "@/lib/storage/output-destination";
import { requireWorkflowSave, saveWorkflowFile, WorkflowSaveError, workflowSaveHolds } from "@/lib/storage/workflow-save";
import { attachGeneratedMeshFromJob } from "@/lib/object/mesh-destination";
import { attachGeneratedRoomFromJob } from "@/lib/sets/room-destination";
import {
	fileGeneratedIntoMyFiles,
	fileGeneratedIntoOtherMyFiles,
	parseGeneratedSaveTo,
	type SavedToSummary,
	type SaveToOutcome,
	summarizeSaveTo,
} from "@/lib/storage/generated-save-to";
import { TRIAL_OUTPUT_KIND } from "@/lib/my-files/fallback";
import { isHighLevelFileHost, isOwnSupabaseStorageUrl, type OwnSupabaseConfig } from "@/lib/storage/urls";
import { POST_MEDIA_BUCKET_PRIVATE, POST_MEDIA_BUCKET_PUBLIC } from "@/lib/storage/post-media";
import { readUrlBytes, SERVER_COPY_MAX_BYTES, UrlReadError } from "@/lib/util/url-bytes";
import { requireGhlCdnUrl } from "@/lib/storage/urls";
import { jobMayWriteTake } from "@/lib/storyline/access";
import { uploadForUser } from "@/lib/my-files/upload";
import {
	ensureGeneratedFolder,
	resolveGenerateProjectId,
} from "./resolve-generate-project";
import type { SupabaseService } from "./types";
import { McpToolError } from "./types";
import { enrichToolResult, LANDS_ON_CLIP_ARG } from "./workflow";
import {
	generatedClipHasSpeech,
	skipTranscriptForGeneratedClip,
} from "./generated-transcript";
import { parseCloneVoiceId } from "@/lib/tts/cloned-voice-access";
import {
	parseTalkingStyle,
	voiceFaceWarning,
	voiceGenderOf,
	parseFaceGender,
} from "@/lib/avatar/talking-style";

export type GeneratedPersistSpec = {
	/** Project library row; null = My Files only (meshes are not image/video/audio). */
	mediaType: "image" | "video" | null;
	mime: string;
	ext: string;
	name: string;
};

export function generatedPersistSpec(
	tool: string,
): GeneratedPersistSpec | null {
	switch (tool) {
		case "editor_generate_image":
		case "editor_compose_image":
			return {
				mediaType: "image",
				mime: "image/jpeg",
				ext: "jpg",
				name: "Generated",
			};
		case "editor_animate_scene":
		case "editor_animate_image":
			return {
				mediaType: "video",
				mime: "video/mp4",
				ext: "mp4",
				name: "Generated scene",
			};
		case "editor_interview":
			return {
				mediaType: "video",
				mime: "video/mp4",
				ext: "mp4",
				name: "Street Interview",
			};
		case "editor_upscale_video":
			return {
				mediaType: "video",
				mime: "video/mp4",
				ext: "mp4",
				name: "Generated upscale",
			};
		case "editor_generate_mesh":
		case "editor_generate_product_mesh":
			return {
				mediaType: null,
				mime: "model/gltf-binary",
				ext: "glb",
				name: "Generated mesh",
			};
		case "set_generate_room":
			return {
				mediaType: null,
				mime: "model/gltf-binary",
				ext: "glb",
				name: "Generated room",
			};
		case "object_bake_blender":
		case "object_edit_mesh":
			return {
				mediaType: null,
				mime: "model/gltf-binary",
				ext: "glb",
				name: "Generated mesh",
			};
		default:
			return null;
	}
}

/** A tool whose result is a 3D model (.glb). */
function isModelTool(tool: string): boolean {
	return isMeshGenerateTool(tool) || tool === "set_generate_room" || isBlenderObjectTool(tool);
}

/** Removes every address of the model from a result whose model was not kept. */
function dropModelAddresses(raw: Record<string, unknown>): void {
	delete raw.url;
	delete raw.glbUrl;
	delete raw.kept;
	delete raw.keepers;
}

/**
 * A machine's staged file that is kept elsewhere by now, or that nothing keeps. With `staged` it goes once the job's
 * row is written ({@link dropStagedFiles}): a finish that could not be written is sent again, and copies it again.
 */
async function dropStaged(opts: { supabase: SupabaseService; userId: string; staged?: string[] }, url: string): Promise<void> {
	if (opts.staged) opts.staged.push(url);
	else await dropFleetStagingObject({ supabase: opts.supabase, url, userId: opts.userId });
}

/** Removes what {@link finalizeGeneratedMediaResult} left in `staged`. */
export async function dropStagedFiles(supabase: SupabaseService, userId: string, staged: readonly string[]): Promise<void> {
	await Promise.all([...new Set(staged)].map((url) => dropFleetStagingObject({ supabase, url, userId })));
}

/**
 * A room's filled-in wall photos, out of the box's staging into My Files like
 * any generated still. A photo that cannot be copied is left out.
 */
async function keepRoomPhotos(opts: {
	supabase: SupabaseService;
	userId: string;
	photos: unknown;
	ledgerKind: string;
	stagingOnly?: boolean;
	staged?: string[];
}): Promise<unknown> {
	if (!Array.isArray(opts.photos)) return opts.photos;
	const out: unknown[] = [];
	for (const [i, raw] of opts.photos.entries()) {
		const row = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
		const url = typeof row?.url === "string" ? row.url.trim() : "";
		if (!row || !url) continue;
		if (generatedFileRead(url, { userId: opts.userId }) !== "own") {
			out.push(row);
			continue;
		}
		try {
			const copied = await copyToFilesafe({
				userId: opts.userId,
				fileUrl: url,
				filename: `room-photo-${Date.now()}-${i + 1}.png`,
				mime: "image/png",
				ledgerKind: opts.ledgerKind,
				stagingOnly: opts.stagingOnly,
			});
			out.push({ ...row, url: copied.url });
			if (copied.url !== url) void dropStaged(opts, url);
		} catch (e) {
			console.warn("[sets] room photo not kept", e instanceof Error ? e.message : e);
		}
	}
	return out;
}

/** HighLevel's media API rejects `.glb` (`INVALID_FILE_TYPE`). */
export function generatedCopiesToFilesafe(tool: string): boolean {
	return (
		!isMeshGenerateTool(tool) &&
		tool !== "set_generate_room" &&
		!isBlenderObjectTool(tool)
	);
}

type KeeperIn = {
	url: string;
	nsfw?: boolean;
	face?: number | null;
	body?: number | null;
};

type KeeperOut = {
	mediaId: string | null;
	url: string;
	storage: string | null;
	/** The HighLevel file, when `mediaId` is a project row; a later re-file needs it. */
	ghlMediaId?: string | null;
	ghlLocationId?: string | null;
	face: number | null;
	body: number | null;
	nsfw: boolean;
	warning?: string;
};

/**
 * HighLevel's own copy of the file (either of its file hosts), not a
 * hosted=true bookmark that still points at the Supabase URL.
 */
export function isFilesafeCdnUrl(url: string): boolean {
	try {
		return isHighLevelFileHost(new URL(url).hostname);
	} catch {
		return false;
	}
}

/**
 * How the server may read a generated file's URL to copy it into My Files.
 *
 * - `own`: a storage object on this install's own Supabase, read as given, so
 *   an install whose Supabase sits on a private address (self-hosted, local)
 *   still copies its fleet staging objects.
 * - `public`: anything else, through the public-only reader
 *   (lib/util/url-bytes.ts → lib/rss/public-url.ts): an address that resolves to
 *   a private, loopback or link-local host is refused and every redirect is
 *   checked, so a reported result URL cannot make the server read an internal
 *   service and save the answer into someone's My Files.
 * - `refused`: `stagingOnly` (a result a worker machine reported through
 *   PATCH /api/worker/jobs) and our own storage outside that user's fleet
 *   staging, `post-media` `fleet/{userId}/…` (app/api/worker/artifact).
 */
export type GeneratedFileRead = "own" | "public" | "refused";

export function generatedFileRead(
	url: string,
	opts: { userId: string; stagingOnly?: boolean; supabase?: OwnSupabaseConfig },
): GeneratedFileRead {
	if (!isOwnSupabaseStorageUrl(url, opts.supabase)) return "public";
	if (!opts.stagingOnly) return "own";
	const parsed = parseSupabaseObjectUrl(url);
	if (!parsed) return "refused";
	if (parsed.bucket !== POST_MEDIA_BUCKET_PUBLIC && parsed.bucket !== POST_MEDIA_BUCKET_PRIVATE) return "refused";
	if (parsed.path.split("/").some((part) => part === ".." || part === ".")) return "refused";
	return isFleetArtifactPath(opts.userId, parsed.path) ? "own" : "refused";
}

/** The generated file's bytes, read as {@link generatedFileRead} allows. */
async function readGeneratedFile(
	url: string,
	opts: { userId: string; stagingOnly?: boolean },
): Promise<{ bytes: ArrayBuffer; contentType: string | null }> {
	const mode = generatedFileRead(url, opts);
	if (mode === "refused") {
		throw new McpToolError("The generated file is not in this job's staging storage, so it was not copied", 502);
	}
	try {
		return await readUrlBytes(url, {
			publicOnly: mode === "public",
			cap: SERVER_COPY_MAX_BYTES,
			timeoutMs: 90_000,
		});
	} catch (e) {
		if (e instanceof UrlReadError) {
			if (e.reason === "empty") throw new McpToolError("Generated file was empty", 502);
			throw new McpToolError(
				`Could not fetch generated file for My Files (${e.status ?? e.message})`,
				502,
			);
		}
		throw e;
	}
}

async function copyToFilesafe(opts: {
	userId: string;
	fileUrl: string;
	filename: string;
	mime: string;
	ledgerKind: string;
	/** A worker machine reported this URL: our own storage only in the user's fleet staging. */
	stagingOnly?: boolean;
}): Promise<{
	url: string;
	// Not on the seam yet: the callers below branch on "ghl" (a HighLevel file with an id) and treat any other store as a plain URL, keep in step with lib/storage/account/index.ts.
	storage: string;
	mediaId: string | null;
	/** The HighLevel location the copy went into, when it went into one. */
	locationId: string | null;
	bytes: number;
}> {
	if (isFilesafeCdnUrl(opts.fileUrl)) {
		return { url: opts.fileUrl, storage: "ghl", mediaId: null, locationId: null, bytes: 0 };
	}
	// Their page, or their own machine's, already saved it to a folder of theirs: that file is the
	// copy. The live server cannot fetch its own address, so every picture and clip a person's
	// Hugging Face made ended in "Could not fetch generated file for My Files", and what follows
	// the copy (the library row, the avatar scene's status) never ran (2026-12-25).
	if (outputFileOwner(opts.fileUrl) === opts.userId) {
		return { url: opts.fileUrl, storage: "own", mediaId: null, locationId: null, bytes: 0 };
	}
	const read = await readGeneratedFile(opts.fileUrl, { userId: opts.userId, stagingOnly: opts.stagingOnly });
	const bytes = read.bytes;
	const contentType = read.contentType || opts.mime;
	const uploaded = await uploadForUser({
		role: "output",
		internalUserId: opts.userId,
		filename: opts.filename,
		contentType,
		bytes,
		// The GPU work is done: save it even past the cap.
		checkRoom: false,
		ledgerKind: opts.ledgerKind,
	});
	return generatedCopyOf(uploaded, bytes.byteLength);
}

/**
 * What a generated file's copy is, from the upload that made it. Only a copy on HighLevel is held to
 * HighLevel's rules (its own storage, not a hosted bookmark). One in the user's Supabase My Files (shared
 * HighLevel was down) or in a folder of their own (Settings → Outputs: Google Drive, S3…) is already a
 * real copy: refusing it dropped every room photo and failed every generated still once an Outputs
 * folder was chosen, after the file had been saved (2026-12-22).
 */
export function generatedCopyOf(
	uploaded: { url: string; storage: string; ghl?: { mediaId: string; locationId: string } },
	byteLength: number,
): { url: string; storage: string; mediaId: string | null; locationId: string | null; bytes: number } {
	if (uploaded.storage !== "ghl") {
		return { url: uploaded.url, storage: uploaded.storage, mediaId: null, locationId: null, bytes: byteLength };
	}
	let url: string;
	try {
		url = requireGhlCdnUrl(uploaded.url, "generated persist");
	} catch (e) {
		throw new McpToolError(
			e instanceof Error ? e.message : "HighLevel persist failed",
			502,
		);
	}
	if (!isFilesafeCdnUrl(url)) {
		throw new McpToolError(
			"HighLevel did not copy the file onto its own storage (bookmark URLs are not a copy)",
			502,
		);
	}
	return {
		url,
		storage: "ghl",
		mediaId: uploaded.ghl?.mediaId ?? null,
		locationId: uploaded.ghl?.locationId ?? null,
		bytes: byteLength,
	};
}

type WorkflowCopyDeps = {
	holds?: typeof workflowSaveHolds;
	read?: (url: string, opts: { userId: string; stagingOnly: boolean }) => Promise<{ bytes: ArrayBuffer; contentType: string | null }>;
	save?: typeof saveWorkflowFile;
};

/**
 * A HighLevel workflow job's generated file, in the place its save stamp names.
 *
 * - Already there (the machine's page uploaded it with the stamp): kept as it is.
 * - A worker machine's staging copy (`fleet/{userId}/…`, app/api/worker/artifact) or a public
 *   address: the server reads it and writes it to the stamp's place. Hugging Face takes at
 *   most 16 MB this way, and a larger file fails saying so.
 * - Anywhere else of ours (another HighLevel location, an output address of another scope,
 *   our storage outside the job's staging): refused. A page that saved it there is older than
 *   save stamps, and a copy made now would leave the first one where a workflow's file never goes.
 *
 * Throws {@link WorkflowSaveError}; nothing else is tried.
 */
export async function copyToWorkflowSave(
	opts: { userId: string; save: WorkflowSave; fileUrl: string; filename: string; mime: string; ledgerKind: string },
	deps: WorkflowCopyDeps = {},
): Promise<{ url: string; storage: string; mediaId: string | null; locationId: string | null; bytes: number }> {
	const { save } = opts;
	const inLocation = save.target === "highlevel" ? save.location : null;
	if (await (deps.holds ?? workflowSaveHolds)(opts.userId, save, opts.fileUrl)) {
		return { url: opts.fileUrl, storage: save.target === "highlevel" ? "ghl" : "huggingface", mediaId: null, locationId: inLocation, bytes: 0 };
	}
	const where = save.target === "highlevel" ? `the HighLevel media library of location ${save.location}` : "the workflow's Hugging Face bucket";
	if (isFilesafeCdnUrl(opts.fileUrl) || isOwnFolderFileUrl(opts.fileUrl)) {
		throw new WorkflowSaveError(
			409,
			`The generated file was saved somewhere other than ${where}, where this workflow keeps its files, so the step failed. Reload the machine's page, then run the workflow step again.`,
		);
	}
	let read: { bytes: ArrayBuffer; contentType: string | null };
	try {
		// Our own storage only in this job's staging, whoever reported the address.
		read = await (deps.read ?? readGeneratedFile)(opts.fileUrl, { userId: opts.userId, stagingOnly: true });
	} catch (e) {
		throw new WorkflowSaveError(502, `The generated file could not be read to save it to ${where} (${e instanceof Error ? e.message : String(e)}), so the step failed.`);
	}
	const stored = await (deps.save ?? saveWorkflowFile)(opts.userId, save, {
		name: opts.filename,
		contentType: read.contentType || opts.mime,
		bytes: read.bytes,
		folder: "files",
		kind: opts.ledgerKind,
	});
	return {
		url: stored.url,
		storage: stored.storageType,
		mediaId: typeof stored.meta.ghl_media_id === "string" && stored.meta.ghl_media_id ? stored.meta.ghl_media_id : null,
		locationId: inLocation,
		bytes: read.bytes.byteLength,
	};
}

/**
 * The save stamp of a HighLevel workflow's job, checked for its user; null for any other job.
 * A stamp that does not check out throws: such a job's files are kept nowhere.
 */
export function workflowSaveOfJob(args: Record<string, unknown>, userId: string): WorkflowSave | null {
	return hasWorkflowSaveArg(args) ? requireWorkflowSave(args[WORKFLOW_SAVE_ARG], userId) : null;
}

/** The ledger kind for this job's files: a free-credit result never counts. */
async function ledgerKindFor(supabase: SupabaseService, jobId: string | undefined): Promise<string> {
	return (await paidWithTrialCredit(supabase, jobId)) ? TRIAL_OUTPUT_KIND : "generated";
}

/** Whether a free trial credit paid for this job (`trial_credit_usage.job_id`). */
async function paidWithTrialCredit(supabase: SupabaseService, jobId: string | undefined): Promise<boolean> {
	if (!jobId) return false;
	try {
		const { data } = await supabase.from("trial_credit_usage").select("id").eq("job_id", jobId).limit(1);
		return (data?.length ?? 0) > 0;
	} catch {
		return false;
	}
}

/**
 * The caller asked for a library row as well: `saveToLibrary: true`, or a
 * `projectId` from an older client (any value; the id is not read).
 */
function wantsLibraryRow(args: Record<string, unknown>): boolean {
	if (args.saveToLibrary === true) return true;
	return typeof args.projectId === "string" && args.projectId.trim() !== "";
}

/** Stills use My Files (and the editor Save-to picker). A library row is opt-in. */
function stillsSkipDefaultProject(tool: string | undefined): boolean {
	return tool === "editor_generate_image" || tool === "editor_compose_image";
}

export async function persistKeeperUrls(opts: {
	supabase: SupabaseService;
	userId: string;
	args: Record<string, unknown>;
	keepers: KeeperIn[];
	spec?: GeneratedPersistSpec;
	durationSec?: number | null;
	tool?: string;
	result?: Record<string, unknown> | null;
	/** The job that made these; a free-credit job's results never count toward storage. */
	jobId?: string;
	/** The URLs came from a worker machine: our own storage only in the user's fleet staging. */
	stagingOnly?: boolean;
	/** See {@link finalizeGeneratedMediaResult}. */
	staged?: string[];
}): Promise<{
	projectId: string | null;
	folderId: string | null;
	kept: KeeperOut[];
	/** How filing into the picked My Files folder went, when the job named one. */
	savedTo: SavedToSummary | null;
}> {
	const ledgerKind = await ledgerKindFor(opts.supabase, opts.jobId);
	const spec = opts.spec ??
		generatedPersistSpec("editor_generate_image") ?? {
			mediaType: "image" as const,
			mime: "image/jpeg",
			ext: "jpg",
			name: "Generated",
		};
	const intoLibrary = spec.mediaType === "image" || spec.mediaType === "video";

	let projectId: string | null = null;
	let folderId: string | null = null;
	if (
		intoLibrary &&
		!(stillsSkipDefaultProject(opts.tool) && !wantsLibraryRow(opts.args))
	) {
		projectId = await resolveGenerateProjectId(
			opts.supabase,
			opts.userId,
			opts.args,
		);
		folderId = await ensureGeneratedFolder(
			opts.supabase,
			projectId,
			opts.userId,
			typeof opts.args.folderId === "string" ? opts.args.folderId : null,
		);
	}

	const kept: KeeperOut[] = [];
	// A HighLevel workflow's job: the stamp's place for every file, and no "Save to" folder of the person's.
	const wf = workflowSaveOfJob(opts.args, opts.userId);
	const saveTo = wf ? null : parseGeneratedSaveTo(opts.args.saveTo);
	const outcomes: SaveToOutcome[] = [];
	// My Files may not be HighLevel: the folder the person chose for their uploads.
	// Not on the seam yet: asked by the store's id, keep in step with lib/storage/account/index.ts.
	const myFilesOnHighLevel = saveTo
		? await import("@/lib/storage/account").then(async (m) => (await m.myFilesStoreFor(opts.userId)).id === "highlevel")
		: true;

	for (const [i, k] of opts.keepers.entries()) {
		if (!k.url) continue;
		const filename = `${spec.name.toLowerCase().replace(/\s+/g, "-")}-${Date.now()}-${i + 1}.${spec.ext}`;
		// HighLevel refuses .glb: a folder of the person's own keeps the model.
		if (opts.tool && !generatedCopiesToFilesafe(opts.tool)) {
			if (wf) throw new WorkflowSaveError(422, "A workflow step cannot keep a 3D model: models go to a folder of the person's own, which a workflow's files never do.");
			let url = k.url;
			if (!isOwnFolderFileUrl(k.url)) {
				const read = await readGeneratedFile(k.url, { userId: opts.userId, stagingOnly: opts.stagingOnly });
				url = (
					await keepGeneratedModel({
						userId: opts.userId,
						filename,
						bytes: read.bytes,
						contentType: read.contentType || spec.mime,
						ledgerKind,
						where: `generated ${opts.tool}`,
					})
				).url;
				void dropStaged(opts, k.url);
			}
			kept.push({
				mediaId: null,
				url,
				storage: "own",
				face: k.face ?? null,
				body: k.body ?? null,
				nsfw: k.nsfw === true,
			});
			continue;
		}
		let copied = wf
			? await copyToWorkflowSave({ userId: opts.userId, save: wf, fileUrl: k.url, filename, mime: spec.mime, ledgerKind })
			: await copyToFilesafe({
					userId: opts.userId,
					fileUrl: k.url,
					filename,
					mime: spec.mime,
					ledgerKind,
					stagingOnly: opts.stagingOnly,
				});
		// Never refused here: the GPU work is done and the copy already made. It
		// counts toward the owner's usage like any other file, and the next upload
		// is the one a full account cannot make.
		if (copied.url !== k.url) void dropStaged(opts, k.url);

		// The copy above is the safety net; the folder copy replaces it only
		// once HighLevel lists it in the folder (lib/storage/generated-save-to.ts).
		if (saveTo) {
			const outcome = !myFilesOnHighLevel
				? await fileGeneratedIntoOtherMyFiles({ userId: opts.userId, saveTo, url: copied.url, name: filename, contentType: spec.mime })
				: copied.storage === "ghl" && copied.mediaId
					? await fileGeneratedIntoMyFiles({
							userId: opts.userId,
							saveTo,
							url: copied.url,
							ghlMediaId: copied.mediaId,
							locationId: copied.locationId,
							name: filename,
							contentType: spec.mime,
							ledgerKind,
							justUploaded: true,
						})
					: ({
							status: "failed",
							folderId: saveTo.folderId,
							error: "This picture has no My Files id to file from",
						} as const);
			outcomes.push(outcome);
			if (outcome.status === "filed") {
				copied = { ...copied, url: outcome.url, mediaId: outcome.ghlMediaId || null };
			}
		}

		let mediaId: string | null = copied.mediaId;
		let url = copied.url;
		if (intoLibrary && projectId) {
			const promptText =
				typeof opts.args.prompt === "string" ? opts.args.prompt.trim() : "";
			const styleText =
				typeof opts.args.style === "string" ? opts.args.style.trim() : "";
			const displayName = promptText
				? opts.keepers.length > 1
					? `${promptText.slice(0, 72)} ${i + 1}`
					: promptText.slice(0, 80)
				: `${spec.name} ${i + 1}`;
			const hasAudio = generatedClipHasSpeech(
				opts.tool,
				opts.args,
				opts.result,
			);
			const skipTranscript = skipTranscriptForGeneratedClip(
				opts.tool,
				opts.args,
				opts.result,
			);
			const { data, error } = await opts.supabase
				.from("library_items")
				.insert({
					library_id: projectId,
					user_id: opts.userId,
					source:
						copied.mediaId || isFilesafeCdnUrl(copied.url) ? "ghl" : "url",
					source_id: copied.mediaId ?? null,
					name: displayName,
					media_type: spec.mediaType,
					mime_type: spec.mime,
					url: copied.url,
					folder_id: folderId,
					duration_seconds: opts.durationSec ?? null,
					...(skipTranscript
						? {
								transcript_status: "skipped",
								transcript_error: "no audio track (generated scene)",
							}
						: {}),
					source_meta: {
						generated: true,
						tool: opts.tool ?? null,
						hasAudio,
						nsfw: k.nsfw === true,
						originalUrl: k.url,
						storage: copied.storage,
						...(promptText ? { prompt: promptText } : {}),
						...(styleText ? { style: styleText } : {}),
						...(generationRecipeOf(opts.result)
							? { generationRecipe: generationRecipeOf(opts.result) }
							: {}),
					},
				})
				.select("id, url")
				.single();
			if (error) throw new McpToolError(error.message, 500);
			mediaId = data.id as string;
			url = data.url as string;
		}

		kept.push({
			mediaId,
			url,
			storage: copied.storage,
			ghlMediaId: copied.mediaId,
			ghlLocationId: copied.locationId,
			face: k.face ?? null,
			body: k.body ?? null,
			nsfw: k.nsfw === true,
		});
	}

	return {
		projectId,
		folderId,
		kept,
		savedTo: saveTo ? summarizeSaveTo(saveTo, outcomes) : null,
	};
}

function keeperRows(raw: Record<string, unknown>): Array<KeeperIn> {
	if (Array.isArray(raw.kept)) {
		return raw.kept.filter(
			(k): k is { url: string } =>
				!!k &&
				typeof k === "object" &&
				typeof (k as { url?: unknown }).url === "string",
		) as KeeperIn[];
	}
	return [];
}

function sourceUrl(raw: Record<string, unknown>): string {
	if (typeof raw.url === "string" && raw.url.trim()) return raw.url.trim();
	if (typeof raw.glbUrl === "string" && raw.glbUrl.trim())
		return raw.glbUrl.trim();
	return "";
}

/** Persist worker keepers once, then attach nextStep. Idempotent. */
export async function finalizeGenerateImageResult(opts: {
	supabase: SupabaseService;
	userId: string;
	tool: string;
	args: Record<string, unknown>;
	result: unknown;
	jobId?: string;
}): Promise<Record<string, unknown>> {
	try {
		return await finalizeGeneratedMediaResult(opts);
	} catch (e) {
		// A HighLevel workflow's file that is not in its stamp's place is a failed step, not a
		// warning: the job's row says so, and the caller hears the cause.
		if (e instanceof WorkflowSaveError) {
			if (opts.jobId) await failJobForWorkflowSave(opts.supabase, opts.userId, opts.jobId, e.message);
			throw new McpToolError(e.message, e.status);
		}
		// The job is done and its file is where the worker saved it. A copy into
		// My Files that failed is a warning on a finished result, never a failed
		// job: thrown from here, a status read of a done job answered with an error.
		const base: Record<string, unknown> =
			opts.result && typeof opts.result === "object" && !Array.isArray(opts.result)
				? { ...(opts.result as Record<string, unknown>) }
				: { ok: true };
		base.storageWarning = e instanceof Error ? e.message : String(e);
		return enrichToolResult(opts.tool, base, opts.args);
	}
}

/** Whether `url` is an object in this user's fleet staging (app/api/worker/artifact). */
function isOwnStagingUrl(url: string, userId: string): boolean {
	return isOwnSupabaseStorageUrl(url) && generatedFileRead(url, { userId, stagingOnly: true }) === "own";
}

/** The top-level fields of a result that name a file in the user's fleet staging, other than the keepers'. */
function stagedExtras(raw: Record<string, unknown>, userId: string): Array<[string, string]> {
	const out: Array<[string, string]> = [];
	for (const [key, value] of Object.entries(raw)) {
		if (key === "url" || key === "glbUrl" || typeof value !== "string") continue;
		if (isOwnStagingUrl(value, userId)) out.push([key, value]);
	}
	return out;
}

/** A workflow job's other staged files, each moved to the stamp's place and renamed in the result. Throws {@link WorkflowSaveError}. */
async function moveWorkflowExtras(opts: { supabase: SupabaseService; userId: string; save: WorkflowSave; raw: Record<string, unknown>; ledgerKind: string; staged?: string[] }): Promise<void> {
	for (const [key, url] of stagedExtras(opts.raw, opts.userId)) {
		const ext = (url.split(/[?#]/)[0].match(/\.([A-Za-z0-9]{2,5})$/)?.[1] ?? "bin").toLowerCase();
		const moved = await copyToWorkflowSave({
			userId: opts.userId,
			save: opts.save,
			fileUrl: url,
			filename: `generated-${key.replace(/[^A-Za-z0-9]+/g, "-").toLowerCase()}-${Date.now()}.${ext}`,
			mime: "application/octet-stream",
			ledgerKind: opts.ledgerKind,
		});
		opts.raw[key] = moved.url;
		await dropStaged(opts, url);
	}
}

/** A workflow job whose save failed: every staged file of the result is removed, so none stays in our storage. */
async function dropWorkflowStaging(opts: { supabase: SupabaseService; userId: string; staged?: string[] }, raw: Record<string, unknown>, keepers: ReadonlyArray<{ url: string }>): Promise<void> {
	const urls = new Set<string>([...keepers.map((k) => k.url), ...stagedExtras(raw, opts.userId).map(([, url]) => url)]);
	for (const url of urls) await dropStaged(opts, url).catch(() => undefined);
}

/** The failed step on the job's row: status error with the cause, so the workflow resumes on its Failed branch. */
async function failJobForWorkflowSave(supabase: SupabaseService, userId: string, jobId: string, message: string): Promise<void> {
	const { error } = await supabase
		.from("mcp_jobs")
		.update({ status: "error", error: message, updated_at: new Date().toISOString() })
		.eq("id", jobId)
		.eq("user_id", userId)
		.eq("status", "done");
	if (error) console.warn("[workflow-save] job not marked failed:", error.message);
}

/** Persist Comfy / Chrome stills into this MCP account's My Files (GHL). */
export async function finalizeGeneratedMediaResult(opts: {
	supabase: SupabaseService;
	userId: string;
	tool: string;
	args: Record<string, unknown>;
	result: unknown;
	jobId?: string;
	/** A worker machine reported the result (PATCH /api/worker/jobs): see {@link generatedFileRead}. */
	stagingOnly?: boolean;
	/** For a caller that writes the job's row after this: the staged files it drops then ({@link dropStagedFiles}). Left out, they go at once. */
	staged?: string[];
}): Promise<Record<string, unknown>> {
	const raw: Record<string, unknown> =
		opts.result &&
		typeof opts.result === "object" &&
		!Array.isArray(opts.result)
			? { ...(opts.result as Record<string, unknown>) }
			: { ok: true };
	if (
		opts.args.composePoseRisk &&
		typeof opts.args.composePoseRisk === "object" &&
		!Array.isArray(opts.args.composePoseRisk)
	) {
		raw.composePoseRisk = opts.args.composePoseRisk;
	}
	// An editor tab from before `units` writes the numbers raw and does not echo
	// a field it has never heard of; without this a fraction lands as pixels
	// with nothing said.
	if (
		opts.tool === "editor_set_keyframes" &&
		opts.args.units &&
		raw.ok !== false &&
		raw.units === undefined
	) {
		raw.unitsWarning =
			"This editor tab is older than `units` and wrote the positions raw (media: px from the canvas centre; text and graphics: 0..1). Reload the editor tab and set them again.";
	}
	const spec = generatedPersistSpec(opts.tool);
	if (!spec) {
		return enrichToolResult(opts.tool, raw, opts.args);
	}
	if (raw.persisted !== true) {
		const fromKept = keeperRows(raw).filter((k) => k.url);
		const fallback = sourceUrl(raw);
		const keepers: KeeperIn[] =
			fromKept.length > 0
				? fromKept
				: fallback
					? [
							{
								url: fallback,
								nsfw: raw.nsfw === true,
								face: null,
								body: null,
							},
						]
					: [];
		if (
			opts.tool === "editor_generate_image" ||
			opts.tool === "editor_compose_image"
		) {
			const prompt =
				typeof opts.args.prompt === "string" ? opts.args.prompt.trim() : "";
			if (prompt) {
				const shape = opts.args.shape
					? parseGenerateShape(opts.args.shape)
					: shapeFromDimensions(opts.args.width, opts.args.height);
				await recordGeneratePrompt({
					supabase: opts.supabase,
					userId: opts.userId,
					prompt,
					style: typeof opts.args.style === "string" ? opts.args.style : "",
					shape,
					count: Array.isArray(keepers) ? Math.max(1, keepers.length) : 1,
					// What the worker drew with, else what it was asked.
					seed: generationRecipeOf(raw)?.seed ?? opts.args.seed,
				});
			}
		}
		if (keepers.length > 0) {
			const durationSec =
				typeof raw.durationSec === "number" && Number.isFinite(raw.durationSec)
					? raw.durationSec
					: null;
			let persisted: Awaited<ReturnType<typeof persistKeeperUrls>>;
			try {
				persisted = await persistKeeperUrls({
					supabase: opts.supabase,
					userId: opts.userId,
					jobId: opts.jobId,
					args: opts.args,
					keepers,
					spec,
					durationSec,
					tool: opts.tool,
					result: raw,
					stagingOnly: opts.stagingOnly,
					staged: opts.staged,
				});
			} catch (e) {
				// A workflow's file that could not be kept: nothing of it stays in our staging either.
				if (e instanceof WorkflowSaveError) await dropWorkflowStaging(opts, raw, keepers);
				if (!isModelTool(opts.tool)) throw e;
				// Nowhere of the person's own took the model: the result names no
				// address, so nothing attaches our staging copy (and a room unlocks).
				dropModelAddresses(raw);
				for (const k of keepers) void dropStaged(opts, k.url);
				raw.ok = false;
				raw.error = e instanceof Error ? e.message : String(e);
				persisted = { projectId: null, folderId: null, kept: [], savedTo: null };
			}
			if (opts.tool === "set_generate_room" && raw.ok !== false) {
				raw.photos = await keepRoomPhotos({ userId: opts.userId, photos: raw.photos, ledgerKind: await ledgerKindFor(opts.supabase, opts.jobId), stagingOnly: opts.stagingOnly, staged: opts.staged, supabase: opts.supabase });
			}
			// A workflow's job: the other files a machine staged with the result (a clip's last frame) go to the stamp's place too.
			const wf = workflowSaveOfJob(opts.args, opts.userId);
			if (wf) {
				try {
					await moveWorkflowExtras({ supabase: opts.supabase, userId: opts.userId, save: wf, raw, ledgerKind: await ledgerKindFor(opts.supabase, opts.jobId), staged: opts.staged });
				} catch (e) {
					await dropWorkflowStaging(opts, raw, keepers);
					throw e;
				}
			}
			raw.kept = persisted.kept;
			raw.projectId = persisted.projectId;
			raw.folderId = persisted.folderId;
			raw.savedTo = persisted.savedTo;
			raw.persisted = true;
			// A warning from an earlier try that failed no longer holds.
			delete raw.storageWarning;
			const first = persisted.kept[0];
			if (first?.url) {
				raw.url = first.url;
				raw.mediaId = first.mediaId;
				raw.storage = first.storage ?? "ghl";
				if (isModelTool(opts.tool)) {
					raw.glbUrl = first.url;
				}
				if (first.warning) raw.storageWarning = first.warning;
			}
		}
	}
	// Made from a third-party provider's file: the outputs are stamped as derived from it
	// (lib/media/provenance.ts). Our engines' other output gets no row.
	await stampDerived(opts.supabase, {
		userId: opts.userId,
		tool: opts.tool,
		args: opts.args,
		outputRefs: [raw.url, ...keeperRows(raw).map((k) => k.url)],
		jobId: opts.jobId,
	});
	if (opts.tool === "editor_animate_scene") {
		try {
			await attachTalkingHopMeta(opts.supabase, raw, opts.args);
		} catch (e) {
			console.warn(
				"[ai-content] talking hop meta skipped",
				e instanceof Error ? e.message : e,
			);
		}
	}
	if (isMeshGenerateTool(opts.tool) || isBlenderObjectTool(opts.tool)) {
		try {
			Object.assign(
				raw,
				await attachGeneratedMeshFromJob({
					supabase: opts.supabase,
					userId: opts.userId,
					args: opts.args,
					result: raw,
				}),
			);
		} catch (e) {
			raw.objectWarning =
				e instanceof Error ? e.message : "Could not save mesh";
		}
	}
	if (opts.tool === "set_generate_room") {
		try {
			Object.assign(
				raw,
				await attachGeneratedRoomFromJob({
					supabase: opts.supabase,
					userId: opts.userId,
					args: opts.args,
					result: raw,
				}),
			);
		} catch (e) {
			raw.objectWarning =
				e instanceof Error ? e.message : "Could not save room";
		}
	}
	const enriched = enrichToolResult(opts.tool, raw, opts.args);
	if (opts.jobId) {
		const row = opts.supabase.from("mcp_jobs").update({ result: enriched }).eq("id", opts.jobId).eq("user_id", opts.userId);
		// A caller that ends the job after this may be the second one, for a finish that was sent again: a job that the
		// first has ended by now keeps its result.
		await (opts.staged ? row.in("status", LIVE_JOB_STATUSES) : row);
	}
	await syncAiContentSegmentFromJob({
		supabase: opts.supabase,
		args: opts.args,
		result: enriched,
		status: "done",
		userId: opts.userId,
		jobId: opts.jobId,
	});
	return enriched;
}

function generationRecipeOf(
	result: unknown,
): Record<string, unknown> | null {
	if (!result || typeof result !== "object" || Array.isArray(result)) return null;
	const recipe = (result as Record<string, unknown>).generationRecipe;
	if (!recipe || typeof recipe !== "object" || Array.isArray(recipe)) return null;
	return recipe as Record<string, unknown>;
}

function paramsObject(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	return value as Record<string, unknown>;
}

/**
 * Stamp a scene's take (avatar_generation_segments) when its job finishes or fails, whether a machine made it or one
 * of the person's own pages. The job names the take in its arguments, and a name proves nothing: a take the job's
 * account may not write is left alone.
 */
export async function syncAiContentSegmentFromJob(opts: {
	supabase: SupabaseService;
	args: Record<string, unknown>;
	result?: unknown;
	status: "done" | "error";
	userId: string;
	jobId?: string | null;
}): Promise<void> {
	const segmentId =
		typeof opts.args.__aiContentSegmentId === "string"
			? opts.args.__aiContentSegmentId
			: "";
	if (!segmentId) return;
	if (!(await jobMayWriteTake(opts.supabase, segmentId, { id: opts.jobId, userId: opts.userId }))) {
		console.warn("[ai-content] take not this job's to write", segmentId, opts.jobId ?? "");
		return;
	}
	const raw =
		opts.result &&
		typeof opts.result === "object" &&
		!Array.isArray(opts.result)
			? (opts.result as Record<string, unknown>)
			: {};
	const patch: Record<string, unknown> = {
		status: opts.status === "done" ? "done" : "failed",
	};
	if (typeof raw.url === "string" && raw.url) patch.output_url = raw.url;
	if (typeof raw.lastFrameUrl === "string" && raw.lastFrameUrl) {
		patch.last_frame_url = raw.lastFrameUrl;
	}
	if (typeof raw.wanPlateUrl === "string" && raw.wanPlateUrl.trim()) {
		patch.wan_plate_url = raw.wanPlateUrl.trim();
	}
	if (raw.talkingStyle === "photo" || raw.talkingStyle === "stylized") {
		patch.talking_style = raw.talkingStyle;
	}
	// What this take actually rendered with. The worker echoes the seed it used,
	// which may differ from the dispatched one when it had to draw its own.
	const recipe = generationRecipeOf(raw);
	const seed = Number(raw.seed ?? recipe?.seed ?? opts.args.seed);
	if (Number.isFinite(seed) && seed > 0) patch.seed = Math.floor(seed);
	if (typeof opts.args.quality === "string" && opts.args.quality.trim()) {
		patch.quality = opts.args.quality.trim();
	}
	const incoming = paramsObject(raw.generationParams);
	const { data: prior } = await opts.supabase
		.from("avatar_generation_segments")
		.select("generation_params")
		.eq("id", segmentId)
		.maybeSingle();
	const previous = paramsObject(prior?.generation_params);
	const merged = {
		...previous,
		...incoming,
		...(recipe
			? {
					generationRecipe: {
						...paramsObject(previous.generationRecipe),
						...recipe,
					},
				}
			: {}),
	};
	if (Object.keys(merged).length > 0) patch.generation_params = merged;
	const { data, error } = await opts.supabase
		.from("avatar_generation_segments")
		.update(patch)
		.eq("id", segmentId)
		.select("id, storyline_scene_id, start_frame_url, end_frame_url")
		.maybeSingle();
	if (error) {
		console.warn(
			"[ai-content] segment persist failed",
			segmentId,
			error.message,
		);
		return;
	}
	if (!data) return;
	if (opts.status === "done" && patch.output_url) {
		// A video made from an avatar's photo becomes one of the avatar's clips.
		try {
			const { recordGeneratedAvatarClip } = await import("@/lib/avatar/clips");
			await recordGeneratedAvatarClip(opts.supabase, segmentId);
		} catch (e) {
			console.warn(
				"[ai-content] avatar clip not recorded",
				segmentId,
				e instanceof Error ? e.message : e,
			);
		}
	}
	const sceneId =
		typeof data.storyline_scene_id === "string" ? data.storyline_scene_id : "";
	if (sceneId && opts.status === "done") {
		const scenePatch: Record<string, unknown> = {
			current_segment_id: segmentId,
			updated_at: new Date().toISOString(),
		};
		if (typeof data.start_frame_url === "string" && data.start_frame_url) {
			scenePatch.start_frame_url = data.start_frame_url;
		}
		if (typeof data.end_frame_url === "string" && data.end_frame_url) {
			scenePatch.end_frame_url = data.end_frame_url;
		}
		const { data: scene, error: sceneErr } = await opts.supabase
			.from("storyline_scenes")
			.update(scenePatch)
			.eq("id", sceneId)
			.select("id, storyline_id, sort_order")
			.maybeSingle();
		if (sceneErr) {
			console.warn(
				"[ai-content] scene take stamp failed",
				sceneId,
				sceneErr.message,
			);
			return;
		}
		const lastFrame =
			typeof raw.lastFrameUrl === "string" ? raw.lastFrameUrl.trim() : "";
		const storylineId =
			typeof scene?.storyline_id === "string" ? scene.storyline_id : "";
		const sortOrder =
			typeof scene?.sort_order === "number" ? scene.sort_order : null;
		if (lastFrame && storylineId && sortOrder != null) {
			const { data: nextScene } = await opts.supabase
				.from("storyline_scenes")
				.select("id, start_frame_url")
				.eq("storyline_id", storylineId)
				.eq("sort_order", sortOrder + 1)
				.maybeSingle();
			// A cleared next-hop start (`""`) must stay empty. Null/missing still
			// gets this take's last frame so the chain stays invisible.
			if (!(nextScene && nextScene.start_frame_url === "")) {
				const { error: nextErr } = await opts.supabase
					.from("storyline_scenes")
					.update({
						start_frame_url: lastFrame,
						updated_at: new Date().toISOString(),
					})
					.eq("storyline_id", storylineId)
					.eq("sort_order", sortOrder + 1);
				if (nextErr) {
					console.warn(
						"[ai-content] next scene start stamp failed",
						sceneId,
						nextErr.message,
					);
				}
			}
		}
	}
	if (opts.status === "done" && opts.userId) {
		try {
			const { dispatchPendingAiContentAfterHop } = await import(
				"@/lib/ai-content/run"
			);
			await dispatchPendingAiContentAfterHop({
				userId: opts.userId,
				completedSegmentId: segmentId,
				landsOnClip: opts.args[LANDS_ON_CLIP_ARG] === true,
			});
		} catch (e) {
			console.warn(
				"[ai-content] pending hop dispatch failed",
				segmentId,
				e instanceof Error ? e.message : e,
			);
		}
	}
}

async function attachTalkingHopMeta(
	supabase: SupabaseService,
	raw: Record<string, unknown>,
	args: Record<string, unknown>,
): Promise<void> {
	const voiceId =
		typeof raw.voiceId === "string" && raw.voiceId.trim()
			? raw.voiceId.trim()
			: typeof args.voiceId === "string"
				? args.voiceId.trim()
				: "";
	const face = parseFaceGender(raw.faceGender);
	let cloneGender: string | null = null;
	const cloneId = parseCloneVoiceId(voiceId);
	if (cloneId) {
		const { data } = await supabase
			.from("tts_cloned_voices")
			.select("gender")
			.eq("id", cloneId)
			.maybeSingle();
		cloneGender =
			data && typeof data.gender === "string" ? data.gender : null;
	}
	const warn = voiceFaceWarning(voiceGenderOf(voiceId, cloneGender), face);
	if (warn) raw.voiceFaceWarning = warn;
	if (raw.talkingStyle !== "photo" && raw.talkingStyle !== "stylized") {
		const authored = parseTalkingStyle(args.talkingStyle);
		if (authored !== "auto") raw.talkingStyle = authored;
	}
}
