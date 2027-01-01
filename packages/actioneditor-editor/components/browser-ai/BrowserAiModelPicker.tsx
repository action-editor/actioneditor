"use client";

import { requestSignup } from "@/lib/plan/upgrade-offers";
import { getEditorHost } from "@/packages/editor-host";
import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { AlertTriangle, Bot, Brain, Check, ChevronDown, Loader2, PenLine, Search, Shapes, Zap } from "lucide-react";
import { useTranslations } from "use-intl";
import {
	BUILTIN_AI_ID,
	BUILTIN_AI_LABEL,
	browserDirectorModels,
	getDirectorModelChoice,
	ownKeyDirectorLabel,
	setDirectorModelChoice,
	subscribeDirectorChoice,
} from "@/lib/ai-director/model-choice";
import { pageAgentState, showPageAgentPanel, subscribePageAgent } from "@/lib/agent-bridge/page-tools";
import { primeOwnKeysHere } from "@/lib/llm/own-keys/here";
import { OWN_KEY_DIRECTOR_ID } from "@/lib/llm/own-keys/uses";
import {
	isRegisteredBackendChoice,
	type LlmChoice,
	type LlmScope,
	registeredChoiceUsable,
	resolveLlmChoice,
	withChoice,
} from "@/lib/browser-ai/browser-ai-preference";
import { DOWNLOAD_WAIT_MESSAGE, forgetDownloadDeclines, isDownloadConsentError } from "@/lib/browser-ai/download-consent";
import { llmVariant, parseLlmVariant } from "@/lib/browser-ai/families/llm";
import { getModelById, isModelHeavyForDevice, type ModelEntry, pickableModels, runsHere } from "@/lib/llm/backends/model-catalog";
import { isOwnFileUrl } from "@/lib/llm/backends/own-models";
import { getCompatibleModels, getTaskCategory } from "@/lib/llm/backends/task-model-registry";
import { isBuiltinLLMBackendId, listPickableLLMBackends, onLLMBackendsChanged } from "@/lib/llm/backends/registry";
import type { LLMBackendId, LLMBackendRef } from "@/lib/llm/backends/types";
import { BrowserLLMEngine, type LLMStatus } from "@/lib/llm/engine";
import { openKeysFor } from "../../editor/settings/open-keys";
import { toast } from "../../stores/notification-store";
import { useSettingsStore } from "../../stores/settings-store";
import { useBrowserAiText } from "./browser-ai-text";
import { CONNECT_AI, type ExternalModel, externalModelsServer, externalModelsSnapshot, giveDirectorTo, parseExternal } from "./external-models";
import { useBrowserAi } from "./useBrowserAi";
import { useOwnModels } from "./useOwnModels";

/**
 * The one model picker for in-browser AI.
 *
 * Five surfaces used to carry their own copy of a backend toggle and a model
 * select, each writing a different key, so the Director and the task surfaces
 * evicted each other and Settings showed a model nothing loaded. This picker
 * reads and writes the one `browserAi` preference (per-task overrides on top
 * of a primary model, the Director's choice mirrored to its localStorage key),
 * takes its "Loaded" badge from the ledger, and switches models through the
 * shared session so a run in flight is never cut off.
 *
 * `scope`: "primary" (every task unless overridden), a task category, or
 * "director". `variant`: "full" is the Settings card, "compact" the inline
 * control (ready → one line and "Change model"; otherwise backend, select and
 * an optional Load button), "menu" the Director's single select with Built In
 * AI as the first option, then the account's own key when it has given one to
 * the Director (nothing to load or download: our server asks the provider).
 *
 * A registered backend's models (lib/llm/backends/registry.ts: a plugin's) are
 * listed in a group of their own under the backend's label, for the primary
 * model and the tasks that take any model. They are only ever offered here:
 * one is used when the person picks it and never otherwise. When its backend
 * goes (the plugin is switched off) the saved choice stays stored and the
 * picker shows the model the task falls back to.
 *
 * The models a person added themselves (OwnModels.tsx) are listed in a group of
 * their own too, for the jobs their quality test or the person gave them.
 */

export type PickerScope = LlmScope | "primary";
export type PickerVariant = "full" | "compact" | "menu";
/** `editor`: pipeline tokens. `surface`: the light review/clip cards. `neutral`: dark editor chrome. */
export type PickerTone = "editor" | "surface" | "neutral";

export interface BrowserAiModelPickerProps {
	scope: PickerScope;
	variant?: PickerVariant;
	tone?: PickerTone;
	disabled?: boolean;
	className?: string;
	/** Compact: show a Load button. Default on. */
	showLoad?: boolean;
	/** Replace the default load (acquire through the shared session and release). */
	onLoad?: () => void | Promise<void>;
	/** Replace the default "Change model" (switch through the shared session). */
	onChangeModel?: () => void;
	/** Load progress from a caller that runs its own load. */
	progress?: { pct: number; msg: string } | null;
	/** Text under the Load button. */
	footnote?: React.ReactNode;
	/** Extra controls under the select while nothing is loaded (a custom GGUF field). */
	children?: React.ReactNode;
	/** Menu: the person picked this in the select (not a change made somewhere else). */
	onPicked?: (modelId: string) => void;
}

/**
 * What the last Load click came to, when it did not load. `failed`: an error, not a "Not now".
 * `kind` picks the words (`aiModels.picker.loadNote`); `detail` is the error's own message.
 */
