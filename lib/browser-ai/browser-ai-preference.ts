/**
 * One browser AI preference for the whole app.
 *
 * The LLM used to be chosen in four places that did not know about each other:
 * the per-task picker (`taskModelPreferences`), the Director's localStorage
 * key (`ec.directorModel`), the clip-ideas panel's own saved model, and
 * hard-coded defaults in a few callers. Each load evicted the others' model.
 *
 * This module is the pure part: the shape, device defaults, the migration from
 * the legacy keys, and how a task resolves to one model. Storage lives in the
 * settings store (`browserAi`) and `device_ai_preferences.browser_ai`.
 */

import {
	DEFAULT_BACKEND,
	DEFAULT_MODEL_ID,
	directorMcpBrowserModelOk,
	getModelById,
} from "../llm/backends/model-catalog";
import {
	buildDefaultTaskPreferences,
	getTaskCategory,
	OWN_MODEL_SCOPE,
	TASK_CATEGORIES,
	type TaskCategory,
	type TaskModelPreferences,
} from "../llm/backends/task-model-registry";
import { isOwnModelId, type OwnModel, type OwnModelJob, ownModelMay } from "../llm/backends/own-models";
import { getRegisteredLLMModel, isBuiltinLLMBackendId, isPluginLLMBackendId } from "../llm/backends/registry";
import type { LLMBackendRef } from "../llm/backends/types";
import { type NudenetLevel, normalizeNudenetLevel } from "../vision/nudenet-policy";
import { GB, type DevicePolicy } from "./types";
import { ROW_MODEL_FIELDS, RUN_ORDER_FIELDS, WHEN_DOWN_FIELDS } from "../compute/work-routes";
import { parseAccountRoutes } from "./account-route-fields";

/** A task category, or the AI Director chat. */
export type LlmScope = TaskCategory | "director";

export interface LlmChoice {
	/** A catalog model, or one the person added themselves (lib/llm/backends/own-models.ts, an `own-…` id). */
	modelId: string;
	/**
	 * A built-in backend, or the `owner/name` of a registered one
	 * (lib/llm/backends/registry.ts). A registered backend gets here one way
	 * only: the person picked one of its models. No default and no fallback in
	 * this file names one.
	 */
	backendId: LLMBackendRef;
	/** A GGUF URL the user pasted; `modelId` is then that URL. */
	customGgufUrl?: string | null;
}

export type ThreeWay = "auto" | "box-first" | "browser-first";

/** The still intervals the Settings panel offers for a vision index run in the tab. */
export const INDEX_STILL_SEC_CHOICES: readonly number[] = [0.25, 0.5, 1, 2];
/** How often the tab samples a video it indexes. The box takes faces and objects every 1 to 4 s (lib/source/vision/density.ts) and text every 1 to 2 s. */
export const DEFAULT_INDEX_STILL_SEC = 0.5;

/** A still interval the tab may use: 0.1–10 s, else the default. */
export function normalizeIndexStillSec(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0.1 && value <= 10 ? value : DEFAULT_INDEX_STILL_SEC;
}

