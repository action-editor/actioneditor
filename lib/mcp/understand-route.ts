/**
 * May `media_understand` run in the user's own tab?
 *
 * The box runs Qwen3-VL 8B. A desktop tab can run a small GGUF vision
 * model through wllama (lib/browser-ai/families/vlm.ts) for every mode a
 * few stills answer: describe, ask, compare, objects and OCR, each under the
 * same prompt and grammar as the box (lib/vision/understand.ts), and the
 * scene timeline (clipTimeline, up to 120 stills, browser-clip-timeline.ts).
 * The rule mirrors the vision index (lib/mcp/index-route.ts):
 *
 * - `box-first`: a vision box, as before.
 * - `browser-first`: the tab whenever one can hold the model.
 * - `auto`: the tab only when no vision box is live.
 *
 * `tabOnly` is a plan without cloud processing: its own desktop or nothing,
 * whatever the preference. Pure; the relay supplies rows.
 */

import { type DeviceCapabilities, deviceCanHandle } from "./device-capability-routing";
import type { IndexPreference } from "./index-route";

export const TAB_UNDERSTAND_MODES: readonly string[] = ["describe", "ask", "compare", "objects", "ocr"];

/**
 * The other vision jobs a tab answers the same way: the layout QC (the nudity check +
 * the picture model + PP-OCR, packages/actioneditor-editor/services/browser-qc.ts)
 * and the face compare (browser-compare.ts). Their `mode` is moot.
 */
export const TAB_VISION_TOOLS: readonly string[] = [
	"media_understand",
	"queue_qc_render",
	"editor_compare_media",
	// Scene captions for search: the same picture model over each keyframe.
	"source_index_moments",
];

export function tabUnderstandMode(mode: unknown): boolean {
	return typeof mode === "string" && TAB_UNDERSTAND_MODES.includes(mode);
}

/** A desktop tab with room for the picture model and no pressure. */
export function tabCanUnderstand(caps: DeviceCapabilities | null | undefined, tool = "media_understand"): boolean {
	if (!caps || caps.headless === true || caps.isMobile === true) return false;
	return deviceCanHandle(tool === "editor_compare_media" ? "index" : "model", caps, tool);
}

export interface UnderstandRouteInput {
	/** media_understand unless named: the QC and the compare have no mode. */
	tool?: string;
	mode: unknown;
	/** The box-only shapes: a scene timeline, a pinned machine. */
	boxOnly?: boolean;
	devices: (DeviceCapabilities | null)[];
	preference: IndexPreference;
	/** A box with Qwen3-VL (or the user's own studio) is up right now. */
	boxLive: boolean;
	tabOnly?: boolean;
}

export type UnderstandRoute = { browser: true; reason: string } | { browser: false; reason: string };

export function routeUnderstandToBrowser(input: UnderstandRouteInput): UnderstandRoute {
	const tool = input.tool ?? "media_understand";
	if (input.boxOnly) return { browser: false, reason: "box only" };
	if (!TAB_VISION_TOOLS.includes(tool)) return { browser: false, reason: `${tool} stays on the box` };
	if (tool === "media_understand" && !tabUnderstandMode(input.mode)) return { browser: false, reason: `mode ${String(input.mode)} stays on the box` };
	if (input.preference === "box-first" && !input.tabOnly) return { browser: false, reason: "preference: box first" };
	const capable = input.devices.find((d) => tabCanUnderstand(d, tool));
	if (!capable) return { browser: false, reason: "no connected desktop can hold the picture model" };
	const what = capable.webgpu ? "WebGPU" : `${capable.cpuCores ?? "many"} cores`;
	if (input.tabOnly) return { browser: true, reason: `tab only; a desktop with ${what} is connected` };
	if (input.preference === "browser-first") return { browser: true, reason: `preference: browser first; a desktop with ${what} is connected` };
	if (input.boxLive) return { browser: false, reason: "a vision box is live" };
	return { browser: true, reason: `no vision box is live; a desktop with ${what} is connected` };
}
