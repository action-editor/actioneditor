/**
 * media_understand in this tab: describe, ask, compare, objects and OCR over
 * stills or sampled video frames with a small GGUF vision model (the `vlm`
 * family, wllama + mmproj) when no vision box is up, or when the plan has no
 * cloud processing. The prompts, the grammars, the frame choice and the
 * result shape are the box's (lib/vision/understand.ts,
 * workers/ai-image-video/src/vision-job.mjs), so the Director reads both the same way;
 * `where: "browser"` says which answered. The 9B editor's Chrome on a box
 * runs this too when nothing in the fleet answers with Qwen3-VL
 * (lib/fleet/editor-vision-fallback.ts). A scene timeline (clipTimeline) goes
 * to browser-clip-timeline.ts.
 */

import { DeviceRefusedError, promptCloudForDevice } from "@/lib/browser-ai/device-refused";
import type { LoadProgress } from "@/lib/browser-ai/model-manager";
import { localMediaIdOf } from "@/lib/editor/session";
import { TAB_UNDERSTAND_MODES, tabCanUnderstand } from "@/lib/mcp/understand-route";
import {
	VISION_DESCRIBE_MAX_TOKENS,
	VISION_MAX_IMAGES,
	VISION_MAX_TOKENS,
	VISION_SCHEMA_BY_MODE,
	VISION_SYSTEM_BY_MODE,
	VISION_TEMPERATURE,
	parseVisionMode,
	parseVisionStructured,
	visionUserPrompt,
} from "@/lib/vision/understand";
import type { McpProgress } from "./mcp-relay-client";

/** The box scales a still to this long side before Qwen sees it; the same here. */
export const UNDERSTAND_LONG_SIDE = 768;
export const UNDERSTAND_REFUSED_DETAIL = "Describing pictures could not run on this device.";

/** The 9B editor's headless Chrome on a box (lib/fleet/editor-vision-fallback.ts). */
export function isWorkerPage(): boolean {
	return typeof window !== "undefined" && (window as unknown as { __isSaladWorker?: boolean }).__isSaladWorker === true;
}

/**
 * A machine's page with no real graphics card (a free Hugging Face Space): the picture model reads
 * on its processor there, about a minute a still with the machine's own program (measured
 * 2026-12-25) and seven where the page has to run it, and everything queued behind it waits. What
 * only sharpens an answer is left out there. False in a person's own tab, and where Claude reads
 * the pictures.
 */
export async function stillsTakeMinutesHere(): Promise<boolean> {
	if (!isWorkerPage()) return false;
	const [{ claudePlan }, { isWebGpuUsable }] = await Promise.all([
		import("@/lib/llm/backends/claude-plan-backend"),
		import("@/lib/browser-ai/device-probe"),
	]);
	return !claudePlan() && !(await isWebGpuUsable());
}

/**
 * The rule the server applies before it hands a job to a tab, applied here
 * too, before any download: a phone, a tab out of memory, or no room in the
 * budget for the picture model. A guest's Director and a plan without cloud
 * processing reach this handler without the server's check, and the manager
 * loads a model past the budget with a warning rather than refusing, so
 * without this a phone would download 1.5 GB and die mid-load. Null when the
 * tab can hold the model (or nothing is known yet: fail-open, like the server).
 * A box's page skips the budget question: its 9B sits in VRAM past the RAM
 * budget by design, and its manager evicts the idle 9B when the picture model
 * does not fit beside it.
 */
