/**
 * Render the open project on the person's own Hugging Face Space, straight
 * from this browser. For a guest, or anyone
 * whose project is kept in this browser, when this computer cannot encode the
 * export (no video encoder, or not at that size) or the person has no
 * hardware for it. Nothing goes through a server of ours: the files and the
 * jobs go to the Space signed with this browser's key
 * (lib/node-link/browser-spaces.ts), and the MP4 comes back the same way.
 *
 * The project is saved first, as the editor saves it (a guest's save writes
 * the edit to this browser with `local://` srcs), and that saved row is what
 * goes: so the Space renders exactly what reopening would show. On the Space:
 *   project_put_local   the edit and its files kept in its tab (project-put-local.ts)
 *   editor_open         loaded in place
 *   editor_export_video rendered; the Space keeps the file for this browser to fetch
 *
 * With a bucket on the Hugging Face card (Settings → My GPU → Connections), the
 * job is kept there as the studio keeps its own (lib/compute/hf-saved-jobs.ts):
 * before anything renders, the Space writes job.json and settings.json into a
 * new job folder with this browser's Hugging Face sign-in (bucket_save,
 * workers/browser-editor-space/node-direct/bucket-save.ts), so a bucket that
 * cannot be written stops the export before it starts; after, the video goes
 * to outputs/ straight from the Space, and job.json says how it ended.
 */

import type { GifExportSettings, VideoExportSettings } from "@actioneditor/core";
import { ALLOW_DOWNLOAD_ARG } from "@/lib/agent-bridge/protocol";
import { blobArg } from "@/lib/node-link/blob-args";
import { type LinkedSpace, noteSpaceJobTime, spaceClient, wakeSpace } from "@/lib/node-link/browser-spaces";
import type { NodeClient } from "@/lib/node-link/client";
import { ulid } from "@/lib/node-link/bytes";
import { FINISHED_STATES, type JobQuestion, type JobView } from "@/lib/node-link/protocol";
import { sha256OfBlob } from "@/lib/node-link/sha256";
import { MemoryBlobStore } from "@/lib/node-link/stores";
import { editAssetSrcs } from "@/lib/project-bundle/format";
import { isLocalTemplateId, localMediaIdOf } from "@/lib/editor/session";
import { getLiveEditorTemplateId } from "../editor/live-editor-template";

/** Where the job is kept: the Hugging Face card's bucket and this browser's sign-in for it. */
export interface SpaceRenderBucket {
	bucket: string;
	token: (signal?: AbortSignal) => Promise<string>;
}

export interface SpaceRenderProgress {
	/** The step, which the editor names in the person's language (toolbar.exportRun.space.*). */
	phase: "waking" | "saving" | "bucketCheck" | "sending" | "loading" | "rendering" | "bucketSave" | "fetching";
	/** 0–100 over the whole run. */
	progress: number;
	/** What the step is on: a file's name, or the Space's own line while it wakes or renders. */
	detail?: string;
}

/**
 * The project has not been saved in this browser yet. Its first save gives it
 * its own address and reloads the editor there, which would end the export,
 * so the person saves first and exports again.
 */
export class SpaceRenderNotSaved extends Error {
	constructor() {
		super("Save this project once, then export again.");
	}
}

/** The bucket could not be written before the render: nothing was rendered. */
export class SpaceRenderBucketError extends Error {
	constructor(
		readonly bucket: string,
		message: string,
	) {
		super(message);
	}
}

export interface SpaceRenderResult {
	blob: Blob;
	width?: number;
	height?: number;
	/** Where the job was kept, when a bucket is set and the video got there. */
	saved?: { bucket: string; folder: string; path: string };
	/** The video came back but could not be put in the bucket: why. */
	bucketError?: string;
}

