/**
 * lib/mcp/device-capability-routing.ts — Route a job by what the device can do.
 *
 * The container fallback was purely reactive: a job ran in whatever tab was online,
 * and only a *failed* attempt moved it to the worker (see isRetryableBrowserError).
 * That is the right behaviour for a flaky network and the wrong one for a machine that
 * was never going to finish — an underpowered laptop spends minutes grinding through a
 * render before the retry path rescues it, and the user watches all of it.
 *
 * The fix is not "send weak devices to the cloud". Most work belongs in the browser:
 * it is free, private, and the reason local AI exists here at all. What matters is
 * that "weak" is per-job, not per-device. A four-core laptop with no WebGPU transcribes
 * audio perfectly well — Whisper runs on WASM, just slower — while the same machine
 * cannot run a diffusion model at all. So tools are classified by what they demand, and
 * only the demands the device cannot meet are moved.
 *
 * Deliberately conservative in both directions:
 *   - An unknown capability counts as capable. Sessions predating the column, and
 *     clients that have not reloaded, report nothing; treating that as weak would
 *     quietly move everybody's work onto our GPUs and bill us for it.
 *   - One capable device anywhere is enough to keep a job local. A user with a desktop
 *     and a phone open should not lose local execution because the phone is listed.
 *
 * The one place "slower but correct" does not hold is a phone. Whisper, the WebLLM /
 * wllama Qwen models and the portrait models are hundreds of MB to several GB; iOS (and iOS
 * webviews in particular) kills or silently reloads the tab under that memory
 * pressure, so the job does not finish slowly — it never finishes. A device that
 * positively reports `isMobile: true` therefore gives up "model" and "gpu" work.
 */

import { toolModelBytes } from "../browser-ai/model-sizes";
import { type BreakerClass, isBreakerClass } from "./device-circuit-breaker";
import { RESOLUTION_SHORT_SIDE } from "./video-format";

/** What a tool needs from the device it runs on. */
export type ToolDemand =
	/** Needs a real GPU: diffusion, image-to-video, talking portraits. */
	| "gpu"
	/** Sustained video encode/decode and multi-GB RAM: batch renders. */
	| "render"
	/**
	 * Loads a large local model (Whisper, a WebLLM/wllama LLM). Runs on any desktop
	 * or laptop — slower on WASM, but correct — and never on a phone.
	 */
	| "model"
	/**
	 * Runs the vision-index models (PP-OCR, YOLOS, DINOv2, YuNet + AuraFace) over
	 * every still of a file: CPU ONNX, hundreds of MB resident plus the decoded
	 * frames. A strong desktop only (WebGPU or eight cores, headroom, no
	 * pressure); see lib/mcp/index-route.ts for when it is offered one.
	 */
	| "index"
	/** Runs anywhere, slower on weak hardware — edits, state reads. */
	| "light";

/**
 * The device snapshot, as the browser reports it. Every field optional: this is
 * best-effort client telemetry, not a contract, and a partial snapshot has to be
 * usable rather than rejected.
 */