export async function tabRefusal(): Promise<string | null> {
	try {
		// Claude answers in the picture model's place (lib/browser-ai/families/vlm.ts): nothing to hold.
		if ((await import("@/lib/llm/backends/claude-plan-backend")).claudePlan()) return null;
		const [{ getSnapshot }, { getDeviceProbe }] = await Promise.all([
			import("@/lib/browser-ai/model-manager"),
			import("@/lib/browser-ai/device-probe"),
		]);
		const snap = getSnapshot();
		const probe = await getDeviceProbe().catch(() => null);
		const caps = {
			isMobile: probe?.isMobile,
			pressure: snap.pressure,
			loadedBytes: snap.resident.ramBytes + snap.resident.vramBytes + snap.otherRealms.ramBytes + snap.otherRealms.vramBytes,
			budgetBytes: snap.budget?.ramBytes,
			ready: snap.entries.filter((e) => e.state === "ready").map((e) => `${e.family}:${e.variant ?? ""}`),
		};
		if (tabCanUnderstand(caps)) return null;
		if (probe?.isMobile) return "a phone cannot hold the picture model";
		if (snap.pressure === "critical") return "this tab is out of memory";
		if (isWorkerPage()) return null;
		return "this device's memory budget has no room for the picture model";
	} catch {
		return null;
	}
}

interface Frame {
	label: string;
	time: number | null;
	jpeg: ArrayBuffer;
}

/** Pure: the box's default sample points, opening / middle / end. */
export function defaultVideoTimes(durationSec: number): number[] {
	const dur = Math.max(0.1, Number(durationSec) || 0.1);
	const raw = [0, Math.min(dur * 0.5, dur), Math.max(0, dur - 0.05)];
	const seen = new Set<string>();
	const out: number[] = [];
	for (const t of raw) {
		const x = Math.max(0, Math.min(dur, t));
		const key = x.toFixed(2);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(x);
	}
	return out;
}

function parseTimes(raw: unknown): number[] {
	if (!Array.isArray(raw)) return [];
	return raw.filter((t): t is number => typeof t === "number" && Number.isFinite(t) && t >= 0).slice(0, VISION_MAX_IMAGES);
}

/** An http(s) URL, or a `local://` id from this browser's media store. */
export async function fetchMedia(src: string): Promise<Blob> {
	const localId = localMediaIdOf(src);
	if (localId) {
		const { loadMediaBlob } = await import("./media-storage");
		const blob = await loadMediaBlob(localId);
		if (!blob) throw new Error("That media is no longer on this computer.");
		return blob;
	}
	const res = await fetch(src);
	if (!res.ok) throw new Error(`fetch ${res.status}`);
	return res.blob();
}

/** A frame as JPEG bytes, scaled to the long side the box uses. */
export async function frameToJpeg(frame: ImageData, longSide = UNDERSTAND_LONG_SIDE): Promise<ArrayBuffer> {
	const scale = Math.min(1, longSide / Math.max(frame.width, frame.height));
	const width = Math.max(1, Math.round(frame.width * scale));
	const height = Math.max(1, Math.round(frame.height * scale));
	const bitmap = await createImageBitmap(frame);
	try {
		const canvas = new OffscreenCanvas(width, height);
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("Could not create a 2D canvas context.");
		ctx.drawImage(bitmap, 0, 0, width, height);
		const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
		return blob.arrayBuffer();
	} finally {
		bitmap.close();
	}
}

function throwIfStopped(signal?: AbortSignal): void {
	if (signal?.aborted) throw new Error("Stopped");
}

async function framesFor(args: Record<string, unknown>, onProgress: McpProgress, signal?: AbortSignal): Promise<Frame[]> {
	const { isImageFile, openImage, openVideo } = await import("./browser-vision-index/client");
	const images = Array.isArray(args.images)
		? (args.images as unknown[]).filter((u): u is string => typeof u === "string" && u.trim() !== "").slice(0, VISION_MAX_IMAGES)
		: [];
	const videoUrl = typeof args.videoUrl === "string" ? args.videoUrl.trim() : "";
	const frames: Frame[] = [];
	if (images.length > 0) {
		for (let i = 0; i < images.length; i++) {
			onProgress({ phase: "download", message: `Reading picture ${i + 1} of ${images.length}`, progress: 5 + i * 5 });
			const blob = await fetchMedia(images[i]);
			throwIfStopped(signal);
			const source = isImageFile(undefined, images[i], blob) ? await openImage(blob) : await openVideo(blob);
			try {
				frames.push({ label: `Picture ${i + 1}`, time: null, jpeg: await frameToJpeg(await source.frameAt(0)) });
				throwIfStopped(signal);
			} finally {
				source.dispose();
			}
		}
		return frames;
	}
	if (!videoUrl) throw new Error("images or videoUrl is required");
	onProgress({ phase: "download", message: "Reading the video", progress: 5 });
	const blob = await fetchMedia(videoUrl);
	throwIfStopped(signal);
	const source = await openVideo(blob);
	try {
		const requested = parseTimes(args.times);
		const times = (requested.length ? requested : defaultVideoTimes(source.durationSec)).slice(0, VISION_MAX_IMAGES);
		for (let i = 0; i < times.length; i++) {
			const t = times[i];
			onProgress({ phase: "frames", message: `Taking still ${i + 1} of ${times.length}`, progress: 10 + i * 5 });
			frames.push({ label: `Picture ${i + 1} (t=${t.toFixed(2)}s)`, time: t, jpeg: await frameToJpeg(await source.frameAt(t)) });
			throwIfStopped(signal);
		}
	} finally {
		source.dispose();
	}
	return frames;
}