interface LoadNote {
	failed: boolean;
	kind: "declined" | "message" | "busy" | "failed";
	detail?: string;
}

function loadNoteFor(err: unknown, _entry: ModelEntry | undefined): LoadNote | null {
	const message = err instanceof Error ? err.message : String(err);
	if (message === "Stopped") return null;
	if (isDownloadConsentError(err)) {
		return err.declined ? { failed: false, kind: "declined" } : { failed: false, kind: "message", detail: message };
	}
	if (err instanceof Error && err.name === "FamilyBusyError") {
		return { failed: true, kind: "busy" };
	}
	return { failed: true, kind: "failed", detail: message.length > 160 ? `${message.slice(0, 157)}…` : message };
}

/**
 * Whether a GGUF choice's weights are in this browser already. Null while it
 * is checked, for other backends, or when the browser cannot tell. `again`
 * re-checks (after a load or a "Not now").
 */
function useDownloaded(choice: LlmChoice | null, again: unknown): boolean | null {
	const key = choice && choice.backendId === "wllama" ? `${choice.modelId}@${choice.customGgufUrl ?? ""}` : null;
	const [state, setState] = useState<{ key: string; here: boolean | null } | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for the choice; `again` only re-runs the check.
	useEffect(() => {
		if (!key || !choice) return;
		let live = true;
		void import("@/lib/browser-ai/cache-tools")
			.then(({ isLlmCached }) => isLlmCached(choice))
			.then(
				(here) => {
					if (live) setState({ key, here });
				},
				() => {
					if (live) setState({ key, here: null });
				},
			);
		return () => {
			live = false;
		};
	}, [key, again]);
	return key && state?.key === key ? state.here : null;
}

/** A registered backend and the models it offers, as the picker lists them. */
export interface RegisteredModelGroup {
	id: LLMBackendRef;
	label: string;
	models: ReadonlyArray<{ id: string; label: string }>;
}

const NO_GROUPS: readonly RegisteredModelGroup[] = [];
let groupsKey = "";
let groupsNow: readonly RegisteredModelGroup[] = NO_GROUPS;

/** The same array until the registry's pickable backends change, as useSyncExternalStore needs. */
function registeredGroupsSnapshot(): readonly RegisteredModelGroup[] {
	const list = listPickableLLMBackends();
	const key = JSON.stringify(list.map((b) => [b.id, b.label, b.models.map((m) => [m.id, m.label])]));
	if (key !== groupsKey) {
		groupsKey = key;
		groupsNow = list.length
			? list.map((b) => ({ id: b.id, label: b.label, models: b.models.map((m) => ({ id: m.id, label: m.label })) }))
			: NO_GROUPS;
	}
	return groupsNow;
}

function registeredGroupsServer(): readonly RegisteredModelGroup[] {
	return NO_GROUPS;
}

const ICONS: Record<string, React.FC<{ size?: number; className?: string }>> = {
	Search,
	PenLine,
	Shapes,
};

/** wllama and WebLLM are product names; the GPU box is `aiModels.picker.backends.remote`. */
const BACKEND_LABEL: Record<LLMBackendId, string> = {
	wllama: "⚡ wllama",
	webllm: "WebLLM",
	remote: "GPU box",
};

/** Model ids (lib/llm/backends/model-catalog.ts) → their key under `aiModels.picker.models`; ids hold dots. */
const MODEL_KEYS: Readonly<Record<string, string>> = {
	"qwen3-vl-2b": "qwen3Vl2b",
	"qwen3-0.6b": "qwen3_0_6b",
	"qwen2.5-coder-1.5b": "qwen25Coder15b",
	"qwen3-1.7b": "qwen3_1_7b",
	"phi3.5-mini-instruct": "phi35Mini",
	"qwen3.5-4b": "qwen35_4b",
	"gemma-4-e4b": "gemma4E4b",
	"Qwen3.5-4B-q4f16_1-MLC": "qwen35_4bMlc",
	"Qwen3.5-9B-q4f16_1-MLC": "qwen35_9bMlc",
	"qwen38-27b": "qwen38_27b",
};

type PickerT = ReturnType<typeof useTranslations<"aiModels.picker">>;

function scopeMeta(
	t: PickerT,
	scope: PickerScope,
): { label: string; description: string; Icon: React.FC<{ size?: number; className?: string }> } {
	if (scope === "primary") {
		return { label: t("scopes.primary.label"), description: t("scopes.primary.description"), Icon: Brain };
	}
	if (scope === "director") {
		return { label: t("scopes.director.label"), description: t("scopes.director.description"), Icon: Bot };
	}
	// Task categories (lib/llm/backends/task-model-registry.ts) by id, falling back to the registry's English.
	const cat = getTaskCategory(scope);
	const key = `categories.${cat.id}`;
	return {
		label: t.has(`${key}.label` as never) ? t(`${key}.label` as never) : cat.label,
		description: t.has(`${key}.description` as never) ? t(`${key}.description` as never) : cat.description,
		Icon: ICONS[cat.icon] ?? Brain,
	};
}

const directorSnapshot = () => getDirectorModelChoice();
const directorServer = () => BUILTIN_AI_ID;
/** The own-key entry's label, or "" when the account has no key for the Director. */
const ownKeySnapshot = () => ownKeyDirectorLabel() ?? "";
const ownKeyServer = () => "";

