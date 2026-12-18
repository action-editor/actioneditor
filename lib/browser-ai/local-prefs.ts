/**
 * Browser AI settings that live on this device until the preference store
 * (Phase 1b) takes them over: the enforce mode, the device policy override
 * and budget overrides. Read on boot, written from the status panel.
 */

import { configureBudget, setEnforceMode } from "./model-manager";
import { type DevicePolicy, type EnforceMode, GB } from "./types";

const KEY = "ec_browser_ai_prefs";

export interface LocalBrowserAiPrefs {
	mode: EnforceMode;
	policy: DevicePolicy | "auto";
	ramBudgetGb: number | null;
	vramBudgetGb: number | null;
	/** Epoch ms the crowd prior was last fetched. */
	crowdPriorFetchedAt: number | null;
}

export const DEFAULT_LOCAL_PREFS: LocalBrowserAiPrefs = {
	mode: "observe",
	policy: "auto",
	ramBudgetGb: null,
	vramBudgetGb: null,
	crowdPriorFetchedAt: null,
};

export function readLocalPrefs(): LocalBrowserAiPrefs {
	try {
		if (typeof localStorage === "undefined") return DEFAULT_LOCAL_PREFS;
		const raw = localStorage.getItem(KEY);
		if (!raw) return DEFAULT_LOCAL_PREFS;
		const parsed = JSON.parse(raw) as Partial<LocalBrowserAiPrefs>;
		return {
			...DEFAULT_LOCAL_PREFS,
			...parsed,
			mode: parsed.mode === "soft" || parsed.mode === "enforce" ? parsed.mode : "observe",
		};
	} catch {
		return DEFAULT_LOCAL_PREFS;
	}
}

export function writeLocalPrefs(patch: Partial<LocalBrowserAiPrefs>): LocalBrowserAiPrefs {
	const next = { ...readLocalPrefs(), ...patch };
	try {
		if (typeof localStorage !== "undefined") localStorage.setItem(KEY, JSON.stringify(next));
	} catch {
		/* best effort */
	}
	applyLocalPrefs(next);
	return next;
}

/** Push the stored settings into the manager. */
export function applyLocalPrefs(prefs: LocalBrowserAiPrefs = readLocalPrefs()): void {
	setEnforceMode(prefs.mode);
	configureBudget({
		policyOverride: prefs.policy,
		ramBudgetOverride: prefs.ramBudgetGb ? prefs.ramBudgetGb * GB : null,
		vramBudgetOverride: prefs.vramBudgetGb ? prefs.vramBudgetGb * GB : null,
	});
}
