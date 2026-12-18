/**
 * lib/device/local-ai-fit.ts — whether a phone's browser can hold a local AI model,
 * decided before anything downloads.
 *
 * A computer is not limited here: the browser-AI budget
 * (lib/browser-ai/budget.ts) and each feature's own checks decide there. A
 * phone or tablet gets a memory allowance for models, on top of the editor
 * itself, and a model whose resident size is larger is refused with both
 * numbers, so nothing starts that the browser would kill. The sizes are the
 * table the model manager budgets with (lib/browser-ai/model-sizes.ts), with
 * GPU memory counted as memory, since a phone's GPU shares it.
 *
 * - iPhone and iPad (every browser there is WebKit): 200 MB. iOS gives a page
 *   no memory figure and closes it without an error past its limit; a
 *   Whisper load that grew past about 250 MB was enough to have the web
 *   process killed in an iOS webview (PipelineSourcesTab.tsx,
 *   app/api/source-transcribe/offload/route.ts).
 * - Android: a quarter of navigator.deviceMemory, so the 4 GB class gets the
 *   1 GB the browser-AI budget gives a phone (RAM_BUDGET_MOBILE) and Chrome's
 *   cap of 8 GB gets 2 GB. With no figure (Firefox), 512 MB, the line
 *   isModelHeavyForDevice draws for a phone without one.
 *
 * Pure: the device is passed in, so the table is tested for every device class.
 */

import { deviceFitText, pageLocale } from "@/lib/i18n/page-text";
import { estimateFamilyBytes, estimateLlmBytes, familiesForTool } from "@/lib/browser-ai/model-sizes";
import { GB, MB, type ModelFamily } from "@/lib/browser-ai/types";
import { DEFAULT_MODEL_ID, directorMcpBrowserModelOk, getModelById, MODEL_CATALOG } from "@/lib/llm/backends/model-catalog";

/** The local models a phone could be asked to load, by what they are for. */
export type LocalModel =
	/** Transcription, captions from audio and dictation: Whisper small (timestamped). */
	| "whisper"
	/** Voiceover: Kokoro. */
	| "kokoro"
	/** Visual search queries: CLIP. */
	| "clip"
	/** The vision index: text, objects, scenes and faces. */
	| "vision-index"
	/** A translation pair with its own small model (opus-mt). */
	| "translate"
	/** A pair only the large many-language model covers (M2M100). */
	| "translate-m2m100"
	/** Talking portrait (the neural models it tries first). */
	| "talking-portrait"
	/** The smallest language model the AI Director can use. */
	| "director-llm"
	/** The model that writes social copy, as a phone loads it by default (defaultPrimary). */
	| "writing-llm"
	/** The picture model (media_understand, scene captions). */
	| "vlm";

export interface LocalDevice {
	/** A phone or tablet browser (lib/device/mobile.ts). */
	mobile: boolean;
	/** iPhone, iPad or iPod, where every browser is WebKit. */
	ios: boolean;
	/** An iPad or an Android tablet: the message says "tablet". */
	tablet?: boolean;
	/**
	 * navigator.deviceMemory in GB: rounded down to a power of two and capped
	 * at 8 by Chrome. Null where the browser gives none (Safari, Firefox).
	 */
	deviceMemoryGb: number | null;
}

export type LocalModelFit =
	| { ok: true; needBytes: number; allowBytes: number | null }
	| { ok: false; needBytes: number; allowBytes: number; message: string };

/** What iOS lets a page hold in models, past which it closes the page without an error. */
export const IOS_MODEL_ALLOWANCE = 200 * MB;
/** The share of an Android phone's reported memory its browser may fill with models. */
export const ANDROID_MODEL_SHARE = 0.25;
/** Chrome reports at most 8 GB, whatever the phone has. */
export const DEVICE_MEMORY_CAP_GB = 8;
/** An Android phone that reports no memory figure. */
export const UNKNOWN_PHONE_ALLOWANCE = 512 * MB;
/** The context the Director's language model needs (directorMcpBrowserModelOk). */
const DIRECTOR_CONTEXT_TOKENS = 4096;