export interface BrowserAiPreference {
	version: 1;
	/** The model every task uses unless an override says otherwise. */
	primary: LlmChoice;
	overrides: Partial<Record<LlmScope, LlmChoice>>;
	/** Built In AI (the GPU box queue) or the browser model for the Director. */
	directorMode: "builtin" | "browser";
	preload: "idle" | "off";
	policy: "auto" | DevicePolicy;
	ramBudgetGb: number | null;
	vramBudgetGb: number | null;
	/** Where each kind of work runs: this device first, a cloud box first, or the rule in docs/mcp/where-jobs-run.md. */
	languageInBrowser: ThreeWay;
	indexInBrowser: ThreeWay;
	/** media_understand, the scene timeline included: a small vision model here, or Qwen3-VL on a box. */
	understandInBrowser: ThreeWay;
	transcribeInBrowser: ThreeWay;
	translateInBrowser: ThreeWay;
	/** Voiceovers and narration: this device first, a cloud editor first, or Auto (lib/compute/device-rows.ts). */
	voiceInBrowser: ThreeWay;
	/** Seconds between the stills a tab index samples (faces, objects, appearance and text). */
	indexStillSec: number;
	/**
	 * The nudity check (Marqo NSFW classifier) on AI pictures. Local images may turn it off;
	 * cloud images can be checked at the cloud default or stricter, never looser.
	 */
	nudenetLocal: NudenetLevel;
	nudenetCloud: Exclude<NudenetLevel, "off">;
	aiWindow: "ask" | "always" | "never";
	/**
	 * AI videos for slides made in this browser (a camera move over the still, no
	 * model, on any device). Off composes the slide with a plate instead; a
	 * signed-in account with a box up uses the box either way. `localImages` is
	 * kept for stored preferences and read by nothing that draws: pictures are a
	 * cloud box's since SD-Turbo was removed (2026-11-21).
	 */
	localImages: "on" | "off";
	localVideos: "on" | "off";
	/**
	 * In the desktop app or the AWS editor, when the machine cannot run captions or the
	 * language model: stop and say why, or let this browser run it (lib/desktop/machine-fallback.ts).
	 */
	machineFallback: "stop" | "browser";
	/**
	 * Generation rows of "Where work runs" (lib/compute/work-routes.ts): each row's runner order as a
	 * comma list ("gpu,site"), and the model the row uses. Absent: today's order and the tool's default.
	 */
	imageGenRun?: string;
	imageEditRun?: string;
	videoRun?: string;
	talkingRun?: string;
	interviewRun?: string;
	meshRun?: string;
	room3dRun?: string;
	imageEditModel?: string;
	videoModel?: string;
	/** Each row's choice when the person's own runners in it are down (D4): "wait" or "site". Absent: ask once. */
	imageGenWhenDown?: string;
	imageEditWhenDown?: string;
	videoWhenDown?: string;
	talkingWhenDown?: string;
	interviewWhenDown?: string;
	meshWhenDown?: string;
	room3dWhenDown?: string;
	/**
	 * Exports and captions (lib/node-link/router.ts): each kind's order of this device, the person's
	 * Spaces and the cloud, and the places turned off, as one JSON string. Kept for an account so
	 * every device has it; this browser's working copy is lib/node-link/browser-spaces.ts.
	 */
	peerOrder?: string;
	/** Where each of the person's desktop apps is reachable now: `{ nodeId: { u, t } }` as JSON (lib/node-link/router.ts). */
	peerAddresses?: string;
}

/** The browser Director model: Qwen 3.5 4B as GGUF, the smallest that drives MCP well. */
export const BROWSER_DIRECTOR_MODEL_ID = "qwen3.5-4b";
/** A machine with at least this much budget defaults to the 4B model for everything. */
export const LARGE_PRIMARY_MIN_BUDGET = 6 * GB;

export interface PreferenceDevice {
	isMobile: boolean;
	/** The RAM budget the manager derived, or null before the probe ran. */
	ramBudgetBytes: number | null;
}

function catalogChoice(modelId: string): LlmChoice | null {
	if (modelId.startsWith("https://")) {
		return { modelId, backendId: "wllama", customGgufUrl: modelId };
	}
	const entry = getModelById(modelId);
	if (!entry) return null;
	return { modelId: entry.id, backendId: entry.backend };
}

/** A registered backend's model id, as lib/llm/backends/plugin-backend.ts allows it. */
const REGISTERED_MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,39}$/;

/** A choice that names a registered (not built-in) backend, whether or not it is registered now. */
export function isRegisteredBackendChoice(choice: { backendId?: unknown } | null | undefined): boolean {
	return !!choice && !isBuiltinLLMBackendId(choice.backendId) && isPluginLLMBackendId(choice.backendId);
}

/** Whether a registered backend's choice can load now: its backend is registered and offers that model. */
export function registeredChoiceUsable(choice: LlmChoice): boolean {
	return isRegisteredBackendChoice(choice) && !!getRegisteredLLMModel(choice.backendId, choice.modelId);
}