export interface DeviceCapabilities {
	/** Overall tier from detectDeviceCapabilities(). */
	tier?: "low" | "mid" | "high";
	cpuCores?: number;
	memoryGb?: number;
	/** Whether a WebGPU adapter was actually acquired, not merely `navigator.gpu`. */
	webgpu?: boolean;
	isMobile?: boolean;
	/**
	 * A person has the editor open in this tab, so it takes no render that loads
	 * a saved template into the page (lib/mcp/visible-editor.ts).
	 */
	editorOpen?: boolean;
	/**
	 * The person set this browser to Busy (mcp-relay-availability.ts): it takes
	 * no render until they switch back, and holds other work (busyTabHoldsJob).
	 */
	busy?: boolean;
	/**
	 * The editor session this page holds is saved as it stands (autosave's
	 * hash), so it takes a render of that session's own template, which loads
	 * the same project over it (lib/mcp/visible-editor.ts heldSessionSaved).
	 */
	sessionSaved?: boolean;
	/**
	 * The template of the editor session this page holds (the editor on screen
	 * holds the one it shows), so a render of that template has this page save
	 * it first (lib/mcp/save-first.ts).
	 */
	heldTemplateId?: string;
	/**
	 * The editor session this page holds has edits not saved (or autosave
	 * cannot tell), on screen or not; false when it holds none. Read when the
	 * page posts, and posted as it goes to the background, so a page that is
	 * then frozen or closed has said whether a render would miss anything of
	 * it (lib/mcp/save-first.ts).
	 */
	unsaved?: boolean;
	/**
	 * The page was on screen (document.visibilityState) when it posted. A
	 * visible page's timers are not throttled, so it posts every minute; a
	 * hidden one's can be held to one wake-up a minute, or frozen. How long a
	 * page's silence means it is gone depends on which (lib/mcp/save-first.ts).
	 */
	visible?: boolean;
	/**
	 * The SaladCloud worker's own session. It registers presence like any tab, so
	 * without this flag its row answers "yes, a capable device is online" and turns the
	 * routing off exactly when the worker is awake and ready to take the work.
	 */
	headless?: boolean;
	/**
	 * Cloud worker instance hosting this session. Kept with the row only for a HighLevel workflow
	 * machine, from the page's signed session (app/api/presence/route.ts).
	 */
	instanceId?: string;
	/**
	 * Short side (px) of the largest frame this device's H.264 encoder actually
	 * produced when probed — see `getEncodeCeiling` in actioneditor-core.
	 *
	 * The cores/RAM thresholds below describe a machine that renders *slowly*.
	 * This describes one that cannot render a given size at all, which is a
	 * different failure: the encode either refuses or emits an empty stream, and
	 * no amount of waiting fixes it. An eight-core desktop with 32GB clears every
	 * threshold here and can still be unable to write 4K.
	 */
	maxEncodeShortSide?: number;
	/**
	 * Browser AI ledger (lib/browser-ai/model-manager.ts), reported on each
	 * heartbeat. `loadedBytes` is what the tab holds resident (all realms),
	 * `budgetBytes` what it may hold; `pressure` is the tab's own memory
	 * classification. A tab at `critical` cannot take another model, and a
	 * tab whose remaining budget is below a tool's model cannot either.
	 */
	loadedBytes?: number;
	budgetBytes?: number;
	/** Bytes of the LLM this tab has ready, when one is. */
	llmBytes?: number;
	/**
	 * The ready LLM is one the person added themselves (lib/llm/backends/own-models.ts),
	 * and whether it may write posts there: its record is in that browser only.
	 */
	llmWrites?: boolean;
	/** The layered RAM estimate (lib/browser-ai/ram-estimate.ts), bytes. */
	ramEstimateBytes?: number;
	pressure?: "ok" | "elevated" | "critical";
	gpuClass?: "unified" | "discrete" | "integrated" | "software";
	/** `crossOriginIsolated`: multi-threaded wasm and exact memory measurement. */
	isolated?: boolean;
	/** Family keys the tab has resident, e.g. "llm:qwen3.5-4b", "whisper:". */
	ready?: string[];
	/** The isolated AI window is open and taking the heavy families. */
	aiWindow?: boolean;
	/**
	 * Demand classes this device has failed twice in ten minutes
	 * (lib/mcp/device-circuit-breaker.ts). Set server-side from
	 * `device_sessions.recent_failures`, never reported by the client.
	 */
	degraded?: BreakerClass[];
}

/**
 * Tools that cannot run without a GPU. Each of these already fails fast in the
 * browser handler via isWebGpuAvailable()/requireWebGpu(), so routing them is the
 * difference between a clear remote run and a guaranteed local error.
 */
const GPU_TOOLS = new Set([
	"editor_generate_image",
	"editor_compose_image",
	"editor_animate_image",
	"editor_generate_portrait",
	"editor_generate_mesh",
	"editor_generate_product_mesh",
	"editor_animate_scene",
	"editor_upscale_video",
	"editor_interview",
]);

