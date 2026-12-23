/**
 * May a vision index (`source_index_vision`) run in the user's own tab?
 *
 * The box tier runs PP-OCRv4, YOLOS-tiny, DINOv2-small and YuNet + AuraFace as
 * CPU ONNX; the same files run in ORT-web, so a strong desktop can index its
 * own footage and keep a box free. The rule, decided with the user:
 *
 * - `box-first`: a vision box, as before.
 * - `browser-first`: the tab whenever one is index-capable.
 * - `auto`: the tab only when no vision box is live.
 *
 * "Index-capable" is `deviceCanHandle("index")`: a desktop with WebGPU or
 * eight cores, headroom for the models and the decoded frames, and no memory
 * pressure. The job is enqueued without the sidecar stamp, so the tab claims
 * it within the 45 s grace window and a box may take it after that; the
 * claim is atomic, so the first wins.
 *
 * Sentence windows (`source_index_segments`) and their search
 * (`source_search_vision`) follow the same preference: CLIP ViT-B/32 runs
 * in the tab and on a box with the same input recipe, so either may make or
 * search a file's windows. `tabOnly` is
 * also how a Free account's own desktop does this work: the box is never an
 * option for it, so the preference and the fleet do not matter.
 *
 * Who is talking (`source_index_speakers`) follows it too: the tab runs the
 * boxes' voice separator built for the browser and the face models of the
 * index (packages/actioneditor-editor/services/browser-speakers/), so it asks for
 * what an index asks for. Its box is a vision replica reporting `speakers`.
 *
 * Card meaning vectors (`source_embed_cards`, lib/text-embed/cards-job.ts)
 * are a tab's alone: no box and no editor box's Chrome makes one, so the
 * relay never asks this rule about them (lib/mcp/relay.ts
 * embedCardsTabRoute). The tool is listed here for what a tab needs to run
 * it: like CLIP it is one model, a load rather than the index set.
 * Pure; the relay supplies rows.
 */

import { type DeviceCapabilities, deviceCanHandle } from "./device-capability-routing";

export type IndexPreference = "auto" | "box-first" | "browser-first";

export const INDEX_TAB_TOOLS: readonly string[] = [
	"source_index_vision",
	"source_index_segments",
	"source_search_vision",
	"source_index_speakers",
	"source_embed_cards",
];

/** Who is talking: its box is a vision replica that reports the voice models. */
export const SPEAKERS_TAB_TOOL = "source_index_speakers";

/** The CLIP pair: one ~350 MB model, a load rather than the four-family index. */
export const CLIP_TAB_TOOLS: readonly string[] = ["source_index_segments", "source_search_vision"];

/** Card meaning vectors: snowflake-arctic-embed-m-v2.0, also one model, and only ever in a tab. */
export const TEXT_EMBED_TAB_TOOL = "source_embed_cards";

/** The index tools a tab runs with one model, asked of a device as a model load, not an index. */
const ONE_MODEL_TAB_TOOLS: readonly string[] = [...CLIP_TAB_TOOLS, TEXT_EMBED_TAB_TOOL];

export function parseIndexPreference(raw: unknown): IndexPreference {
	return raw === "box-first" || raw === "browser-first" ? raw : "auto";
}

/** A desktop tab with the cores or GPU, the headroom and no pressure to index. */
export function tabCanIndex(tool: string, caps: DeviceCapabilities | null | undefined): boolean {
	if (!caps || caps.headless === true || caps.isMobile === true) return false;
	return deviceCanHandle(ONE_MODEL_TAB_TOOLS.includes(tool) ? "model" : "index", caps, tool);
}

export interface IndexRouteInput {
	tool: string;
	devices: (DeviceCapabilities | null)[];
	preference: IndexPreference;
	/** A box with the vision-index weights (or the user's own studio) is up right now. */
	boxLive: boolean;
	/** No box may take this: a CLIP search, or a plan without cloud processing. */
	tabOnly?: boolean;
}

export type IndexRoute = { browser: true; reason: string } | { browser: false; reason: string };

export function routeIndexToBrowser(input: IndexRouteInput): IndexRoute {
	if (!INDEX_TAB_TOOLS.includes(input.tool)) return { browser: false, reason: "not a tab index tool" };
	if (input.preference === "box-first" && !input.tabOnly) return { browser: false, reason: "preference: box first" };
	const capable = input.devices.find((d) => tabCanIndex(input.tool, d));
	if (!capable) return { browser: false, reason: "no connected desktop can index" };
	const what = capable.webgpu ? "WebGPU" : `${capable.cpuCores ?? "many"} cores`;
	if (input.tabOnly) return { browser: true, reason: `tab only; a desktop with ${what} is connected` };
	if (input.preference === "browser-first") return { browser: true, reason: `preference: browser first; a desktop with ${what} is connected` };
	if (input.boxLive) return { browser: false, reason: "a vision box is live" };
	return { browser: true, reason: `no vision box is live; a desktop with ${what} is connected` };
}

/**
 * Why none of a person's open tabs can index: "full", a desktop tab is open and could index but is
 * holding too much in memory right now (a reload empties it); "none", no desktop tab that could.
 */
export function tabIndexBlock(tool: string, devices: (DeviceCapabilities | null | undefined)[]): "full" | "none" {
	for (const caps of devices) {
		if (!caps || tabCanIndex(tool, caps)) continue;
		const emptied = { ...caps, pressure: undefined, ...(typeof caps.loadedBytes === "number" ? { loadedBytes: 0 } : {}) };
		if (tabCanIndex(tool, emptied)) return "full";
	}
	return "none";
}

/** The refusal when no cloud worker can index and the person's open tab is too full to. */
export const VISION_TAB_FULL_REASON = "This browser tab is holding too much in memory to index right now. Reload this page, then press again.";