/** The scope's models, current choice and setter, over the one preference. */
export function useBrowserAiModelChoice(scope: PickerScope): {
	models: ModelEntry[];
	choice: LlmChoice | null;
	/** Director only: Built In AI is selected. */
	builtin: boolean;
	/** Director only: the account's own key is selected. */
	ownKey: boolean;
	/** Director only: the own-key entry to offer ("Claude · model"), or null when there is none. */
	ownKeyLabel: string | null;
	ready: boolean;
	/** Registered backends' models this scope may pick, each backend a group. Empty where they are not offered. */
	registered: readonly RegisteredModelGroup[];
	setChoice: (modelId: string, backendId?: LLMBackendRef) => void;
} {
	const browserAi = useSettingsStore((s) => s.browserAi);
	const taskModelPreferences = useSettingsStore((s) => s.taskModelPreferences);
	const setBrowserAi = useSettingsStore((s) => s.setBrowserAi);
	const setTaskModelPreference = useSettingsStore((s) => s.setTaskModelPreference);
	const directorChoice = useSyncExternalStore(subscribeDirectorChoice, directorSnapshot, directorServer);
	// The same subscription fires when the account's keys load or change.
	const ownKeyText = useSyncExternalStore(subscribeDirectorChoice, ownKeySnapshot, ownKeyServer);
	useEffect(() => {
		if (scope === "director") primeOwnKeysHere();
	}, [scope]);
	const { probe } = useBrowserAi();
	const isMobile = probe?.isMobile ?? false;
	const webllm = probe ? !!probe.webgpu && !probe.webgpu.software : true;
	const wllama = probe ? webllm && !isMobile && probe.wasm.jspi && probe.wasm.memory64 : true;
	const ownModels = useOwnModels();

	const offered = useMemo(() => {
		// The lists below read the person's own models from where they are kept.
		void ownModels;
		let list: ModelEntry[];
		if (scope === "primary") list = pickableModels().filter((m) => m.backend !== "remote");
		else if (scope === "director") list = browserDirectorModels({ isMobile });
		else list = getCompatibleModels(scope);
		return list;
	}, [scope, isMobile, ownModels]);

	// Not for the Director (its menu stores a catalog model id) or a task with a
	// model filter (SVG), and not before the preference that can hold one exists.
	const allRegistered = useSyncExternalStore(onLLMBackendsChanged, registeredGroupsSnapshot, registeredGroupsServer);
	const takesRegistered = scope !== "director" && browserAi !== null && (scope === "primary" || !getTaskCategory(scope).modelFilter);
	const registered = takesRegistered ? allRegistered : NO_GROUPS;

	const choice = useMemo<LlmChoice | null>(() => {
		// A registered choice resolves differently once its backend comes or goes
		// (resolveLlmChoice reads the registry), so this follows the registry too.
		// So does the choice of a model of the person's own, by what it may do.
		void allRegistered;
		void ownModels;
		if (scope === "director") {
			if (directorChoice === BUILTIN_AI_ID || directorChoice === OWN_KEY_DIRECTOR_ID) return null;
			const entry = getModelById(directorChoice);
			return entry ? { modelId: entry.id, backendId: entry.backend } : null;
		}
		if (scope === "primary") {
			const primary = browserAi?.primary;
			// A registered backend that is gone: show what the tasks load in its place.
			if (primary && isRegisteredBackendChoice(primary) && !registeredChoiceUsable(primary)) {
				return resolveLlmChoice("contentWriting", { pref: browserAi, taskModelPreferences });
			}
			return primary ?? resolveLlmChoice("contentWriting", { pref: null, taskModelPreferences });
		}
		return resolveLlmChoice(scope, { pref: browserAi, taskModelPreferences });
	}, [scope, directorChoice, browserAi, taskModelPreferences, allRegistered, ownModels]);

	// Only what this browser can hold, and the chosen one even when it no longer
	// can (the graphics card gone since): without it the menu shows another as chosen.
	// An own model is offered for the jobs it may do. As the primary it is the
	// choice for the others too, and the list then has to have it.
	const models = useMemo(() => {
		const chosen = choice && !isRegisteredBackendChoice(choice) ? getModelById(choice.modelId) : undefined;
		const here = offered.filter((m) => m.id === chosen?.id || runsHere(m, { webllm, wllama }));
		return chosen?.own && !here.some((m) => m.id === chosen.id) ? [...here, chosen] : here;
	}, [offered, choice, webllm, wllama]);

	const setChoice = useCallback(
		(modelId: string, backendId?: LLMBackendRef) => {
			if (scope === "director") {
				setDirectorModelChoice(modelId);
				return;
			}
			const backend: LLMBackendRef = backendId ?? getModelById(modelId)?.backend ?? "wllama";
			if (browserAi) setBrowserAi(withChoice(browserAi, scope, { modelId, backendId: backend }));
			// The legacy per-task map holds built-in backends only.
			else if (scope !== "primary" && isBuiltinLLMBackendId(backend)) setTaskModelPreference(scope, modelId, backend);
			// A different model than the one loaded: switch once nothing holds it.
			const engine = BrowserLLMEngine.getInstance();
			if (engine.status === "ready" && (engine.modelId !== modelId || engine.backendRef !== backend)) {
				void import("@/lib/browser-ai/llm-session").then((m) => m.switchLlmModel());
			}
		},
		[scope, browserAi, setBrowserAi, setTaskModelPreference],
	);

	return {
		models,
		choice,
		builtin: scope === "director" && directorChoice === BUILTIN_AI_ID,
		ownKey: scope === "director" && directorChoice === OWN_KEY_DIRECTOR_ID,
		ownKeyLabel: scope === "director" && ownKeyText ? ownKeyText : null,
		ready: scope === "director" || scope !== "primary" || browserAi !== null,
		registered,
		setChoice,
	};
}