/**
 * Tools that push sustained encode/decode work through the machine. They *run* on a
 * weak device; they run badly enough that the tab is often backgrounded or killed
 * first, which is the stall the retry path then has to clean up.
 */
const RENDER_TOOLS = new Set([
	"template_render_video",
	"generate_run",
	"generate_videos_from_clips",
	"generate_videos_from_csv",
	"queue_render_frames",
	// The unified export surface. A 15-second GIF composites and quantizes every
	// frame, and an audio mix decodes every track — same stall class as a video
	// render on a weak tab, even though neither produces an .mp4.
	"editor_export_video",
	"editor_export_audio",
	"editor_render_gif",
	"template_render_gif",
	"template_render_audio",
	// Not an encode, but it drives a chain of worker jobs and must not land on a
	// tab that is about to be backgrounded mid-upload.
	"editor_prepare_export_sources",
]);

/**
 * Tools whose browser handler loads a local model: Whisper for the transcription
 * tools, the WebLLM/wllama Qwen engine for the copy/idea/SVG tools. Any desktop
 * runs these (WASM when there is no GPU); a phone cannot hold the weights.
 *
 * `editor_captions_from_audio` is deliberately absent: it runs inside a pinned
 * editor session, whose project exists only in that one tab, so there is nowhere
 * else for it to go.
 */
const LOCAL_MODEL_TOOLS = new Set([
	"source_transcribe",
	"project_transcribe",
	"generate_social_meta",
	"clip_generate_ideas",
	"translate",
	// CLIP ViT-B/32 for sentence windows and their search (lib/mcp/index-route.ts),
	// and the small vision-language model behind media_understand
	// (lib/mcp/understand-route.ts).
	"source_index_segments",
	"source_search_vision",
	"media_understand",
	"queue_qc_render",
	// Scene captions: the same picture model as media_understand.
	"source_index_moments",
	// Card meaning vectors: snowflake-arctic-embed-m-v2.0, one model, in a tab only (lib/text-embed/cards-job.ts).
	"source_embed_cards",
]);

/** The vision index, and the compare that loads its face models: a strong desktop (lib/mcp/index-route.ts, understand-route.ts). */
const INDEX_TOOLS = new Set(["source_index_vision", "editor_compare_media", "source_index_speakers"]);

/** Cores a desktop without WebGPU needs before it is asked to index. */
export const INDEX_MIN_CORES = 8;
/** Budget headroom an index needs: the four model families plus decoded frames and the source blob. */
export const INDEX_MIN_FREE_BYTES = 1.2 * 1024 * 1024 * 1024;

export function toolDemand(tool: string): ToolDemand {
	if (tool === "editor_generate_mesh" || tool === "editor_generate_product_mesh") return "gpu";
	if (GPU_TOOLS.has(tool)) return "gpu";
	if (RENDER_TOOLS.has(tool)) return "render";
	if (INDEX_TOOLS.has(tool)) return "index";
	// Transcription and the LLM tools: slower on weak hardware, but correct, and free
	// where they are — except on a phone. See deviceCanHandle.
	if (LOCAL_MODEL_TOOLS.has(tool)) return "model";
	return "light";
}

/**
 * Whether a phone must not run this tool: it loads a local model (Whisper, an LLM)
 * or needs the GPU for a large one (portraits). The browser relay uses
 * this to leave such jobs for a worker instead of claiming them on a phone tab.
 */
export function mobileCannotRun(tool: string): boolean {
	const demand = toolDemand(tool);
	return demand === "model" || demand === "gpu" || demand === "index";
}

/**
 * Jobs a Busy user tab may heartbeat so they wait until the user is Available.
 *
 * Render jobs must not be held. The Busy-tab PATCH only writes progress, but
 * that refresh of `updated_at` keeps the 2-minute stale watchdog from
 * redistributing the job to the cloud worker — so a desktop left on Busy
 * parks `generate_run` / `template_render_video` forever.
 */
export function busyTabHoldsJob(tool: string): boolean {
	return toolDemand(tool) !== "render";
}

