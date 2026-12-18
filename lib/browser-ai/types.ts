/**
 * Shared types for the browser AI manager (lib/browser-ai/*).
 *
 * Pure TypeScript, no React, no DOM access at module scope: these files are
 * type-checked by the root tsc, imported by both the app and the
 * packages/actioneditor-editor surfaces, and exercised by `tsx --test` on Node.
 */

export const MB = 1024 * 1024;
export const GB = 1024 * MB;

/** Every model family that can be resident in a browser realm. */
export type ModelFamily =
	| "llm"
	| "kokoro"
	| "whisper"
	| "chatterbox"
	| "talking-portrait"
	| "mediapipe-segmenter"
	| "mediapipe-face"
	| "mediapipe-object"
	| "mediapipe-pose"
	| "clip"
	| "vlm"
	| "tesseract"
	| "ffmpeg"
	| "translate"
	| "ocr"
	| "detector"
	| "dino"
	| "face-embed"
	| "segment-embed"
	| "nudenet"
	| "text-embed"
	| "speakers";

export const MODEL_FAMILIES: readonly ModelFamily[] = [
	"llm",
	"kokoro",
	"whisper",
	"chatterbox",
	"talking-portrait",
	"mediapipe-segmenter",
	"mediapipe-face",
	"mediapipe-object",
	"mediapipe-pose",
	"clip",
	"vlm",
	"tesseract",
	"ffmpeg",
	"translate",
	"ocr",
	"detector",
	"dino",
	"face-embed",
	"segment-embed",
	"nudenet",
	"text-embed",
	"speakers",
];

export function isModelFamily(value: unknown): value is ModelFamily {
	return (
		typeof value === "string" &&
		(MODEL_FAMILIES as readonly string[]).includes(value)
	);
}

/**
 * Who is asking. Eviction frees idle work first, then background work, and
 * only then anything a user is waiting on; an interactive requester may also
 * run over budget when nothing can be freed, a background one may not.
 */
export type LeasePriority = "interactive" | "background" | "idle";

export const PRIORITY_RANK: Record<LeasePriority, number> = {
	idle: 0,
	background: 1,
	interactive: 2,
};

export type EntryState =
	| "unloaded"
	| "loading"
	| "ready"
	| "evicting"
	| "error";

export interface FamilyEstimate {
	/** Bytes resident in the renderer (wasm heaps, JS, worker memory). */
	ramBytes: number;
	/** Bytes resident on the GPU. On unified memory these share the RAM pool. */
	vramBytes: number;
	/** Transient high-water mark during load, when known to exceed the resident figure. */
	peakRamBytes?: number;
}

export interface LedgerEntry {
	family: ModelFamily;
	/** Which weights: a model id for the LLM, a size for Whisper, a language pair for translate. */
	variant: string | null;
	state: EntryState;
	ramBytes: number;
	vramBytes: number;
	/** True once the bytes came from load progress rather than a table. */
	measured: boolean;
	/** Epoch ms of the last acquire or release. */
	lastUsed: number;
	pinned: boolean;
	/** Open leases. A family with a lease is never evicted. */
	leases: number;
	/** Highest priority among open leases, or of the last lease when none are open. */
	priority: LeasePriority;
	error: string | null;
	/** Epoch ms the load started, for the stall watchdog and telemetry. */
	loadStartedAt: number | null;
	/**
	 * This realm uses the copy another tab of this browser (or the shared AI
	 * worker) holds; its bytes are counted there, not here (shared-models/).
	 */
	remote?: { holder: string; where: "tab" | "worker" } | null;
	/**
	 * This realm holds the model for other tabs too. `keptForOthers` while
	 * another tab has work queued, running, a lease open, or used it within the
	 * last minute: the idle sweep and pressure eviction leave it alone then.
	 */
	sharing?: { tabs: number; queued: number; running: number; leases: number; keptForOthers: boolean } | null;
}

export type PressureLevel = "ok" | "elevated" | "critical";

/** How aggressively this device frees models. See budget.ts devicePolicyFor. */
export type DevicePolicy = "pin" | "balanced" | "free";

/**
 * How much of the manager's decision is acted on. Starts at observe: the ledger
 * runs and logs what it would evict, and nothing is unloaded on its account.
 */
export type EnforceMode = "observe" | "soft" | "enforce";

export type GpuClass = "unified" | "discrete" | "integrated" | "software";

export type NoticeKind =
	| "evicted"
	| "heavy"
	| "cpu-mode"
	| "over-budget"
	| "gpu-oom"
	| "pressure"
	| "blocked"
	| "crash"
	| "shared"
	| "ai-window"
	/** The desktop app or AWS editor could not run work, and the browser took it. */
	| "machine-fallback";

export interface BrowserAiNotice {
	kind: NoticeKind;
	/** Family the notice is about. */
	family?: ModelFamily;
	variant?: string | null;
	/** Who caused it, when another family did. */
	by?: { family: ModelFamily; reason: string };
	message: string;
	at: number;
}

/** Raised when a family cannot be made resident within the budget. */
export class BudgetExceededError extends Error {
	readonly family: ModelFamily;
	readonly needBytes: number;
	readonly blockedBy: Array<{
		family: ModelFamily;
		variant: string | null;
		bytes: number;
	}>;
	constructor(
		family: ModelFamily,
		needBytes: number,
		blockedBy: Array<{
			family: ModelFamily;
			variant: string | null;
			bytes: number;
		}>,
		message?: string,
	) {
		super(message ?? budgetMessage(family, needBytes, blockedBy));
		this.name = "BudgetExceededError";
		this.family = family;
		this.needBytes = needBytes;
		this.blockedBy = blockedBy;
	}
}

function budgetMessage(
	family: ModelFamily,
	needBytes: number,
	blockedBy: Array<{
		family: ModelFamily;
		variant: string | null;
		bytes: number;
	}>,
): string {
	const holders = blockedBy
		.map((b) => `${b.family} (${formatBytes(b.bytes)})`)
		.join(", ");
	return holders
		? `Not enough memory for ${family} (${formatBytes(needBytes)}): still in use by ${holders}.`
		: `Not enough memory for ${family} (${formatBytes(needBytes)}).`;
}

export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
	if (bytes >= GB) {
		const gb = bytes / GB;
		return `${gb >= 10 ? Math.round(gb) : Math.round(gb * 10) / 10} GB`;
	}
	return `${Math.max(1, Math.round(bytes / MB))} MB`;
}