/**
 * The `media_understand` job in this tab. Throws DeviceRefusedError (after
 * opening the sign-up or upgrade prompt for a plan without cloud processing)
 * when the picture model cannot load here.
 */
export async function understandInTab(args: Record<string, unknown>, onProgress: McpProgress, signal?: AbortSignal): Promise<unknown> {
	throwIfStopped(signal);
	if (args.clipTimeline === true) {
		const refused = await tabRefusal();
		if (refused) {
			if (!isWorkerPage()) void promptCloudForDevice(UNDERSTAND_REFUSED_DETAIL);
			throw new DeviceRefusedError(refused);
		}
		const { clipTimelineInTab } = await import("./browser-clip-timeline");
		return clipTimelineInTab(args, onProgress, signal);
	}
	const mode = parseVisionMode(args.mode);
	if (!TAB_UNDERSTAND_MODES.includes(mode)) {
		throw new Error(`mode ${mode} runs on a vision box, not in the browser`);
	}
	const question = typeof args.question === "string" && args.question.trim() ? args.question.trim() : undefined;
	if (mode === "ask" && !question) throw new Error('mode "ask" requires question');
	const refusal = await tabRefusal();
	if (refusal) {
		if (!isWorkerPage()) void promptCloudForDevice(UNDERSTAND_REFUSED_DETAIL);
		throw new DeviceRefusedError(refusal);
	}
	const frames = await framesFor(args, onProgress, signal);
	if (frames.length === 0) throw new Error("no frames to understand");
	if (mode === "compare" && frames.length < 2) throw new Error('mode "compare" requires at least 2 images');

	return withPictureModel(onProgress, "media understand", async (ask, model) => {
		onProgress({ phase: "understand", message: "Looking at the pictures", progress: 75 });
		const text = await ask({
			system: VISION_SYSTEM_BY_MODE[mode],
			prompt: visionUserPrompt({ mode, question, labels: frames.map((f) => f.label) }),
			// A grammar: a small model narrates when only asked for JSON.
			schema: VISION_SCHEMA_BY_MODE[mode],
			images: frames.map((f) => f.jpeg),
			...(mode === "describe" ? { maxTokens: Math.max(VISION_MAX_TOKENS, VISION_DESCRIBE_MAX_TOKENS) } : {}),
		});
		const parsed = parseVisionStructured(mode, text);
		const publicFrames = frames.map((f) => ({ label: f.label, time: f.time, imageUrl: null }));
		if (!parsed.ok) {
			return { ok: false, mode, error: parsed.error, text, structured: null, frames: publicFrames, visionReady: true, where: "browser", model, build: browserBuild() };
		}
		return { ok: true, mode, text, structured: parsed.structured, frames: publicFrames, visionReady: true, where: "browser", model, build: browserBuild() };
	}, signal);
}

/** The build this page runs (the asset version vite.config.mts sets: the commit sha on Vercel), so a job result says which bundle answered. */
export function browserBuild(): string | null {
	const v = process.env.PUBLIC_ASSET_VERSION;
	return typeof v === "string" && v ? v.slice(0, 8) : null;
}