/** Cores and memory below which sustained rendering is not worth attempting. */
const MIN_RENDER_CORES = 4;
const MIN_RENDER_MEMORY_GB = 4;

/**
 * Short side (px) a job's arguments ask to be encoded at, or null when they do
 * not say clearly enough to act on.
 *
 * Only an unambiguous answer counts, which keeps the fail-open bias intact. One
 * axis is not enough: `width: 3840` is a 2160 short side on a 16:9 project and a
 * 3840 one on a 9:16 project, and guessing the larger would route work off a
 * device that could have handled it. `outputQuality` needs no guess — the tiers
 * are keyed on the short side precisely so portrait and landscape agree.
 *
 * `auto`, `project` and `480p` are absent from the tier table and so answer
 * null: the first two mean "whatever the template is", and 480p is below any
 * encoder's ceiling, so in every case there is nothing here worth routing on.
 */
export function requestedShortSide(
	args: Record<string, unknown> | null | undefined,
): number | null {
	if (!args) return null;
	const width = Number(args.width);
	const height = Number(args.height);
	if (
		Number.isFinite(width) &&
		width > 0 &&
		Number.isFinite(height) &&
		height > 0
	) {
		return Math.min(width, height);
	}
	const quality =
		typeof args.outputQuality === "string" ? args.outputQuality : "";
	const tier = RESOLUTION_SHORT_SIDE[quality];
	return typeof tier === "number" ? tier : null;
}

/**
 * Whether this device can be asked to do this class of work.
 *
 * Absent information is a yes, throughout. The only signals acted on are ones the
 * client positively reported.
 */
export function deviceCanHandle(
	demand: ToolDemand,
	caps: DeviceCapabilities | null | undefined,
	tool?: string,
	shortSide?: number | null,
): boolean {
	if (
		tool === "editor_generate_mesh" ||
		tool === "editor_generate_product_mesh" ||
		tool === "editor_compose_image" ||
		tool === "editor_animate_scene" ||
		tool === "editor_upscale_video" ||
		tool === "editor_interview"
	) {
		return false;
	}
	if (demand === "light") return true;
	if (!caps) return true;

	// A device that just failed this class twice is not asked again for a while.
	if (caps.degraded?.includes(demand)) return false;
	// A tab out of memory cannot take another model, a GPU job or a render; the
	// job would not finish slowly, it would kill the tab.
	if (caps.pressure === "critical") return false;

	if (demand === "model") {
		// Weak desktops keep this work (WASM Whisper / wllama are slow, not broken).
		// A phone is the exception: the weights alone exhaust its memory budget.
		if (caps.isMobile === true) return false;
		// Budget-aware: what the tool's models need, less what is already
		// resident, has to fit in what the tab may still hold. Both figures
		// must be positively reported.
		if (
			typeof caps.budgetBytes === "number" &&
			typeof caps.loadedBytes === "number" &&
			typeof tool === "string"
		) {
			const need = toolModelBytes(tool, { llmBytes: caps.llmBytes, ready: caps.ready });
			if (need > 0 && caps.budgetBytes - caps.loadedBytes < need) return false;
		}
		return true;
	}

	if (demand === "gpu") {
		// A phone that reports an adapter still cannot hold a multi-GB diffusion
		// model; the tab is killed mid-load rather than failing cleanly.
		if (caps.isMobile === true) return false;
		return caps.webgpu !== false;
	}

	if (demand === "index") {
		// Strong desktops only. Unlike `model`, an index is hours of CPU on a weak
		// machine, so a device that positively reports neither WebGPU nor eight
		// cores is not asked; one that reports nothing still is (fail-open).
		if (caps.isMobile === true) return false;
		if (caps.pressure === "elevated") return false;
		if (caps.webgpu === false && (typeof caps.cpuCores !== "number" || caps.cpuCores < INDEX_MIN_CORES)) {
			return false;
		}
		if (
			typeof caps.budgetBytes === "number" &&
			typeof caps.loadedBytes === "number" &&
			caps.budgetBytes - caps.loadedBytes < INDEX_MIN_FREE_BYTES
		) {
			return false;
		}
		return true;
	}

	// render
	//
	// A size this encoder has been measured as unable to write is a hard no, and
	// it is checked before the tier/cores heuristics because it is the only
	// signal here that is a measurement rather than a proxy. Both numbers have to
	// be positively reported — an unprobed device still counts as capable.
	if (
		typeof shortSide === "number" &&
		shortSide > 0 &&
		typeof caps.maxEncodeShortSide === "number" &&
		shortSide > caps.maxEncodeShortSide
	) {
		return false;
	}
	if (caps.tier === "low") return false;
	// Phones throttle hard and background aggressively, which shows up as a stalled
	// job rather than a slow one.
	if (caps.isMobile === true) return false;
	if (typeof caps.cpuCores === "number" && caps.cpuCores < MIN_RENDER_CORES) {
		return false;
	}
	if (
		typeof caps.memoryGb === "number" &&
		caps.memoryGb < MIN_RENDER_MEMORY_GB
	) {
		return false;
	}
	return true;
}