function sameChoice(a: LlmChoice | undefined, b: LlmChoice | undefined): boolean {
	return !!a && !!b && a.modelId === b.modelId && a.backendId === b.backendId;
}

export function defaultPrimary(device: PreferenceDevice): LlmChoice {
	const big =
		!device.isMobile &&
		device.ramBudgetBytes !== null &&
		device.ramBudgetBytes >= LARGE_PRIMARY_MIN_BUDGET &&
		getModelById(BROWSER_DIRECTOR_MODEL_ID);
	return big
		? { modelId: BROWSER_DIRECTOR_MODEL_ID, backendId: "wllama" }
		: { modelId: DEFAULT_MODEL_ID, backendId: DEFAULT_BACKEND };
}

/**
 * Whether a model may serve a scope: it is in the catalog or among the
 * person's own, it passes the category's filter (SVG needs an SVG-capable
 * model) and, for the Director, it can call MCP tools.
 */
export function choiceValidFor(scope: LlmScope, choice: LlmChoice | null | undefined): boolean {
	if (!choice) return false;
	// A registered backend's model: only while its backend is registered (a
	// plugin that is switched off leaves the saved choice in place and the scope
	// falls back to its default). Not for the tasks that need a model this code
	// knows something about: SVG drawing and the Director's tool calls.
	if (isRegisteredBackendChoice(choice)) {
		if (scope === "director" || getTaskCategory(scope).modelFilter) return false;
		return registeredChoiceUsable(choice);
	}
	if (choice.customGgufUrl || choice.modelId.startsWith("https://")) {
		return scope !== "svgGraphics" && scope !== "director";
	}
	const entry = getModelById(choice.modelId);
	if (!entry) return false;
	if (scope === "director") return entry.backend !== "remote" && directorMcpBrowserModelOk(entry.id);
	const cat = getTaskCategory(scope);
	return !cat.modelFilter || cat.modelFilter(entry);
}

/** An own model this realm has no record of: our server, which never has one, or a browser whose list was cleared. */
function isUnknownOwnChoice(choice: LlmChoice | null | undefined): boolean {
	return !!choice && isOwnModelId(choice.modelId) && !getModelById(choice.modelId);
}

/**
 * Whether a choice is worth keeping in a stored preference for a scope. The
 * same as `choiceValidFor`, except for two kinds this realm may know nothing
 * about yet. A registered backend's model is kept while its backend is not
 * registered: the plugin may be off for now, or not started yet when the
 * preference is read. A model the person added is kept where its record is not.
 */
function choiceKeptFor(scope: LlmScope, choice: LlmChoice | null | undefined): boolean {
	if (choice && isRegisteredBackendChoice(choice)) return scope !== "director" && !getTaskCategory(scope).modelFilter;
	if (isUnknownOwnChoice(choice)) return true;
	return choiceValidFor(scope, choice);
}

/** The scope's fallback when the chosen model cannot serve it. */
export function scopeDefault(scope: LlmScope): LlmChoice {
	if (scope === "director") return { modelId: BROWSER_DIRECTOR_MODEL_ID, backendId: "wllama" };
	const cat = getTaskCategory(scope);
	return { modelId: cat.defaultModelId, backendId: cat.defaultBackend };
}

export function defaultBrowserAiPreference(device: PreferenceDevice): BrowserAiPreference {
	const primary = defaultPrimary(device);
	const overrides: BrowserAiPreference["overrides"] = {};
	if (!choiceValidFor("svgGraphics", primary)) overrides.svgGraphics = scopeDefault("svgGraphics");
	return {
		version: 1,
		primary,
		overrides,
		directorMode: "builtin",
		preload: device.isMobile ? "off" : "idle",
		policy: "auto",
		ramBudgetGb: null,
		vramBudgetGb: null,
		languageInBrowser: "auto",
		indexInBrowser: "auto",
		understandInBrowser: "auto",
		transcribeInBrowser: "auto",
		translateInBrowser: "auto",
		voiceInBrowser: "auto",
		indexStillSec: DEFAULT_INDEX_STILL_SEC,
		nudenetLocal: "default",
		nudenetCloud: "default",
		aiWindow: "ask",
		localImages: "on",
		localVideos: "on",
		machineFallback: "stop",
	};
}