function useEngineStatus(): LLMStatus {
	const [status, setStatus] = useState<LLMStatus>("unloaded");
	useEffect(() => {
		const engine = BrowserLLMEngine.getInstance();
		setStatus(engine.status);
		return engine.subscribe(setStatus);
	}, []);
	return status;
}

function tones(tone: PickerTone) {
	if (tone === "surface") {
		return {
			btnOn: "bg-purple-3 text-purple-11 dark:bg-purple-9/20",
			btnOff: "bg-gray-1 text-gray-11 hover:text-gray-11 dark:bg-gray-2 dark:hover:bg-gray-3",
			tabs: "border-gray-6 dark:border-gray-7",
			select:
				"w-full text-11px px-2 py-1.5 rounded border border-gray-6 bg-gray-1 text-gray-12 focus:outline-none focus:ring-1 focus:ring-purple-7 dark:border-gray-7 dark:bg-gray-3",
			change:
				"text-10px px-1.5 py-0.5 rounded border border-gray-6 text-gray-11 hover:text-gray-11 hover:bg-gray-2 dark:border-gray-7 dark:hover:bg-gray-3",
			label: "text-10px text-purple-11 font-medium truncate",
			muted: "text-10px text-gray-11",
			warn: "text-10px text-amber-11 leading-relaxed",
			load: "w-full text-1 py-1.5 rounded border border-indigo-6 bg-indigo-2 dark:bg-indigo-3/30 text-indigo-11 hover:bg-indigo-3 dark:hover:bg-indigo-3/50 transition-colors disabled:opacity-60",
			bar: "bg-gray-3 dark:bg-gray-4",
			fill: "bg-indigo-9",
		};
	}
	if (tone === "neutral") {
		return {
			btnOn: "bg-gray-4 text-gray-12",
			btnOff: "bg-gray-2 text-gray-11 hover:text-gray-12",
			tabs: "border-gray-6",
			select: "w-full rounded bg-gray-3 px-2 py-1 text-11px font-medium text-gray-12 outline-none",
			change: "text-10px px-1.5 py-0.5 rounded border border-gray-6 text-gray-11 hover:text-gray-12",
			label: "text-10px text-gray-12 font-medium truncate",
			muted: "text-10px text-gray-11",
			warn: "text-10px text-amber-11 leading-relaxed",
			load: "w-full text-11px py-1.5 rounded border border-gray-6 bg-gray-3 text-gray-12 hover:bg-gray-4 transition-colors disabled:opacity-60",
			bar: "bg-gray-4",
			fill: "bg-gray-10",
		};
	}
	return {
		btnOn: "bg-primary/15 text-primary",
		btnOff: "bg-background-secondary text-text-muted hover:text-text-secondary",
		tabs: "border-border",
		select:
			"w-full text-11px px-2 py-1.5 rounded border border-border bg-background-secondary text-text-primary focus:outline-none focus:ring-1 focus:ring-primary/40",
		change: "text-10px px-1.5 py-0.5 rounded border border-border text-text-muted hover:text-text-secondary hover:bg-background-secondary",
		label: "text-10px text-primary font-medium truncate",
		muted: "text-10px text-text-muted",
		warn: "text-10px text-amber-11 leading-relaxed",
		load: "w-full text-11px py-1.5 rounded border border-primary/40 bg-primary/10 text-primary hover:bg-primary/20 transition-colors disabled:opacity-60",
		bar: "bg-border",
		fill: "bg-primary",
	};
}

/** An AI that works in this tab itself edits with the editor's tools (lib/agent-bridge/page-tools.ts): the option opens its panel. */
const BROWSER_AGENT = "browser-agent";

/** The Director's external models, and what picking one of their options does. `menu`: in the Director's own menu. */
function useExternalDirectorModels(on: boolean, menu: boolean) {
	const tr = useTranslations("aiModels.picker.menu");
	const tKeys = useTranslations("ownAiKeys.uses");
	const text = useSyncExternalStore(subscribeDirectorChoice, externalModelsSnapshot, externalModelsServer);
	const models = useMemo(() => (on ? (JSON.parse(text) as ExternalModel[]) : []), [on, text]);
	const [busy, setBusy] = useState(false);
	// Its panel is on the editor's page. Settings, which would cover it, has the same section itself (LocalAgentSection.tsx).
	const browserAgent = useSyncExternalStore(subscribePageAgent, () => menu && pageAgentState().here, () => false);
	/** True when the value was one of these options, and is dealt with. */
	const pick = (value: string): boolean => {
		if (value === CONNECT_AI) {
			openKeysFor("anthropic");
			return true;
		}
		if (value === BROWSER_AGENT) {
			showPageAgentPanel(true);
			return true;
		}
		const chosen = parseExternal(value);
		if (!chosen) return false;
		const label = models.find((m) => m.value === value)?.label ?? chosen.provider;
		setBusy(true);
		void giveDirectorTo({ ...chosen, label }, tr("noModels", { name: label }))
			.catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
			.finally(() => setBusy(false));
		return true;
	};
	/** The group: the key that answers now, every other connected one, then the way to connect more. */
	const group = (current: React.ReactNode) =>
		on ? (
			<optgroup label={tr("external")}>
				{current}
				{models.map((m) => (
					<option key={m.value} value={m.value}>
						{tKeys(m.place === "device" ? "groupDevice" : "groupAccount", { provider: m.label })}
					</option>
				))}
				<option value={CONNECT_AI}>{tr("connectAi")}</option>
				{browserAgent ? <option value={BROWSER_AGENT}>{tr("browserAgent")}</option> : null}
			</optgroup>
		) : null;
	return { busy, pick, group };
}