/** Resident bytes of a table family on a phone: GPU memory is the same memory there. */
function familyBytes(family: ModelFamily, variant: string | null = null): number {
	const est = estimateFamilyBytes(family, variant, { gpu: false });
	return Math.max(est.ramBytes + est.vramBytes, est.peakRamBytes ?? 0);
}

/** The smallest language model the Director accepts, sized with the context it needs. */
function smallestDirectorLlmBytes(): number {
	let best = Number.POSITIVE_INFINITY;
	for (const entry of MODEL_CATALOG) {
		if (!directorMcpBrowserModelOk(entry.id)) continue;
		const est = estimateLlmBytes(entry, { gpu: false, contextTokens: DIRECTOR_CONTEXT_TOKENS });
		best = Math.min(best, est.ramBytes + est.vramBytes);
	}
	return Number.isFinite(best) ? best : estimateFamilyBytes("llm", null).ramBytes;
}

/**
 * The writing model a phone loads unless its person picked another: a phone's
 * default choice is DEFAULT_MODEL_ID (defaultPrimary in browser-ai-preference.ts).
 */
function phoneWritingLlmBytes(): number {
	const entry = getModelById(DEFAULT_MODEL_ID);
	if (!entry) return estimateFamilyBytes("llm", null).ramBytes;
	const est = estimateLlmBytes(entry, { gpu: false });
	return est.ramBytes + est.vramBytes;
}

/** What each model holds on a phone. Its name is under deviceFit.models (lib/i18n/messages). */
const MODELS: Record<LocalModel, { bytes: () => number }> = {
	whisper: { bytes: () => familyBytes("whisper", "small") },
	kokoro: { bytes: () => familyBytes("kokoro") },
	clip: { bytes: () => familyBytes("clip") },
	"vision-index": {
		bytes: () => familiesForTool("source_index_vision").reduce((sum, f) => sum + familyBytes(f), 0),
	},
	translate: { bytes: () => familyBytes("translate", "opus-mt") },
	"translate-m2m100": { bytes: () => familyBytes("translate", "m2m100") },
	"talking-portrait": { bytes: () => familyBytes("talking-portrait") },
	"director-llm": { bytes: smallestDirectorLlmBytes },
	"writing-llm": { bytes: phoneWritingLlmBytes },
	vlm: { bytes: () => familyBytes("vlm") },
};

export const LOCAL_MODELS = Object.keys(MODELS) as LocalModel[];

/** What `model` is called in a sentence, in the page's language: "Speech recognition (Whisper)". */
export function localModelLabel(model: LocalModel): string {
	return deviceFitText(`models.${model}`);
}

/** Bytes `model` holds while it runs on a phone. */
export function localModelBytes(model: LocalModel): number {
	return MODELS[model].bytes();
}

/**
 * Bytes of models this device's browser may hold, or null on a computer,
 * where this layer sets no limit.
 */
export function mobileModelAllowance(device: LocalDevice): number | null {
	if (!device.mobile) return null;
	if (device.ios) return IOS_MODEL_ALLOWANCE;
	const gb = device.deviceMemoryGb;
	if (typeof gb === "number" && Number.isFinite(gb) && gb > 0) {
		return Math.min(gb, DEVICE_MEMORY_CAP_GB) * GB * ANDROID_MODEL_SHARE;
	}
	return UNKNOWN_PHONE_ALLOWANCE;
}

/** "700 MB", "512 MB", "2.4 GB", "2 GB". */
export function formatModelBytes(bytes: number): string {
	if (bytes < GB) return `${Math.max(1, Math.round(bytes / MB))} MB`;
	return `${(Math.round((bytes / GB) * 10) / 10).toString()} GB`;
}

/** {@link formatModelBytes} in the page's language: "2,4 Go" in French. */
function formatModelBytesHere(bytes: number): string {
	const number = (n: number) => new Intl.NumberFormat(pageLocale(), { useGrouping: false, maximumFractionDigits: 1 }).format(n);
	if (bytes < GB) return deviceFitText("mb", { n: number(Math.max(1, Math.round(bytes / MB))) });
	return deviceFitText("gb", { n: number(Math.round((bytes / GB) * 10) / 10) });
}