/** The Hugging Face card's bucket and this browser's sign-in, or null when no bucket is set there. */
export async function spaceRenderBucket(): Promise<SpaceRenderBucket | null> {
	const [{ listDeviceComputeConnections }, { savedJobsBucket }] = await Promise.all([import("@/lib/compute/device"), import("@/lib/compute/hf-saved-jobs")]);
	const bucket = savedJobsBucket(listDeviceComputeConnections().find((c) => c.provider === "huggingface")?.fields);
	if (!bucket) return null;
	return { bucket, token: async (signal) => (await import("./hf-studio-runner")).hfDeviceToken(signal) };
}

/** The job's folder in the bucket, in the studio's layout: YYYY-MM-DD/HHMMSS-render-<id> (UTC). */
export function renderJobFolder(id: string, now = new Date()): string {
	const iso = now.toISOString();
	return `${iso.slice(0, 10)}/${iso.slice(11, 19).replace(/:/g, "")}-render-${id}`;
}

/** A file name for outputs/: the export's own, else the project's, with nothing a path could misread. */
export function renderOutputName(name: string | undefined, project: string, ext: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is taken out.
	const base = (name || project || "render").replace(/[\\/\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "render";
	return base.toLowerCase().endsWith(`.${ext}`) ? base : `${base}.${ext}`;
}

/** The project open in the editor is one this browser keeps, so it can be sent (the host's own id, editor-host.tsx). */
export function openProjectIsLocal(): boolean {
	return isLocalTemplateId(getLiveEditorTemplateId());
}

/** editor_export_video's arguments from the dialog's settings (lib/mcp/tools/editor/render.ts). */
export function spaceExportArgs(settings: Pick<VideoExportSettings, "format" | "codec" | "width" | "height" | "frameRate" | "copyJoin">): Record<string, unknown> {
	return {
		format: settings.format,
		codec: settings.codec,
		width: settings.width,
		height: settings.height,
		frameRate: settings.frameRate,
		...(settings.copyJoin && settings.copyJoin !== "off" ? { fastExport: true } : {}),
		// Sharpening is this browser's choice (export-source-prepare.ts), made before sending.
		prepareSources: false,
	};
}

/**
 * What the tool answered, from a finished job: a Space's editor tab wraps it as
 * { result, images } (workers/browser-editor-space/node-direct/editor-tab.ts).
 */
/** A GIF's settings as `editor_render_gif` takes them (it has no loop or palette choice: it loops, 256 colours). */
export function spaceGifArgs(gif: Pick<GifExportSettings, "width" | "height" | "frameRate" | "startTime" | "endTime">): Record<string, unknown> {
	return { startTime: gif.startTime, endTime: gif.endTime, frameRate: gif.frameRate, width: gif.width, height: gif.height };
}

export function spaceToolValue(view: Pick<JobView, "result">): Record<string, unknown> {
	const value = view.result?.value;
	if (!value || typeof value !== "object") return {};
	const inner = (value as { result?: unknown }).result;
	return inner && typeof inner === "object" ? (inner as Record<string, unknown>) : (value as Record<string, unknown>);
}

/** The model a Space's question is about, when it is a download question. */
function downloadKeyOf(q: JobQuestion): string | null {
	const key = (q.data as { key?: unknown } | undefined)?.key;
	return typeof key === "string" && key ? key : null;
}

/**
 * A Space's question, asked here with the same download question this
 * browser's own models use. The model downloads on the Space, not here, so the
 * key is the Space's own: a yes for this browser is not a yes for the Space.
 * Anything but a download question is answered no.
 */
async function answerSpaceQuestion(q: JobQuestion, signal?: AbortSignal): Promise<boolean> {
	const d = (q.data ?? {}) as { key?: unknown; label?: unknown; purpose?: unknown; downloadBytes?: unknown };
	if (typeof d.key !== "string" || typeof d.label !== "string") return false;
	const { checkDownload, isDownloadConsentError } = await import("@/lib/browser-ai/download-consent");
	try {
		await checkDownload(
			{
				key: `space:${d.key}`,
				label: `${d.label} (on your Space)`,
				downloadBytes: typeof d.downloadBytes === "number" ? d.downloadBytes : null,
				memoryBytes: null,
				present: async () => false,
			},
			{ purpose: typeof d.purpose === "string" ? d.purpose : null, signal },
		);
		return true;
	} catch (err) {
		if (isDownloadConsentError(err)) return false;
		throw err;
	}
}

/** One job on the Space, followed to its end; throws with the Space's reason when it does not finish well. */
export async function runSpaceJob(
	client: NodeClient,
	tool: string,
	args: Record<string, unknown>,
	onChange: (v: JobView) => void,
	signal?: AbortSignal,
): Promise<JobView> {
	const jobId = ulid();
	await client.submit({ jobId, tool, args }, signal);
	const onAbort = () => void client.cancel(jobId).catch(() => {});
	signal?.addEventListener("abort", onAbort, { once: true });
	// A question the job asks on the Space (a model download in its editor tab)
	// is put to the person here, once. The Space's tab may not wait for the
	// answer (its own dialog can close first, and the job then fails for want
	// of the model): a yes then runs the job again, carrying the yes for that
	// model (`allowDownload`, lib/agent-bridge/protocol.ts), so the tab downloads
	// it without asking.
	const asked = new Map<number, { key: string | null; yes: Promise<boolean> }>();
	const watch = (v: JobView) => {
		onChange(v);
		const q = v.ask;
		if (!q || asked.has(q.askId)) return;
		const yes = answerSpaceQuestion(q, signal).catch(() => false);
		asked.set(q.askId, { key: downloadKeyOf(q), yes });
		if (FINISHED_STATES.includes(v.state)) return;
		void yes
			.then((y) => client.answer(jobId, q.askId, y))
			.catch((err) => console.warn("[space] the Space's question closed before the answer:", err instanceof Error ? err.message : err));
	};
	try {
		const done = await client.waitDone(jobId, { onChange: watch, signal });
		if (done.state !== "done" || !done.result?.ok) {
			const last = [...asked.values()].pop();
			if (done.state === "failed" && last?.key && args[ALLOW_DOWNLOAD_ARG] !== last.key && (await last.yes)) {
				return await runSpaceJob(client, tool, { ...args, [ALLOW_DOWNLOAD_ARG]: last.key }, onChange, signal);
			}
			throw new Error(done.result?.error || done.message || `${tool} ${done.state} on your Space.`);
		}
		return done;
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}
}

export async function renderOnSpace(opts: {
	space: LinkedSpace;
	/** A video export's settings; with `gif` instead, a GIF of the project (editor_render_gif). */
	settings?: VideoExportSettings;
	gif?: GifExportSettings;
	/** Keep the job in this bucket (spaceRenderBucket()); none: the video only comes back here. */
	bucket?: SpaceRenderBucket | null;
	onProgress?: (p: SpaceRenderProgress) => void;
	signal?: AbortSignal;
}): Promise<SpaceRenderResult> {
	const { space, settings, gif, signal } = opts;
	if (!settings && !gif) throw new Error("Nothing to render.");
	const work = gif ? "gif" : "export";
	const report = (phase: SpaceRenderProgress["phase"], progress: number, detail?: string) =>
		opts.onProgress?.({ phase, progress: Math.round(Math.max(0, Math.min(100, progress))), ...(detail ? { detail } : {}) });

	// 0. The bucket's sign-in first. A locked key vault asks for its password
	// now, while the person is still at the Export button, not after the Space
	// has woken (minutes, on a sleeping Space) with the export waiting on it.
	// Closing that question renders anyway: the video comes back, not kept.
	if (!openProjectIsLocal()) throw new SpaceRenderNotSaved();
	let bucketError: string | undefined;
	let bucketToken: string | null = null;
	if (opts.bucket) {
		try {
			bucketToken = await opts.bucket.token(signal);
		} catch (e) {
			if (signal?.aborted) throw e;
			bucketError = e instanceof Error ? e.message : String(e);
		}
	}

	// 1. Save, so the row in this browser is what is on screen.
	report("saving", 1);
	const hostSave = (window as unknown as { __mediaEditorHostSave?: (arg?: { attach?: boolean }) => Promise<void> }).__mediaEditorHostSave;
	if (typeof hostSave !== "function") throw new Error("The project could not be saved before sending it.");
	await hostSave({ attach: false });
	const templateId = getLiveEditorTemplateId() ?? "";
	if (!isLocalTemplateId(templateId)) throw new SpaceRenderNotSaved();
	const [{ readLocalTemplate }, { loadMediaRecord }] = await Promise.all([import("./local-projects"), import("./media-storage")]);
	const row = await readLocalTemplate(templateId);
	if (!row) throw new Error("The saved project could not be read.");

	// 2. The Space up, with its editor ready.
	report("waking", 3);
	const started = Date.now();
	await wakeSpace(space, { signal, onWaiting: (why) => report("waking", 4, why) });
	const client = await spaceClient(space);

	// 2b. The job kept in the bucket before anything renders: this also proves the bucket can be written.
	const exportArgs = gif ? spaceGifArgs(gif) : spaceExportArgs(settings as VideoExportSettings);
	const kept =
		// The desktop app keeps nothing in a bucket: this browser's Hugging Face sign-in stays here.
		opts.bucket && bucketToken && space.kind !== "desktop"
		? {
				bucket: opts.bucket.bucket,
				folder: renderJobFolder(ulid().slice(-12).toLowerCase()),
				token: bucketToken,
				job: {
					app: "action-editor",
					version: 1,
					kind: "render",
					title: row.name || "Render",
					started: new Date().toISOString(),
					state: "running",
					gpu_seconds: 0,
				} as Record<string, unknown>,
			}
		: null;
	const keep = async (files: Array<{ path: string; text?: string; blob?: string; mime?: string }>) => {
		if (!kept) return;
		await runSpaceJob(client, "bucket_save", { token: kept.token, bucket: kept.bucket, folder: kept.folder, files }, () => {}, signal);
	};
	const jobJson = () => ({ path: "job.json", text: JSON.stringify(kept?.job ?? {}, null, 2), mime: "application/json" });
	if (kept) {
		report("bucketCheck", 4, kept.bucket);
		const settingsJson = {
			project: row.name || "",
			kind: "render",
			...exportArgs,
			files: (row.media ?? []).map((m) => m.name).filter(Boolean),
		};
		try {
			await keep([jobJson(), { path: "settings.json", text: JSON.stringify(settingsJson, null, 2), mime: "application/json" }]);
		} catch (e) {
			throw new SpaceRenderBucketError(kept.bucket, e instanceof Error ? e.message : String(e));
		}
	}
	// A render that fails after the record was written says so in job.json (best effort).
	const markFailed = async (e: unknown) => {
		if (!kept) return;
		kept.job = { ...kept.job, state: signal?.aborted ? "stopped" : "failed", error: (e instanceof Error ? e.message : String(e)).slice(0, 300), ended: new Date().toISOString() };
		await keep([jobJson()]).catch(() => {});
	};
	try {
		// 3. Every file the edit holds by blob, sent once (a file the Space has already is not sent again).
		const ids = [...new Set(editAssetSrcs(row.edit).map((src) => localMediaIdOf(src)).filter((id): id is string => Boolean(id)))];
		const named = new Map((row.media ?? []).map((m) => [m.blobId, m]));
		const records = [];
		let totalBytes = 0;
		for (const id of ids) {
			const record = await loadMediaRecord(id).catch(() => null);
			if (!record?.blob) throw new Error("A file in this project is missing from this browser. Open the project and add it again.");
			records.push({ id, record });
			totalBytes += record.blob.size;
		}
		const media: Record<string, unknown>[] = [];
		let sentBytes = 0;
		for (const { id, record } of records) {
			const blob = record.blob;
			const entry = named.get(id);
			const label = entry?.name || id;
			report("sending", 5 + (sentBytes / Math.max(1, totalBytes)) * 40, label);
			const sha = await sha256OfBlob(blob, { signal });
			await client.pushBlob(sha, blob.size, async (start, end) => new Uint8Array(await blob.slice(start, end).arrayBuffer()), {
				signal,
				onProgress: (done) => report("sending", 5 + ((sentBytes + done) / Math.max(1, totalBytes)) * 40, label),
			});
			sentBytes += blob.size;
			const type = entry?.type ?? (blob.type.startsWith("audio/") ? "audio" : blob.type.startsWith("image/") ? "image" : "video");
			media.push({ blobId: id, src: blobArg(sha), name: label, type, metadata: record.metadata ?? null });
		}

		// 4. Kept and opened in the Space's editor.
		report("loading", 46);
		await runSpaceJob(client, "project_put_local", { templateId, name: row.name, edit: row.edit, media }, () => {}, signal);
		await runSpaceJob(client, "editor_open", { templateId }, () => {}, signal);

		// 5. Rendered there.
		report("rendering", 50);
		const exported = await runSpaceJob(
			client,
			gif ? "editor_render_gif" : "editor_export_video",
			exportArgs,
			(v) => report("rendering", 50 + (v.progress ?? 0) * 0.35),
			signal,
		);
		const wanted = gif ? "image/gif" : "video/";
		const out = exported.result?.outputs?.find((o) => (o.mime ?? "").startsWith(wanted)) ?? exported.result?.outputs?.[0];
		if (!out) throw new Error(gif ? "Your Space finished but sent no GIF back." : "Your Space finished but sent no video back.");
		const value = spaceToolValue(exported) as { width?: number; height?: number; filename?: string; files?: Array<{ filename?: string; output?: string }> };

		// 5b. Into the bucket straight from the Space; the video still comes back if this fails.
		let saved: SpaceRenderResult["saved"];
		if (kept) {
			report("bucketSave", 86, kept.bucket);
			const ext = gif ? "gif" : (out.mime ?? "").includes("webm") ? "webm" : (out.mime ?? "").includes("quicktime") ? "mov" : "mp4";
			const fromSpace = value.files?.find((f) => f.output === blobArg(out.sha256))?.filename;
			const name = renderOutputName(fromSpace ?? value.filename, row.name ?? "", ext);
			kept.job = { ...kept.job, state: "done", outputs: [name], ended: new Date().toISOString(), updated: new Date().toISOString() };
			try {
				await keep([{ path: `outputs/${name}`, blob: blobArg(out.sha256), mime: out.mime }, jobJson()]);
				saved = { bucket: kept.bucket, folder: kept.folder, path: `${kept.folder}/outputs/${name}` };
			} catch (e) {
				bucketError = e instanceof Error ? e.message : String(e);
				kept.job = { ...kept.job, outputs: [], error: `The video was not saved here: ${bucketError}`.slice(0, 300) };
				await keep([jobJson()]).catch(() => {});
			}
		}

		// 6. The file back to this browser.
		report("fetching", 90);
		const store = new MemoryBlobStore();
		await client.pullBlob(out.sha256, out.size, store, {
			signal,
			onProgress: (done, total) => report("fetching", 90 + (done / Math.max(1, total)) * 10),
		});
		const bytes = await store.read(out.sha256, 0, out.size);
		report("fetching", 100);
		noteSpaceJobTime(space.url, work, Date.now() - started);
		return {
			blob: new Blob([bytes as BlobPart], { type: out.mime || (gif ? "image/gif" : settings?.format === "webm" ? "video/webm" : "video/mp4") }),
			...(typeof value.width === "number" ? { width: value.width } : {}),
			...(typeof value.height === "number" ? { height: value.height } : {}),
			...(saved ? { saved } : {}),
			...(bucketError ? { bucketError } : {}),
		};
	} catch (e) {
		await markFailed(e);
		throw e;
	}
}