const SCOPES: readonly LlmScope[] = [...TASK_CATEGORIES.map((c) => c.id), "director"];

function readChoice(raw: unknown): LlmChoice | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	if (typeof r.modelId !== "string" || !r.modelId) return null;
	// A registered backend's model is kept as stored, by shape alone: its plugin
	// may not have started yet when the preference is read, or may be off on
	// this device. Whether it can load is asked when a task resolves its model.
	if (isRegisteredBackendChoice(r)) {
		return REGISTERED_MODEL_ID.test(r.modelId) ? { modelId: r.modelId, backendId: r.backendId as LLMBackendRef } : null;
	}
	// So is a model the person added themselves: its record is in one browser only.
	if (isOwnModelId(r.modelId)) return { modelId: r.modelId, backendId: "wllama" };
	const choice = catalogChoice(r.modelId);
	if (!choice) return null;
	if (r.backendId === "wllama" || r.backendId === "webllm" || r.backendId === "remote") {
		// The catalog's backend wins over a stale stored one, except for a URL.
		if (choice.customGgufUrl) choice.backendId = "wllama";
	}
	return choice;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
	return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

function gbOrNull(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 512 ? value : null;
}

/** A stored preference, validated against today's catalog; null when unusable. */
export function normalizeBrowserAiPreference(
	raw: unknown,
	device: PreferenceDevice,
): BrowserAiPreference | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	const base = defaultBrowserAiPreference(device);
	const primary = readChoice(r.primary) ?? base.primary;
	const overrides: BrowserAiPreference["overrides"] = {};
	const rawOverrides = r.overrides && typeof r.overrides === "object" ? (r.overrides as Record<string, unknown>) : {};
	for (const scope of SCOPES) {
		const choice = readChoice(rawOverrides[scope]);
		if (choice && choiceKeptFor(scope, choice) && !sameChoice(choice, primary)) overrides[scope] = choice;
	}
	if (!choiceValidFor("svgGraphics", primary) && !overrides.svgGraphics) {
		overrides.svgGraphics = scopeDefault("svgGraphics");
	}
	const directorMode = oneOf(r.directorMode, ["builtin", "browser"] as const, "builtin");
	return {
		version: 1,
		primary,
		overrides,
		directorMode:
			directorMode === "browser" && !choiceValidFor("director", overrides.director ?? primary)
				? "builtin"
				: directorMode,
		preload: oneOf(r.preload, ["idle", "off"] as const, base.preload),
		policy: oneOf(r.policy, ["auto", "pin", "balanced", "free"] as const, "auto"),
		ramBudgetGb: gbOrNull(r.ramBudgetGb),
		vramBudgetGb: gbOrNull(r.vramBudgetGb),
		languageInBrowser: oneOf(r.languageInBrowser, ["auto", "box-first", "browser-first"] as const, "auto"),
		indexInBrowser: oneOf(r.indexInBrowser, ["auto", "box-first", "browser-first"] as const, "auto"),
		understandInBrowser: oneOf(r.understandInBrowser, ["auto", "box-first", "browser-first"] as const, "auto"),
		transcribeInBrowser: oneOf(r.transcribeInBrowser, ["auto", "box-first", "browser-first"] as const, "auto"),
		translateInBrowser: oneOf(r.translateInBrowser, ["auto", "box-first", "browser-first"] as const, "auto"),
		voiceInBrowser: oneOf(r.voiceInBrowser, ["auto", "box-first", "browser-first"] as const, "auto"),
		indexStillSec: normalizeIndexStillSec(r.indexStillSec),
		nudenetLocal: normalizeNudenetLevel(r.nudenetLocal, { allowOff: true }),
		nudenetCloud: normalizeNudenetLevel(r.nudenetCloud, { allowOff: false }) as Exclude<NudenetLevel, "off">,
		aiWindow: oneOf(r.aiWindow, ["ask", "always", "never"] as const, "ask"),
		localImages: oneOf(r.localImages, ["on", "off"] as const, "on"),
		localVideos: oneOf(r.localVideos, ["on", "off"] as const, "on"),
		machineFallback: oneOf(r.machineFallback, ["stop", "browser"] as const, "stop"),
		...generationRows(r),
	};
}