export const BrowserAiModelPicker: React.FC<BrowserAiModelPickerProps> = ({
	scope,
	variant = "compact",
	tone = "editor",
	disabled = false,
	className,
	showLoad = true,
	onLoad,
	onChangeModel,
	progress,
	footnote,
	children,
	onPicked,
}) => {
	const { models, choice, builtin, ownKey, ownKeyLabel, ready, registered, setChoice } = useBrowserAiModelChoice(scope);
	const external = useExternalDirectorModels(scope === "director", variant === "menu");
	const { snapshot, probe } = useBrowserAi();
	const status = useEngineStatus();
	const t = tones(tone);
	const tr = useTranslations("aiModels.picker");
	const { bytes: formatBytes, sizeLabel } = useBrowserAiText();
	const backendLabel = (b: LLMBackendRef) =>
		b === "remote" ? tr("backends.remote") : isBuiltinLLMBackendId(b) ? BACKEND_LABEL[b] : (registered.find((g) => g.id === b)?.label ?? b);
	/** A catalog description by model id, falling back to the catalog's English. */
	const modelDescription = (m: ModelEntry) => {
		const key = MODEL_KEYS[m.id];
		return key && tr.has(`models.${key}` as never) ? tr(`models.${key}` as never) : m.description;
	};
	const [ownProgress, setOwnProgress] = useState<{ pct: number; msg: string } | null>(null);
	const [loadingHere, setLoadingHere] = useState(false);
	const [loadNote, setLoadNote] = useState<LoadNote | null>(null);
	const downloaded = useDownloaded(choice, `${status}:${loadNote ? `${loadNote.kind}:${loadNote.detail ?? ""}` : ""}`);
	const choiceKey = choice ? `${choice.backendId}:${choice.modelId}` : "";
	// A note about the last Load belongs to the model it was for.
	// biome-ignore lint/correctness/useExhaustiveDependencies: clears on a change of model only.
	useEffect(() => {
		setLoadNote(null);
	}, [choiceKey]);

	const llm = snapshot?.entries.find((e) => e.family === "llm") ?? null;
	const loadedVariant = llm?.state === "ready" ? llm.variant : status === "ready" ? llmVariant(BrowserLLMEngine.getInstance().backendRef, BrowserLLMEngine.getInstance().modelId) : null;
	const chosenVariant = choice ? llmVariant(choice.backendId, choice.modelId, choice.customGgufUrl) : null;
	const isLoaded = !!chosenVariant && loadedVariant === chosenVariant;
	const isLoading = status === "loading" || llm?.state === "loading" || loadingHere;
	// A registered backend's model is not a catalog entry, even when it shares a catalog model's id.
	const loadedIsRegistered = !!loadedVariant && isRegisteredBackendChoice(parseLlmVariant(loadedVariant));
	const loadedEntry = loadedVariant && !loadedIsRegistered ? getModelById(loadedVariant.slice(loadedVariant.indexOf(":") + 1).split("@")[0]) : undefined;

	const backends = useMemo(() => {
		const seen: LLMBackendRef[] = [];
		for (const m of models) if (!seen.includes(m.backend)) seen.push(m.backend);
		for (const g of registered) if (!seen.includes(g.id)) seen.push(g.id);
		return seen;
	}, [models, registered]);
	const backend: LLMBackendRef = choice?.backendId ?? backends[0] ?? "wllama";
	const backendModels = models.filter((m) => m.backend === backend);
	const builtinModels = models.filter((m) => !m.own);
	const ownList = models.filter((m) => m.own);
	/** The group the chosen backend's models come from, when it is a registered backend. */
	const group = choice && isRegisteredBackendChoice(choice) ? (registered.find((g) => g.id === choice.backendId) ?? null) : null;
	const registeredChoice = !!choice && isRegisteredBackendChoice(choice);
	const selected = choice && !registeredChoice ? (models.find((m) => m.id === choice.modelId) ?? getModelById(choice.modelId)) : undefined;
	/** The chosen model's name: the catalog's, or the registered backend's own. */
	const chosenLabel = selected?.label ?? group?.models.find((m) => m.id === choice?.modelId)?.label ?? null;
	const heavy = selected ? isModelHeavyForDevice(selected, { isMobile: probe?.isMobile ?? false, deviceMemoryGb: probe?.deviceMemoryGb ?? undefined }) : false;
	const busy = disabled || isLoading;

	const pickBackend = (b: LLMBackendRef) => {
		if (!isBuiltinLLMBackendId(b)) {
			const first = registered.find((g) => g.id === b)?.models[0];
			if (first) setChoice(first.id, b);
			return;
		}
		const list = models.filter((m) => m.backend === b);
		const next = list.find((m) => m.recommended) ?? list[0];
		if (next) setChoice(next.id, next.backend);
	};

	const changeModel = () => {
		if (onChangeModel) onChangeModel();
		else void import("@/lib/browser-ai/llm-session").then((m) => m.switchLlmModel());
	};

	const load = async () => {
		// A click is a new request: it asks about the download again, even right after a "Not now".
		forgetDownloadDeclines();
		if (onLoad) {
			// The panel loads (clip ideas). A no or a failure it passes back is said here too.
			setLoadNote(null);
			try {
				await onLoad();
			} catch (err) {
				setLoadNote(loadNoteFor(err, selected));
			}
			return;
		}
		if (!choice) return;
		setLoadNote(null);
		setLoadingHere(true);
		setOwnProgress({ pct: 0, msg: tr("starting") });
		try {
			const { acquireLlm } = await import("@/lib/browser-ai/llm-session");
			const lease = await acquireLlm({
				task: scope === "primary" ? "contentWriting" : scope,
				...(scope === "primary" || scope === "director"
					? { modelId: choice.modelId, backendId: choice.backendId, customGgufUrl: choice.customGgufUrl }
					: {}),
				reason: `picker load: ${scope}`,
				force: true,
				noFallback: scope === "director",
				download: "ask",
				onProgress: (pct, msg) => setOwnProgress({ pct: Math.round(pct * 100), msg }),
			});
			lease.release();
		} catch (err) {
			console.warn(`[BrowserAiModelPicker] load failed for ${scope}:`, err);
			// Said no, or the load failed: say so here instead of going back to the Load button.
			setLoadNote(loadNoteFor(err, selected));
		} finally {
			setLoadingHere(false);
			setOwnProgress(null);
		}
	};

	const shownProgress = progress ?? ownProgress;
	const asking = loadingHere && ownProgress?.msg === DOWNLOAD_WAIT_MESSAGE;
	// "~2.7 GB" → "about 2.7 GB", the number in the reader's locale.
	const size = sizeLabel(selected?.sizeLabel, true);
	const loadNoteText = (note: LoadNote): string => {
		if (note.kind === "declined") return size ? tr("loadNote.declinedSize", { size }) : tr("loadNote.declined");
		if (note.kind === "busy") return tr("loadNote.busy");
		if (note.kind === "failed") return tr("loadNote.failed", { message: note.detail ?? "" });
		return note.detail ?? "";
	};
	// A model from the person's own file has no download: a copy that is gone comes back from the file.
	const fromFile = !!selected?.own && isOwnFileUrl(selected.ggufUrl);
	const notHereNote =
		!isLoaded && !isLoading && !loadNote && downloaded === false
			? fromFile
				? tr("ownFileGone")
				: size
					? tr("notDownloadedAskSize", { size })
					: tr("notDownloadedAsk")
			: null;
	const noteText = loadNote ? loadNoteText(loadNote) : notHereNote;
	const noteIsProblem = loadNote?.failed === true;

	// ── menu: the Director's one select ─────────────────────────────────────
	if (variant === "menu") {
		const guestDirector = scope === "director" && !getEditorHost().director.accountTools;
		const value = ownKey ? OWN_KEY_DIRECTOR_ID : builtin || !choice ? BUILTIN_AI_ID : choice.modelId;
		// Built In AI and the account's key have nothing to load or download here.
		const hint = builtin || ownKey || !choice
			? null
			: isLoading
				? tr("menu.loadingPct", { pct: shownProgress?.pct ?? 0 })
				: isLoaded
					? tr("menu.ready")
					: status === "error"
						? tr("menu.couldNotLoad")
						: downloaded === false
							? fromFile
								? tr("ownFileGone")
								: size
									? tr("menu.notDownloadedSize", { size })
									: tr("menu.notDownloaded")
							: tr("menu.loadsHere");
		return (
			<div className={`flex min-w-0 flex-col gap-0.5 ${className ?? ""}`}>
				{models.length === 0 && !ownKeyLabel && scope !== "director" ? (
					<span className={t.select}>{BUILTIN_AI_LABEL}</span>
				) : (
					<select
						aria-label={tr("menu.aiModel")}
						value={value}
						disabled={disabled || external.busy}
						onChange={(e) => {
							if (external.pick(e.target.value)) return;
							// A guest has no Built In AI (it runs on our servers): the choice would not stick
							// (model-choice.ts getDirectorModelChoice), so it asks for the free account instead.
							if (guestDirector && e.target.value === BUILTIN_AI_ID) {
								requestSignup("cloud_compute", "cloud", undefined, BUILTIN_AI_LABEL);
								return;
							}
							setChoice(e.target.value);
							onPicked?.(e.target.value);
						}}
						className={t.select}
					>
						<option value={BUILTIN_AI_ID}>
							{guestDirector ? tr("menu.builtinNeedsAccount", { name: BUILTIN_AI_LABEL }) : BUILTIN_AI_LABEL}
						</option>
						{external.group(ownKeyLabel ? <option value={OWN_KEY_DIRECTOR_ID}>{ownKeyLabel}</option> : null)}
						{[
							{ label: tr("menu.inThisBrowser"), list: builtinModels },
							{ label: tr("yourModels"), list: ownList },
						]
							.filter((g) => g.list.length > 0)
							.map((g) => (
								<optgroup key={g.label} label={g.label}>
									{g.list.map((m) => (
										<option key={m.id} value={m.id}>
											{m.label}
											{loadedVariant === llmVariant(m.backend, m.id) ? ` · ${tr("loadedLower")}` : ""}
										</option>
									))}
								</optgroup>
							))}
					</select>
				)}
				{hint ? <span className={`truncate ${t.muted}`}>{hint}</span> : null}
			</div>
		);
	}

	// ── full: the Settings card ─────────────────────────────────────────────
	if (variant === "full") {
		const meta = scopeMeta(tr, scope);
		const value = ownKey
			? OWN_KEY_DIRECTOR_ID
			: scope === "director" && (builtin || !choice)
				? BUILTIN_AI_ID
				: choice && registeredChoice
					? llmVariant(choice.backendId, choice.modelId)
					: (choice?.modelId ?? "");
		return (
			<div className={`rounded-xl border border-border bg-background-secondary/60 p-4 transition-all hover:border-border-hover ${className ?? ""}`}>
				<div className="flex items-start gap-3 mb-3">
					<div className="p-2 rounded-lg bg-primary/10 text-primary shrink-0">
						<meta.Icon size={18} />
					</div>
					<div className="flex-1 min-w-0">
						<div className="flex items-center gap-2">
							<h3 className="text-2 font-semibold text-text-primary">{meta.label}</h3>
							{isLoaded && (
								<span className="flex items-center gap-1 text-10px font-semibold text-emerald-11 bg-emerald-9/10 px-1.5 py-0.5 rounded-full">
									<Check size={10} /> {tr("loaded")}
								</span>
							)}
							{!isLoaded && isLoading && (
								<span className="flex items-center gap-1 text-10px font-semibold text-amber-11 bg-amber-9/10 px-1.5 py-0.5 rounded-full">
									<Loader2 size={10} className="animate-spin" /> {tr("loadingBadge")}
								</span>
							)}
						</div>
						<p className="text-11px text-text-muted mt-0.5">{meta.description}</p>
					</div>
				</div>
				<div className="relative">
					<select
						value={value}
						disabled={disabled || !ready || external.busy}
						onChange={(e) => {
							if (external.pick(e.target.value)) return;
							if (e.target.value === BUILTIN_AI_ID || e.target.value === OWN_KEY_DIRECTOR_ID) setChoice(e.target.value);
							else {
								const m = models.find((x) => x.id === e.target.value);
								if (m) setChoice(m.id, m.backend);
								else {
									// A registered backend's option carries `backend:model`.
									const picked = parseLlmVariant(e.target.value);
									if (picked?.backendId && isRegisteredBackendChoice(picked)) setChoice(picked.modelId, picked.backendId);
								}
							}
						}}
						className="w-full appearance-none rounded-lg border border-border bg-background px-3 py-2 pr-8 text-2 text-text-primary cursor-pointer transition-colors hover:border-border-hover focus:outline-none focus:ring-1 focus:ring-primary/50 disabled:opacity-60"
					>
						{scope === "director" && (
							<option value={BUILTIN_AI_ID}>{tr("builtinOption", { name: BUILTIN_AI_LABEL })}</option>
						)}
						{external.group(ownKeyLabel ? <option value={OWN_KEY_DIRECTOR_ID}>{tr("ownKeyOption", { name: ownKeyLabel })}</option> : null)}
						{builtinModels.map((m) => (
							<option key={m.id} value={m.id}>
								{m.label} — {sizeLabel(m.sizeLabel) ?? m.sizeLabel} · {backendLabel(m.backend)}
								{m.recommended ? " ★" : ""}
							</option>
						))}
						{ownList.length > 0 && (
							<optgroup label={tr("yourModels")}>
								{ownList.map((m) => (
									<option key={m.id} value={m.id}>
										{m.label} — {sizeLabel(m.sizeLabel) ?? m.sizeLabel}
									</option>
								))}
							</optgroup>
						)}
						{registered.map((g) => (
							<optgroup key={g.id} label={g.label}>
								{g.models.map((m) => (
									<option key={m.id} value={llmVariant(g.id, m.id)}>
										{m.label}
									</option>
								))}
							</optgroup>
						))}
					</select>
					<ChevronDown size={14} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-text-muted pointer-events-none" />
				</div>
				{selected && (
					<div className="mt-2 flex items-center gap-3 text-11px text-text-muted flex-wrap">
						<span>{tr("params", { count: selected.parameterCount })}</span>
						<span className="w-px h-3 bg-border" />
						<span>{sizeLabel(selected.sizeLabel) ?? selected.sizeLabel}</span>
						<span className="w-px h-3 bg-border" />
						<span>{selected.backend}</span>
						{llm && isLoaded && llm.ramBytes + llm.vramBytes > 0 && (
							<>
								<span className="w-px h-3 bg-border" />
								<span>{tr("resident", { size: formatBytes(llm.ramBytes + llm.vramBytes) })}</span>
							</>
						)}
						{heavy && (
							<>
								<span className="w-px h-3 bg-border" />
								<span className="flex items-center gap-1 text-amber-11">
									<AlertTriangle size={10} /> {tr("heavyShort")}
								</span>
							</>
						)}
					</div>
				)}
				{choice && (
					<div className="mt-3 flex items-center gap-2">
						<button
							type="button"
							onClick={() => void load()}
							disabled={isLoaded || busy || !ready}
							className="inline-flex items-center gap-1.5 text-11px font-medium px-3 py-1.5 rounded-lg border border-border text-text-secondary hover:text-text-primary hover:border-primary/50 transition-colors disabled:opacity-40 disabled:pointer-events-none"
						>
							{isLoading ? (
								<>
									<Loader2 size={12} className="animate-spin" />{" "}
									{asking ? tr("waitingForAnswer") : shownProgress?.pct ? `${shownProgress.pct}%` : tr("loadingEllipsis")}
								</>
							) : isLoaded ? (
								<>
									<Check size={12} /> {tr("loaded")}
								</>
							) : (
								<>
									<Zap size={12} /> {tr("loadNow")}
								</>
							)}
						</button>
						{isLoaded && (
							<button
								type="button"
								onClick={changeModel}
								disabled={busy}
								className="text-11px font-medium px-3 py-1.5 rounded-lg border border-border text-text-muted hover:text-text-primary transition-colors disabled:opacity-40"
							>
								{tr("unload")}
							</button>
						)}
						{selected?.description && (
							<span className="text-10px text-text-muted italic truncate">{modelDescription(selected)}</span>
						)}
					</div>
				)}
				{choice && noteText && (
					<p className={`mt-2 text-11px leading-relaxed ${noteIsProblem ? "text-amber-11" : "text-text-muted"}`}>{noteText}</p>
				)}
			</div>
		);
	}

	// ── compact: inline ─────────────────────────────────────────────────────
	if (isLoaded && choice) {
		return (
			<div className={`flex items-center justify-between gap-2 ${className ?? ""}`}>
				<div className="flex items-center gap-1.5 min-w-0">
					<span className={t.label}>{chosenLabel ?? choice.modelId}</span>
					{selected && <span className={t.muted}>{sizeLabel(selected.sizeLabel) ?? selected.sizeLabel}</span>}
				</div>
				<button type="button" disabled={busy} onClick={changeModel} className={`${t.change} transition-colors whitespace-nowrap disabled:opacity-50`}>
					{tr("changeModel")}
				</button>
			</div>
		);
	}

	return (
		<div className={`space-y-1.5 ${className ?? ""}`}>
			{backends.length > 1 && (
				<div className={`flex rounded-md overflow-hidden border ${t.tabs}`}>
					{backends.map((b) => (
						<button
							key={b}
							type="button"
							disabled={busy}
							onClick={() => pickBackend(b)}
							className={`flex-1 text-10px py-1 font-medium transition-colors ${backend === b ? t.btnOn : t.btnOff} disabled:opacity-40 disabled:cursor-not-allowed`}
						>
							{backendLabel(b)}
						</button>
					))}
				</div>
			)}
			<select
				value={choice?.modelId ?? ""}
				disabled={busy || !ready}
				onChange={(e) => {
					// The select lists the chosen backend's models: a registered backend's own, or the catalog's.
					if (group) {
						if (group.models.some((x) => x.id === e.target.value)) setChoice(e.target.value, group.id);
						return;
					}
					const m = models.find((x) => x.id === e.target.value);
					if (m) setChoice(m.id, m.backend);
				}}
				className={`${t.select} disabled:opacity-60`}
			>
				{group?.models.map((m) => (
					<option key={m.id} value={m.id}>
						{m.label}
					</option>
				))}
				{backendModels
					.filter((m) => !m.own)
					.map((m) => (
						<option key={m.id} value={m.id}>
							{m.recommended ? "⭐ " : ""}
							{m.label} ({sizeLabel(m.sizeLabel) ?? m.sizeLabel})
						</option>
					))}
				{ownList.some((m) => m.backend === backend) && (
					<optgroup label={tr("yourModels")}>
						{ownList
							.filter((m) => m.backend === backend)
							.map((m) => (
								<option key={m.id} value={m.id}>
									{m.label} ({sizeLabel(m.sizeLabel) ?? m.sizeLabel})
								</option>
							))}
					</optgroup>
				)}
			</select>
			{selected?.description && variant === "compact" && tone === "surface" && (
				<p className={`${t.muted} leading-relaxed`}>
					{modelDescription(selected)}
					{selected.sizeLabel && (
							<span> · {tr("downloadSize", { size: sizeLabel(selected.sizeLabel) ?? selected.sizeLabel })}</span>
						)}
				</p>
			)}
			{heavy && (
				<p className={t.warn}>{tr("heavyWarning")}</p>
			)}
			{loadedEntry && !isLoaded && !isLoading && (
				<p className={t.muted}>
					{tr("loadedNow", { model: loadedEntry.label })}
				</p>
			)}
			{children}
			{isLoading && shownProgress && (
				<div className="space-y-1">
					<div className={`w-full h-1.5 rounded-full overflow-hidden ${t.bar}`}>
						<div className={`h-full rounded-full transition-all duration-300 ${t.fill}`} style={{ width: `${shownProgress.pct}%` }} />
					</div>
					<p className={`${t.muted} truncate`}>{shownProgress.msg || `${shownProgress.pct}%`}</p>
				</div>
			)}
			{showLoad && choice && (
				<button type="button" disabled={busy || !ready} onClick={() => void load()} className={t.load}>
					{asking
						? tr("waitingForAnswer")
						: isLoading
							? tr("loadingModel")
							: chosenLabel
								? tr("loadNamed", { model: chosenLabel })
								: tr("loadModel")}
				</button>
			)}
			{showLoad && choice && noteText && <p className={noteIsProblem ? t.warn : `${t.muted} leading-relaxed`}>{noteText}</p>}
			{footnote && <p className={`${t.muted} leading-relaxed`}>{footnote}</p>}
		</div>
	);
};

export default BrowserAiModelPicker;
