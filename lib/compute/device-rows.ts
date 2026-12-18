/**
 * The "this device or the cloud" rows of "Where work runs", in
 * the same list form as the generation rows (lib/compute/work-routes.ts): an order of runners, the
 * first that can take the job gets it and the other is the fallback.
 *
 * These rows have two runners, this device (`here`: this browser, or the desktop app or AWS editor
 * the page runs in) and the site's cloud (`site`), and each is stored in the account route field it
 * always had, as one of the three values the server reads (`auto`, `browser-first`, `box-first`), so
 * nothing that routes them changes:
 *
 *   - not set (`auto`): the site's rule for that kind of work decides each time;
 *   - here, then the site: `browser-first`;
 *   - the site, then here: `box-first`.
 *
 * Voice (narration and voiceovers) is a row of its own since 2026-12-12 (`voiceInBrowser`): set to
 * the cloud first, a voiceover runs on a cloud editor even when a tab of the person's is open.
 *
 * Pure.
 */

import type { ThreeWay } from "@/lib/browser-ai/browser-ai-preference";

export const DEVICE_ROWS = ["transcribe", "index", "understand", "language", "translate", "voice"] as const;
export type DeviceRow = (typeof DEVICE_ROWS)[number];

/** The account route field each row is stored in. */
export const DEVICE_ROW_FIELD = {
	transcribe: "transcribeInBrowser",
	index: "indexInBrowser",
	understand: "understandInBrowser",
	language: "languageInBrowser",
	translate: "translateInBrowser",
	voice: "voiceInBrowser",
} as const satisfies Record<DeviceRow, string>;
export type DeviceRowField = (typeof DEVICE_ROW_FIELD)[DeviceRow];
export const DEVICE_ROW_FIELDS: readonly DeviceRowField[] = Object.values(DEVICE_ROW_FIELD);

export type DeviceRunner = "here" | "site";
export const DEVICE_RUNNERS: readonly DeviceRunner[] = ["here", "site"];

/** The row's order, or null while it is not set (Auto: the site's rule decides). */
export function deviceOrderFor(stored: unknown): DeviceRunner[] | null {
	if (stored === "browser-first") return ["here", "site"];
	if (stored === "box-first") return ["site", "here"];
	return null;
}

/** What to store for an order: null (Auto) or one of the two orders. */
export function threeWayForOrder(order: readonly DeviceRunner[] | null): ThreeWay {
	if (!order || order.length === 0) return "auto";
	return order[0] === "site" ? "box-first" : "browser-first";
}

/** The order with `runner` moved one place (the list's arrows). */
export function moveDeviceRunner(order: readonly DeviceRunner[], runner: DeviceRunner, by: -1 | 1): DeviceRunner[] {
	const i = order.indexOf(runner);
	const j = i + by;
	if (i < 0 || j < 0 || j >= order.length) return [...order];
	const next = [...order];
	[next[i], next[j]] = [next[j] as DeviceRunner, next[i] as DeviceRunner];
	return next;
}

/** Voice: the tools a voiceover or narration runs as in a tab or on a cloud editor. */
export const VOICE_TOOLS: ReadonlySet<string> = new Set(["editor_add_voiceover"]);

/**
 * The relay's side of the voice row: set to the cloud first, a voiceover runs on a cloud editor
 * (`preferContainer`), even when a tab of the person's is open. A call that says where it runs
 * itself (`preferContainer`, a per-job pick) keeps that; any other row value changes nothing (a tab
 * first, then the cloud, as before).
 */
export function withVoiceRow(tool: string, args: Record<string, unknown>, stored: unknown): Record<string, unknown> {
	if (!VOICE_TOOLS.has(tool) || stored !== "box-first") return args;
	if (args.preferContainer !== undefined || args.__runOn !== undefined || args.__tabOnly === true) return args;
	return { ...args, preferContainer: true };
}