/** The generation rows a stored preference holds, valid ones only (account-route-fields.ts checks them). */
function generationRows(r: Record<string, unknown>): Partial<BrowserAiPreference> {
	const rows = parseAccountRoutes(r);
	const out: Partial<BrowserAiPreference> = {};
	for (const field of [...RUN_ORDER_FIELDS, ...ROW_MODEL_FIELDS, ...WHEN_DOWN_FIELDS]) {
		const value = rows[field];
		if (value) out[field] = value;
	}
	if (rows.peerOrder) out.peerOrder = rows.peerOrder;
	if (rows.peerAddresses) out.peerAddresses = rows.peerAddresses;
	return out;
}

export interface LegacyPreferenceInput {
	/** The per-task picker's saved choices. */
	taskModelPreferences?: Partial<TaskModelPreferences> | null;
	/** `ec.directorModel`: "builtin" or a browser model id. */
	directorModel?: string | null;
	/** The clip-ideas panel's own saved model (`/api/user/ai-preferences`). */
	legacyPrimaryModelId?: string | null;
	device: PreferenceDevice;
}

/**
 * First run with the new preference: fold the three old keys into one. The
 * content-writing choice becomes the primary (it was the most-used), the other
 * categories become overrides only where they differ, and a browser Director
 * model becomes `directorMode: "browser"` with its own override.
 */
export function migrateLegacyPreference(input: LegacyPreferenceInput): BrowserAiPreference {
	const pref = defaultBrowserAiPreference(input.device);
	const legacy = input.taskModelPreferences ?? {};
	const defaults = buildDefaultTaskPreferences();
	const isDefault = (cat: TaskCategory, c: LlmChoice | null) => !!c && sameChoice(c, defaults[cat]);

	const writing = readChoice(legacy.contentWriting);
	const clipIdeas = input.legacyPrimaryModelId ? catalogChoice(input.legacyPrimaryModelId) : null;
	// A user who changed the writing model meant it; an untouched default is not
	// a choice, so the device default stands.
	const primary =
		writing && !isDefault("contentWriting", writing)
			? writing
			: clipIdeas && !sameChoice(clipIdeas, defaults.clipping)
				? clipIdeas
				: pref.primary;
	pref.primary = primary;
	pref.overrides = {};

	for (const cat of TASK_CATEGORIES) {
		const choice = readChoice(legacy[cat.id]);
		if (!choice || isDefault(cat.id, choice) || sameChoice(choice, primary)) continue;
		if (choiceValidFor(cat.id, choice)) pref.overrides[cat.id] = choice;
	}
	if (!choiceValidFor("svgGraphics", primary) && !pref.overrides.svgGraphics) {
		pref.overrides.svgGraphics = scopeDefault("svgGraphics");
	}

	const director = input.directorModel && input.directorModel !== "builtin" ? catalogChoice(input.directorModel) : null;
	if (director && choiceValidFor("director", director)) {
		pref.directorMode = "browser";
		if (!sameChoice(director, primary)) pref.overrides.director = director;
	}
	return pref;
}

export interface ResolveInput {
	pref: BrowserAiPreference | null;
	/** Legacy per-task choices, consulted when there is no new preference yet. */
	taskModelPreferences?: Partial<TaskModelPreferences> | null;
	/** A caller that names a model (the Director menu, "Load this model"). */
	explicit?: Partial<LlmChoice> | null;
}

