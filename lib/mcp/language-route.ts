/**
 * May a language job (social copy, clip ideas) run in the user's own tab?
 *
 * The tab has handlers for `generate_social_meta` and `clip_generate_ideas`
 * and, since the browser AI manager, one preferred model
 * it reports as ready on every presence heartbeat. Until now the relay forced
 * these onto the language box by name. The rule, decided with the user:
 *
 * - `box-first`: the box, as before.
 * - `browser-first`: the tab whenever it has a suitable model ready.
 * - `auto`: the tab only when no language box is live, so a free tab is
 *   never passed over for a billed box but a live box still gives the better
 *   model.
 *
 * "Suitable" means a desktop, not at critical pressure, holding an LLM that
 * passes `socialBrowserModelOk` (the 3B floor; for a model the person added
 * themselves, what their tab says of it), with
 * budget for the job (`deviceCanHandle`). Pure; the relay supplies the rows.
 */

import { socialBrowserModelOk } from "@/lib/llm/backends/model-catalog";
import { isOwnModelId } from "@/lib/llm/backends/own-models";
import { type DeviceCapabilities, deviceCanHandle } from "./device-capability-routing";

export type LanguagePreference = "auto" | "box-first" | "browser-first";

export const LANGUAGE_TAB_TOOLS: readonly string[] = ["generate_social_meta", "clip_generate_ideas"];

export function parseLanguagePreference(raw: unknown): LanguagePreference {
	return raw === "box-first" || raw === "browser-first" ? raw : "auto";
}

/** The model id behind a ready `llm:backend:model[@url]` entry, or null. */
export function readyLlmModelId(caps: DeviceCapabilities | null | undefined): string | null {
	const entry = caps?.ready?.find((r) => r.startsWith("llm:"));
	if (!entry) return null;
	const variant = entry.slice("llm:".length);
	const at = variant.indexOf("@");
	const noUrl = at >= 0 ? variant.slice(0, at) : variant;
	const colon = noUrl.indexOf(":");
	const model = colon >= 0 ? noUrl.slice(colon + 1) : noUrl;
	return model || null;
}

/** A desktop tab holding a model good enough for the copy, with room to run it. */
export function tabCanWriteLanguage(tool: string, caps: DeviceCapabilities | null | undefined, ownKey = false): boolean {
	if (!caps || caps.headless === true || caps.isMobile === true) return false;
	// The person's own AI key answers the prompts: the tab loads no model, so none has to be ready
	// and no memory is asked of it. Only a tab that is out of memory is left alone.
	if (ownKey) return caps.pressure !== "critical";
	const model = readyLlmModelId(caps);
	if (!model || !(isOwnModelId(model) ? caps.llmWrites === true : socialBrowserModelOk(model))) return false;
	return deviceCanHandle("model", caps, tool);
}

export interface LanguageRouteInput {
	tool: string;
	devices: (DeviceCapabilities | null)[];
	preference: LanguagePreference;
	/** A Qwen 9B browser editor is up right now. */
	boxLive: boolean;
	/** The account's own AI key answers this tool (lib/llm/own-keys/job-gate.ts): an open desktop tab runs it with no model of its own. */
	ownKey?: boolean;
}

export type LanguageRoute = { browser: true; reason: string } | { browser: false; reason: string };

export function routeLanguageToBrowser(input: LanguageRouteInput): LanguageRoute {
	if (!LANGUAGE_TAB_TOOLS.includes(input.tool)) return { browser: false, reason: "not a tab language tool" };
	if (input.preference === "box-first") return { browser: false, reason: "preference: box first" };
	const keyed = input.ownKey === true ? input.devices.find((d) => tabCanWriteLanguage(input.tool, d, true)) : undefined;
	// With the person's key and a tab of theirs open, no machine is waited on, ours or their own.
	if (keyed) return { browser: true, reason: "the person's own AI key answers it in their open tab" };
	const capable = input.devices.find((d) => tabCanWriteLanguage(input.tool, d));
	if (!capable) return { browser: false, reason: "no connected desktop has a suitable model ready" };
	const model = readyLlmModelId(capable) ?? "a model";
	if (input.preference === "browser-first") return { browser: true, reason: `preference: browser first; ${model} is ready in the tab` };
	if (input.boxLive) return { browser: false, reason: "a language box is live" };
	return { browser: true, reason: `no language box is live; ${model} is ready in the tab` };
}
