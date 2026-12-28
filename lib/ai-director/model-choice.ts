/**
 * Which model the AI Director uses, and whether it should do the work or
 * walk the user through it.
 *
 * Built In AI is the default: the question queue runs Qwen 3.8 27B, then
 * Qwen 3.5 9B when that box is down. A browser model from 3B up can still
 * drive the same MCP tools. Smaller models, and phones, stay on Built In AI.
 *
 * A person who gave their own Claude, OpenAI or Gemini key to the Director has
 * a third choice, "ownkey". A key kept on the account is asked through our
 * server; a key kept on this device is asked by this tab (lib/llm/own-keys/here.ts
 * says which). For an account it is as able as the box, so it takes the box's
 * paths, never a browser model's. A guest keeps the paths a browser model
 * takes, since a guest's tools run in the tab: only who answers changes.
 */

import { getEditorHost } from "@/packages/editor-host";
import {
	directorMcpBrowserModelOk,
	getModelById,
	type ModelEntry,
	pickableModels,
} from "../llm/backends/model-catalog";
import { subscribeOwnModels } from "../llm/backends/own-models";
import { loadOwnKeys } from "../llm/own-keys/client";
import { loadDeviceKeys, primeDeviceKeys } from "../llm/own-keys/device";
import { ownKeyGivenHere, ownKeyHere, ownKeyProviderName, ownKeysHereLoaded, subscribeOwnKeysHere } from "../llm/own-keys/here";
import { OWN_KEY_DIRECTOR_ID, type OwnKeyAnswer } from "../llm/own-keys/uses";

export const BUILTIN_AI_ID = "builtin";
export const BUILTIN_AI_LABEL = "Built In AI";
/** Qwen 3.5 9B on WebGPU: the editor box's model, and an opt-in for big GPUs. */
export const QWEN9B_MODEL_ID = "Qwen3.5-9B-q4f16_1-MLC";
/**
 * In-browser fallback when neither GPU box can take a question: Qwen 3.5 4B as
 * GGUF through wllama. Fits an ordinary laptop (2.7 GB download, about 6 GB of
 * RAM) and runs on the CPU when there is no usable WebGPU.
 */
export const BROWSER_DIRECTOR_MODEL_ID = "qwen3.5-4b";

export type DirectorHelpMode = "do" | "show";

/** Do the work through MCP unless the user asks to be shown how. */
export const DEFAULT_DIRECTOR_HELP_MODE: DirectorHelpMode = "do";

const MODEL_KEY = "ec.directorModel";
const HELP_MODE_KEY = "ec.directorHelpMode";

const listeners = new Set<() => void>();

function emit(): void {
	for (const listener of listeners) listener();
}

let watchingOwnModels = false;
/** The choice also turns on which models of their own the person has, and what each may do. */
function watchOwnModels(): void {
	if (watchingOwnModels || typeof window === "undefined") return;
	watchingOwnModels = true;
	subscribeOwnModels(emit);
}

