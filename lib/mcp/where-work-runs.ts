/**
 * Where transcription and translation run, from the one browser AI preference
 * (Settings → AI Models, `browserAi.transcribeInBrowser` / `translateInBrowser`).
 *
 * Pure. The relay and the `translate` tool read the stored preference and ask
 * these for the order; the language and vision-index rules have their own
 * modules (lib/mcp/language-route.ts, lib/mcp/index-route.ts) because they
 * also weigh what the fleet is doing.
 */

import type { ThreeWay } from "@/lib/browser-ai/browser-ai-preference";

export type { ThreeWay };

export function parseThreeWay(raw: unknown): ThreeWay {
	return raw === "box-first" || raw === "browser-first" ? raw : "auto";
}

export interface TranscribeRouteInput {
	preference: ThreeWay;
	/** The job is already stamped worker-only (a retry after the tab failed). */
	workerOnly?: boolean;
}

/**
 * "worker": stamp `__workerOnly`, so a transcribe box takes it and
 * the tab never claims it. "tab": leave it unpinned, so the user's desktop has
 * the pending-route grace to claim it and a box takes it afterwards.
 *
 * Auto is the tab's grace.
 */
export function transcribeRoute(input: TranscribeRouteInput): "worker" | "tab" {
	if (input.workerOnly) return "worker";
	if (input.preference === "box-first") return "worker";
	if (input.preference === "browser-first") return "tab";
	return "tab";
}

export interface TranslateOrderInput {
	preference: ThreeWay;
	/** A connected desktop can hold the pair's model. */
	tabOk: boolean;
	textLength: number;
	/** Auto sends a script longer than this to the box first. */
	maxTabChars: number;
}

/** The attempts in order; each is the other's fallback. Without a capable tab there is only the box. */
export function translateOrder(input: TranslateOrderInput): ("tab" | "box")[] {
	if (!input.tabOk) return ["box"];
	if (input.preference === "box-first") return ["box", "tab"];
	if (input.preference === "browser-first") return ["tab", "box"];
	return input.textLength <= input.maxTabChars ? ["tab", "box"] : ["box", "tab"];
}
