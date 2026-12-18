/**
 * Grouped secrets: one environment variable holding several, as a JSON
 * object of variable name → value.
 *
 * HighLevel AI Studio allows 50 secrets a project, and this app reads more
 * names than that. So an install may enter each integration's keys as one
 * secret named after it:
 *
 *   PAYPAL = {"PAYPAL_CLIENT_SECRET":"…","PUBLIC_PAYPAL_CLIENT_ID":"…"}
 *
 * The server expands it when it starts (lib/env/prepare.ts) into the names
 * inside, so every reader still reads `process.env.PAYPAL_CLIENT_SECRET`.
 *
 *   - A group may set only the names its integration's manifest lists (or,
 *     for core's own groups, the names below). Anything else in it is
 *     ignored and reported, so a group cannot set a database key or a
 *     session secret by accident.
 *   - A variable set on its own wins over the same name in a group.
 *   - Expanding twice is harmless: names a group filled are refreshed, not
 *     duplicated, and taking a name out of a group takes it out again.
 *
 * Pure apart from reading the manifests.
 */

import { INTEGRATIONS } from "@/integrations";
import type { IntegrationManifest } from "@/integrations/define";

/**
 * Core's own groups: keys no integration manifest lists.
 * HIGHLEVEL is merged with the highlevel manifest's names.
 */
export const CORE_ENV_GROUPS: Readonly<Record<string, readonly string[]>> = {
	HIGHLEVEL: [
		"GHL_CLIENT_ID",
		"GHL_CLIENT_SECRET",
		"GHL_REDIRECT_URI",
		"GHL_API_BASE",
		"GHL_APP_VERSION_ID",
		"GHL_EXT_AUTH_CLIENT_ID",
		"GHL_EXT_AUTH_CLIENT_SECRET",
	],
	// Google sign-in run by the app itself, for a Supabase project whose
	// Google provider is off (lib/auth/google-own.ts).
	GOOGLE_SIGN_IN: ["GOOGLE_SIGN_IN_CLIENT_ID", "GOOGLE_SIGN_IN_CLIENT_SECRET"],
	// Rented render machines (lib/fleet): Clore and Salad, and the tokens the
	// machines and fleet scripts use to call back.
	FLEET: [
		"CLORE_API_KEY",
		"CLORE_IMAGE",
		"CLORE_SSH_PUBLIC_KEY",
		"SALAD_CONTROL_TOKEN",
		"SALAD_WORKER_CONTROL_URL",
		"FLEET_ADMIN_TOKEN",
		"WORKER_TOKEN_SECRET",
		"WORKER_APP_BASE_URL",
		"WORKER_PAGE_ORIGIN",
		"HF_MIRROR_BASE",
		"MODEL_PROXY_TOKEN",
	],
};

/** A manifest id as a group name: `google-drive` → `GOOGLE_DRIVE`. */
export function groupNameFor(id: string): string {
	return id.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

/** Every group name and the names it may set. */
export function envGroups(
	manifests: readonly IntegrationManifest[] = INTEGRATIONS,
	core: Readonly<Record<string, readonly string[]>> = CORE_ENV_GROUPS,
): Map<string, Set<string>> {
	const groups = new Map<string, Set<string>>();
	const add = (group: string, names: Iterable<string>) => {
		const set = groups.get(group) ?? new Set<string>();
		for (const name of names) set.add(name);
		groups.set(group, set);
	};
	for (const m of manifests) {
		if (m.env.length) add(groupNameFor(m.id), m.env.map((v) => v.name));
	}
	for (const [group, names] of Object.entries(core)) add(group, names);
	// A group is never one of the names it holds.
	for (const [group, names] of groups) names.delete(group);
	return groups;
}

export interface ExpandReport {
	/** Names set from a group, by group. */
	applied: Record<string, string[]>;
	/** Names a group held that it may not set. */
	ignored: Record<string, string[]>;
	/** Groups whose value is not a JSON object of strings. */
	invalid: string[];
}

/**
 * Put the names inside each group into `env`. A name the environment sets
 * itself (not from a group) is left alone. `mine` holds the names this
 * function filled before, so a later call can refresh or remove them.
 */
export function expandEnvGroups(
	env: Record<string, string | undefined>,
	groups: ReadonlyMap<string, ReadonlySet<string>>,
	mine: Map<string, string>,
): ExpandReport {
	const report: ExpandReport = { applied: {}, ignored: {}, invalid: [] };
	const wanted = new Map<string, string>();
	for (const [group, allowed] of groups) {
		const raw = env[group]?.trim();
		if (!raw) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			report.invalid.push(group);
			continue;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			report.invalid.push(group);
			continue;
		}
		for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
			if (!allowed.has(name)) {
				(report.ignored[group] ??= []).push(name);
				continue;
			}
			if (value === null || value === undefined || value === "") continue;
			if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
				(report.ignored[group] ??= []).push(name);
				continue;
			}
			wanted.set(name, String(value));
			(report.applied[group] ??= []).push(name);
		}
	}
	// Names filled earlier that no group holds now go away.
	for (const [name, value] of [...mine]) {
		if (wanted.has(name)) continue;
		if (env[name] === value) delete env[name];
		mine.delete(name);
	}
	for (const [name, value] of wanted) {
		const own = env[name] !== undefined && env[name] !== "" && mine.get(name) !== env[name];
		if (own) {
			mine.delete(name);
			continue;
		}
		env[name] = value;
		mine.set(name, value);
	}
	return report;
}