/** Whether this device's browser can hold `model`, and the line to show when it cannot. */
export function localModelFit(device: LocalDevice, model: LocalModel): LocalModelFit {
	const needBytes = localModelBytes(model);
	const allowBytes = mobileModelAllowance(device);
	if (allowBytes === null || needBytes <= allowBytes) return { ok: true, needBytes, allowBytes };
	const kind = device.tablet ? "tablet" : "phone";
	return {
		ok: false,
		needBytes,
		allowBytes,
		message: deviceFitText("needsMemory", {
			model: localModelLabel(model),
			need: formatModelBytesHere(needBytes),
			allow: formatModelBytesHere(allowBytes),
			kind,
		}),
	};
}

/** What the phone strip names: editing and export, then the features below. Ids for the translated strip (guest.phoneStrip.features). */
export type StripFeature = "editing" | "export" | "transcription" | "voiceover" | "visualSearch" | "director";

/** The features the phone strip names, in the order it names them. */
const STRIP_FEATURES: readonly { model: LocalModel; id: StripFeature }[] = [
	{ model: "whisper", id: "transcription" },
	{ model: "kokoro", id: "voiceover" },
	{ model: "clip", id: "visualSearch" },
	{ model: "director-llm", id: "director" },
];

/** Each one's English, for {@link localDeviceLine}. */
const STRIP_NAMES: Record<StripFeature, string> = {
	editing: "editing",
	export: "export",
	transcription: "transcription",
	voiceover: "voiceover",
	visualSearch: "visual search",
	director: "the AI Director",
};

/**
 * The phone strip's facts, as ids: what runs on this device, what is too
 * large for its browser, and whether it can encode video. Null on a computer,
 * and when everything runs here. {@link localDeviceLine} is the same in English.
 */
export function localDeviceParts(
	device: LocalDevice,
	opts: { videoEncoder: boolean },
): { kind: "phone" | "tablet"; runs: StripFeature[]; tooLarge: StripFeature[]; videoEncoder: boolean } | null {
	if (!device.mobile) return null;
	const runs: StripFeature[] = ["editing", ...(opts.videoEncoder ? (["export"] as const) : [])];
	const tooLarge: StripFeature[] = [];
	for (const f of STRIP_FEATURES) {
		if (localModelFit(device, f.model).ok) runs.push(f.id);
		else tooLarge.push(f.id);
	}
	if (!tooLarge.length && opts.videoEncoder) return null;
	return { kind: device.tablet ? "tablet" : "phone", runs, tooLarge, videoEncoder: opts.videoEncoder };
}

function sentenceList(items: readonly string[]): string {
	if (items.length <= 1) return items[0] ?? "";
	return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function capitalized(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The one line a guest on a phone or tablet is shown about what runs there:
 * what runs on the device, and which models are larger than its browser
 * allows (`tooLarge`, for the sign-up link after it). Null on a computer, and
 * when everything runs here.
 */
export function localDeviceLine(
	device: LocalDevice,
	opts: { videoEncoder: boolean },
): { text: string; tooLarge: boolean } | null {
	const facts = localDeviceParts(device, opts);
	if (!facts) return null;
	const runs = facts.runs.map((id) => STRIP_NAMES[id]);
	const tooLarge = facts.tooLarge.map((id) => STRIP_NAMES[id]);
	const parts = [`${capitalized(sentenceList(runs))} ${runs.length === 1 ? "runs" : "run"} on this ${facts.kind}.`];
	if (!opts.videoEncoder) {
		parts.push("This browser cannot encode video: still images, GIFs and audio export here.");
	}
	if (tooLarge.length) {
		parts.push(
			`${capitalized(sentenceList(tooLarge))} ${tooLarge.length === 1 ? "needs" : "need"} more memory than its browser allows.`,
		);
	}
	return { text: parts.join(" "), tooLarge: tooLarge.length > 0 };
}