/**
 * Whether a job should go straight to the container because no online device can do
 * it. Callers must already have established that the fallback is enabled.
 *
 * `devices` is every online session's capability snapshot. Empty means no tab at all,
 * which is the pre-existing no-session path and not this function's business — it
 * returns false so that path keeps its own error message.
 */
export function shouldRouteForCapability(
	tool: string,
	devices: (DeviceCapabilities | null)[],
	args?: Record<string, unknown> | null,
): boolean {
	const demand = toolDemand(tool);
	if (demand === "light") return false;
	// The worker is the destination, not a candidate.
	const userDevices = devices.filter((caps) => caps?.headless !== true);
	if (userDevices.length === 0) return false;
	const shortSide = requestedShortSide(args);
	return !userDevices.some((caps) =>
		deviceCanHandle(demand, caps, tool, shortSide),
	);
}

/**
 * Why a job was routed, for the log line and the progress note. Worth spelling out:
 * "ran in the cloud" with no reason is indistinguishable from a billing surprise.
 */
export function capabilityRouteReason(
	tool: string,
	devices: (DeviceCapabilities | null)[],
	args?: Record<string, unknown> | null,
): string {
	const userDevices = devices.filter((caps) => caps?.headless !== true);
	const seen = userDevices.map(describeDevice).join("; ");
	// Naming what the devices reported is the difference between a log line you can
	// act on and one that just says a decision happened.
	const detail = seen ? ` (${seen})` : "";
	const demand = toolDemand(tool);
	if (demand === "model") {
		return `${tool} loads a local model (Whisper / LLM) and every connected device is a phone${detail}`;
	}
	if (demand === "gpu") {
		if (
			userDevices.length > 0 &&
			userDevices.every((caps) => caps?.isMobile === true)
		) {
			return `${tool} needs a desktop GPU and every connected device is a phone${detail}`;
		}
		return `${tool} needs a GPU and no connected device reported a WebGPU adapter${detail}`;
	}
	if (demand === "index") {
		return `${tool} runs the vision-index models over every still and no connected desktop has WebGPU or ${INDEX_MIN_CORES} cores with the headroom${detail}`;
	}
	// Distinguish "too slow to bother" from "measured as unable to encode this
	// size" — they lead to different fixes, and a user told their 8-core desktop
	// is below a 4-core threshold would rightly not believe us.
	const shortSide = requestedShortSide(args);
	if (
		shortSide !== null &&
		userDevices.some(
			(caps) =>
				typeof caps?.maxEncodeShortSide === "number" &&
				shortSide > caps.maxEncodeShortSide,
		)
	) {
		return `${tool} was asked for a ${shortSide}px short side and no connected device's encoder reached it${detail}`;
	}
	return `${tool} is render-heavy and every connected device is below the ${MIN_RENDER_CORES}-core / ${MIN_RENDER_MEMORY_GB}GB non-mobile threshold${detail}`;
}