export function subscribeDirectorChoice(listener: () => void): () => void {
	watchOwnKeys();
	watchOwnModels();
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/**
 * The person's key for the Director, when one works here: a provider and model
 * chosen for the "director" use, on this device or on the account, and a key
 * the provider has not refused. A guest has only the device's. Null until the
 * keys have loaded, and on a page that may not use a key.
 */
export function ownKeyDirectorChoice(): OwnKeyAnswer | null {
	if (typeof window === "undefined") return null;
	return ownKeyHere("director");
}

/** "Claude", "OpenAI", "Gemini": who answers through the key. */
export function ownKeyDirectorProviderLabel(choice: OwnKeyAnswer | null = ownKeyDirectorChoice()): string | null {
	return choice ? ownKeyProviderName(choice) : null;
}

/** The menu's line for the key: "Claude · claude-sonnet-4-5". Null when there is no key to offer. */
export function ownKeyDirectorLabel(): string | null {
	const choice = ownKeyDirectorChoice();
	if (!choice) return null;
	// A dated snapshot ("…-20250929") reads the same without its date.
	const model = choice.model.replace(/-\d{8}$/, "");
	return `${ownKeyDirectorProviderLabel(choice)} · ${model}`;
}

/** A model that loads in this browser: neither Built In AI nor the account's key. */
export function isBrowserDirectorChoice(id: string): boolean {
	return id !== BUILTIN_AI_ID && id !== OWN_KEY_DIRECTOR_ID;
}

let watchingOwnKeys = false;
/** The keys have loaded at least once on this page. */
let ownKeysSeen = false;
let ownKeyOffered = false;

/**
 * Keys load after the page does, and change in Settings: tell the menu each
 * time. When a key is given to the Director for the first time while this page
 * is open, a device still on Built In AI (or a guest who never picked a model)
 * moves to it once; a device that chose a browser model keeps its pick, and so
 * does every later page load. A vault that locks and opens again is not a new key.
 */
function watchOwnKeys(): void {
	if (watchingOwnKeys || typeof window === "undefined") return;
	watchingOwnKeys = true;
	// What this browser holds is read from the browser itself; the account's keys arrive when they load.
	primeDeviceKeys();
	ownKeysSeen = ownKeysHereLoaded();
	ownKeyOffered = ownKeyGivenHere("director");
	subscribeOwnKeysHere(() => {
		const offered = ownKeyGivenHere("director");
		if (ownKeysSeen && offered && !ownKeyOffered) {
			try {
				const raw = window.localStorage.getItem(MODEL_KEY);
				if (!raw || raw === BUILTIN_AI_ID) window.localStorage.setItem(MODEL_KEY, OWN_KEY_DIRECTOR_ID);
			} catch {
				// Storage is closed (a private window): the menu still offers the key.
			}
		}
		ownKeysSeen = ownKeysHereLoaded();
		ownKeyOffered = offered;
		emit();
	});
}

/**
 * In-browser models that can call MCP, the person's own that passed the
 * Director part of their quality test included. Phones get none: every model
 * at this size is too heavy, so the menu is Built In AI only.
 */
export function browserDirectorModels(opts?: { isMobile?: boolean }): ModelEntry[] {
	if (opts?.isMobile) return [];
	return pickableModels().filter((model) => directorMcpBrowserModelOk(model.id));
}

/** The browser model a guest's Director uses: the one picked on this device, else the default. */
export function guestBrowserDirectorModel(): string {
	const browser = browserDirectorModels();
	let raw: string | null = null;
	try {
		raw = typeof window === "undefined" ? null : window.localStorage.getItem(MODEL_KEY);
	} catch {
		raw = null;
	}
	if (raw && raw !== BUILTIN_AI_ID && browser.some((model) => model.id === raw)) return raw;
	return browser.some((model) => model.id === BROWSER_DIRECTOR_MODEL_ID)
		? BROWSER_DIRECTOR_MODEL_ID
		: (browser[0]?.id ?? BUILTIN_AI_ID);
}

export function getDirectorModelChoice(): string {
	if (typeof window === "undefined") return BUILTIN_AI_ID;
	const raw = window.localStorage.getItem(MODEL_KEY);
	const browser = browserDirectorModels();
	// A guest has no Built In AI (it runs on our boxes): a key kept on this
	// device answers when the guest chose it, otherwise the browser model, and
	// the menu's Built In AI entry asks for a free account.
	if (!getEditorHost().director.accountTools) {
		if (raw === OWN_KEY_DIRECTOR_ID && ownKeyDirectorChoice()) return OWN_KEY_DIRECTOR_ID;
		return guestBrowserDirectorModel();
	}
	if (!raw || raw === BUILTIN_AI_ID) return BUILTIN_AI_ID;
	// The key is the choice only while the account has one for the Director. The
	// stored value stays, so the choice comes back when the key does.
	if (raw === OWN_KEY_DIRECTOR_ID) return ownKeyDirectorChoice() ? OWN_KEY_DIRECTOR_ID : BUILTIN_AI_ID;
	return browser.some((model) => model.id === raw) ? raw : BUILTIN_AI_ID;
}

/**
 * The choice, after the keys have loaded when this device chose the key: a
 * message sent before the menu knows about the key still goes to it. A guest's
 * account is not asked for (there is none); only this device's keys are read.
 */
export async function resolveDirectorModelChoice(): Promise<string> {
	if (typeof window !== "undefined" && !ownKeysHereLoaded()) {
		let raw: string | null = null;
		try {
			raw = window.localStorage.getItem(MODEL_KEY);
		} catch {
			raw = null;
		}
		if (raw === OWN_KEY_DIRECTOR_ID) await Promise.all([!getEditorHost().director.accountTools ? null : loadOwnKeys(), loadDeviceKeys()]);
	}
	return getDirectorModelChoice();
}

export function setDirectorModelChoice(id: string): void {
	if (typeof window === "undefined") return;
	const next =
		id === BUILTIN_AI_ID ||
		(id === OWN_KEY_DIRECTOR_ID && ownKeyDirectorChoice() !== null) ||
		browserDirectorModels().some((model) => model.id === id)
			? id
			: BUILTIN_AI_ID;
	window.localStorage.setItem(MODEL_KEY, next);
	emit();
}

export function directorModelLabel(id: string): string {
	if (id === BUILTIN_AI_ID) return BUILTIN_AI_LABEL;
	if (id === OWN_KEY_DIRECTOR_ID) return ownKeyDirectorLabel() ?? BUILTIN_AI_LABEL;
	return getModelById(id)?.label ?? BUILTIN_AI_LABEL;
}

export function getDirectorHelpMode(): DirectorHelpMode {
	if (typeof window === "undefined") return DEFAULT_DIRECTOR_HELP_MODE;
	return window.localStorage.getItem(HELP_MODE_KEY) === "show" ? "show" : "do";
}

export function setDirectorHelpMode(mode: DirectorHelpMode): void {
	if (typeof window === "undefined") return;
	window.localStorage.setItem(HELP_MODE_KEY, mode === "show" ? "show" : "do");
	emit();
}