export interface PictureAsk {
	system: string;
	prompt: string;
	images: ArrayBuffer[];
	/** A grammar; absent for free text. */
	schema?: Record<string, unknown>;
	maxTokens?: number;
	/** VISION_TEMPERATURE when absent; a describe retry raises it. */
	temperature?: number;
}

/**
 * Hold the picture model for `fn`: register the families, lease the `vlm`
 * family, run the asks, release. Throws DeviceRefusedError (after the
 * sign-up or upgrade prompt on a user's device) when it cannot load. The QC
 * in the tab (browser-qc.ts) reviews layout through the same lease.
 */
export async function withPictureModel<T>(
	onProgress: McpProgress,
	reason: string,
	fn: (ask: (a: PictureAsk) => Promise<string>, model: string) => Promise<T>,
	/** A cancel from the work list: ends the model load or the generation under way, and every later ask throws "Stopped". */
	signal?: AbortSignal,
): Promise<T> {
	// The Claude artifact: Claude looks at the pictures, never a downloaded model.
	await (await import("@/lib/llm/backends/claude-plan-backend")).requireClaudeInArtifact(15_000, signal);
	// The editor shell's boot registers the families; a box's headless page
	// (lib/fleet/editor-vision-fallback.ts) has no boot, and the manager grants an
	// unregistered family a lease without loading anything, so the ask then
	// failed with "The picture model is not loaded."
	const [{ acquire }, { registerDefaultFamilies }] = await Promise.all([
		import("@/lib/browser-ai/model-manager"),
		import("@/lib/browser-ai/families"),
	]);
	await registerDefaultFamilies();
	const { VLM_DEFAULT_MODEL, vlmBackend, vlmLoadedModelId } = await import("@/lib/browser-ai/families/vlm");
	const consent = await import("@/lib/browser-ai/download-consent");
	const target = consent.vlmDownloadTarget(VLM_DEFAULT_MODEL);
	let lease: { release(): void };
	try {
		lease = await acquire("vlm", {
			variant: VLM_DEFAULT_MODEL,
			reason,
			priority: "interactive",
			signal,
			// Not in this browser yet: its size first, and the download only after a yes.
			beforeLoad: target
				? () =>
						consent.checkDownload(target, {
							purpose: "It looks at pictures and video frames in this browser.",
							signal,
							onAsk: () => onProgress({ phase: "models", message: consent.DOWNLOAD_WAIT_MESSAGE, progress: 30 }),
						})
				: undefined,
			onProgress: (p: LoadProgress) => {
				const pct = typeof p.pct === "number" ? p.pct : p.total && p.loaded ? p.loaded / p.total : 0;
				onProgress({ phase: "models", message: p.message ?? "Loading the picture model…", progress: 30 + Math.round(pct * 40) });
			},
		});
	} catch (err) {
		if (signal?.aborted) throw new Error("Stopped");
		// Not downloaded (a "Not now", or nobody to ask): this device could run it, so no cloud offer.
		if (consent.isDownloadConsentError(err)) throw err;
		if (!isWorkerPage()) void promptCloudForDevice(UNDERSTAND_REFUSED_DETAIL);
		throw new DeviceRefusedError(err instanceof Error ? err.message : String(err));
	}
	try {
		const ask = (a: PictureAsk) => {
			throwIfStopped(signal);
			return vlmBackend().complete(a.prompt, {
				systemPrompt: a.system,
				schema: a.schema,
				images: a.images,
				maxTokens: a.maxTokens ?? VISION_MAX_TOKENS,
				temperature: a.temperature ?? VISION_TEMPERATURE,
				signal,
				onReload: (loading) =>
					onProgress(
						loading
							? { phase: "models", message: "The picture model stopped answering. Loading it again…" }
							: { phase: "understand", message: "Looking at the pictures" },
					),
			});
		};
		return await fn(ask, vlmLoadedModelId() ?? VLM_DEFAULT_MODEL);
	} finally {
		lease.release();
	}
}