function describeDevice(caps: DeviceCapabilities | null): string {
	if (!caps) return "unknown device";
	const bits: string[] = [];
	if (caps.tier) bits.push(`${caps.tier} tier`);
	if (typeof caps.cpuCores === "number") bits.push(`${caps.cpuCores} cores`);
	if (typeof caps.memoryGb === "number") bits.push(`${caps.memoryGb}GB`);
	if (caps.webgpu === false) bits.push("no WebGPU");
	if (caps.isMobile === true) bits.push("mobile");
	if (typeof caps.maxEncodeShortSide === "number") {
		bits.push(`encodes to ${caps.maxEncodeShortSide}p`);
	}
	return bits.length > 0 ? bits.join("/") : "unknown device";
}

/**
 * Parse a snapshot off a device_sessions row.
 *
 * Hand-written rather than trusting the column: it is written by a client, so a row
 * can hold anything, and a malformed snapshot must degrade to "unknown" (capable)
 * rather than throw inside dispatch.
 */
export function parseCapabilities(value: unknown): DeviceCapabilities | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const raw = value as Record<string, unknown>;
	const out: DeviceCapabilities = {};

	if (raw.tier === "low" || raw.tier === "mid" || raw.tier === "high") {
		out.tier = raw.tier;
	}
	if (typeof raw.cpuCores === "number" && Number.isFinite(raw.cpuCores)) {
		out.cpuCores = raw.cpuCores;
	}
	if (typeof raw.memoryGb === "number" && Number.isFinite(raw.memoryGb)) {
		out.memoryGb = raw.memoryGb;
	}
	if (typeof raw.webgpu === "boolean") out.webgpu = raw.webgpu;
	if (typeof raw.isMobile === "boolean") out.isMobile = raw.isMobile;
	if (typeof raw.headless === "boolean") out.headless = raw.headless;
	if (typeof raw.editorOpen === "boolean") out.editorOpen = raw.editorOpen;
	if (typeof raw.busy === "boolean") out.busy = raw.busy;
	if (typeof raw.sessionSaved === "boolean") out.sessionSaved = raw.sessionSaved;
	if (typeof raw.unsaved === "boolean") out.unsaved = raw.unsaved;
	if (typeof raw.visible === "boolean") out.visible = raw.visible;
	if (typeof raw.llmWrites === "boolean") out.llmWrites = raw.llmWrites;
	if (typeof raw.heldTemplateId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(raw.heldTemplateId)) {
		out.heldTemplateId = raw.heldTemplateId;
	}
	if (typeof raw.instanceId === "string" && raw.instanceId.trim()) {
		out.instanceId = raw.instanceId.trim();
	}
	if (
		typeof raw.maxEncodeShortSide === "number" &&
		Number.isFinite(raw.maxEncodeShortSide) &&
		raw.maxEncodeShortSide > 0
	) {
		out.maxEncodeShortSide = raw.maxEncodeShortSide;
	}
	for (const key of ["loadedBytes", "budgetBytes", "llmBytes", "ramEstimateBytes"] as const) {
		const n = raw[key];
		if (typeof n === "number" && Number.isFinite(n) && n >= 0) out[key] = n;
	}
	if (raw.pressure === "ok" || raw.pressure === "elevated" || raw.pressure === "critical") {
		out.pressure = raw.pressure;
	}
	if (
		raw.gpuClass === "unified" ||
		raw.gpuClass === "discrete" ||
		raw.gpuClass === "integrated" ||
		raw.gpuClass === "software"
	) {
		out.gpuClass = raw.gpuClass;
	}
	if (typeof raw.isolated === "boolean") out.isolated = raw.isolated;
	if (typeof raw.aiWindow === "boolean") out.aiWindow = raw.aiWindow;
	if (Array.isArray(raw.ready)) {
		const ready = raw.ready.filter((v): v is string => typeof v === "string" && v.length > 0);
		if (ready.length > 0) out.ready = ready;
	}
	if (Array.isArray(raw.degraded)) {
		const degraded = raw.degraded.filter(isBreakerClass);
		if (degraded.length > 0) out.degraded = degraded;
	}

	return Object.keys(out).length > 0 ? out : null;
}