/** The one model a scope loads: explicit > override > primary > legacy > scope default. */
export function resolveLlmChoice(scope: LlmScope, input: ResolveInput): LlmChoice {
	if (input.explicit?.modelId) {
		// A caller that names a registered backend's model (the picker's Load, a re-warm).
		const named: LlmChoice | null = input.explicit.backendId
			? { modelId: input.explicit.modelId, backendId: input.explicit.backendId }
			: null;
		if (named && isRegisteredBackendChoice(named)) {
			if (registeredChoiceUsable(named)) return named;
			// Its backend is gone: the scope's own choice below, not a catalog model that shares the id.
			return resolveLlmChoice(scope, { ...input, explicit: null });
		}
		const c = catalogChoice(input.explicit.modelId);
		if (c) {
			if (input.explicit.customGgufUrl) c.customGgufUrl = input.explicit.customGgufUrl;
			return c;
		}
	}
	const pref = input.pref;
	if (pref) {
		const override = pref.overrides[scope];
		if (override && choiceValidFor(scope, override)) return override;
		if (choiceValidFor(scope, pref.primary)) return pref.primary;
	} else if (scope !== "director") {
		const legacy = readChoice(input.taskModelPreferences?.[scope]);
		if (legacy && choiceValidFor(scope, legacy)) return legacy;
	}
	return scopeDefault(scope);
}

/** The legacy per-task map that mirrors a preference, for the old pickers and the MCP tool. */
export function toTaskModelPreferences(pref: BrowserAiPreference): TaskModelPreferences {
	const out = buildDefaultTaskPreferences();
	for (const cat of TASK_CATEGORIES) {
		const c = resolveLlmChoice(cat.id, { pref });
		// The legacy map holds built-in backends only. A registered backend's
		// model lives in `pref`; the map shows the category's default beside it.
		out[cat.id] = isBuiltinLLMBackendId(c.backendId)
			? { modelId: c.modelId, backendId: c.backendId }
			: { modelId: cat.defaultModelId, backendId: cat.defaultBackend };
	}
	return out;
}

/** The preference after the user picks a model for one scope ("primary" changes everything). */
export function withChoice(
	pref: BrowserAiPreference,
	scope: LlmScope | "primary",
	choice: LlmChoice,
): BrowserAiPreference {
	if (scope === "primary") {
		const overrides: BrowserAiPreference["overrides"] = {};
		for (const s of SCOPES) {
			const o = pref.overrides[s];
			if (o && !sameChoice(o, choice) && choiceKeptFor(s, o)) overrides[s] = o;
		}
		if (!choiceValidFor("svgGraphics", choice) && !overrides.svgGraphics) {
			overrides.svgGraphics = scopeDefault("svgGraphics");
		}
		return { ...pref, primary: choice, overrides };
	}
	const overrides = { ...pref.overrides };
	if (sameChoice(choice, pref.primary) && choiceValidFor(scope, pref.primary)) delete overrides[scope];
	else overrides[scope] = choice;
	return { ...pref, overrides };
}

/**
 * The preference with a model taken out of one scope, or out of everything
 * (a model the person removed). The scope goes back to the primary model, or
 * to its own default when the primary is the very model it is to stop using.
 */
export function withoutModel(
	pref: BrowserAiPreference,
	modelId: string,
	from: { scope: LlmScope } | { device: PreferenceDevice },
): BrowserAiPreference {
	const overrides = { ...pref.overrides };
	if ("scope" in from) {
		if (overrides[from.scope]?.modelId === modelId) delete overrides[from.scope];
		if (pref.primary.modelId === modelId && !overrides[from.scope]) overrides[from.scope] = scopeDefault(from.scope);
		return { ...pref, overrides };
	}
	for (const scope of SCOPES) if (overrides[scope]?.modelId === modelId) delete overrides[scope];
	const without = { ...pref, overrides };
	return pref.primary.modelId === modelId ? withChoice(without, "primary", defaultPrimary(from.device)) : without;
}

/** Which jobs an own model does now: it is the choice there and may do them. `director` is the Director's choice. */
export function ownModelUses(model: OwnModel, pref: BrowserAiPreference | null, director: string): Record<OwnModelJob, boolean> {
	const uses = (job: Exclude<OwnModelJob, "director">) =>
		!!pref && ownModelMay(model, job) && resolveLlmChoice(OWN_MODEL_SCOPE[job], { pref }).modelId === model.id;
	return { director: director === model.id, clips: uses("clips"), posts: uses("posts"), drawing: uses("drawing") };
}
