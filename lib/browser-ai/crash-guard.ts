/**
 * Renderer-crash detection for model loads, every family.
 *
 * A tab that runs out of memory does not throw: Chrome kills the renderer and,
 * on mobile and sometimes on desktop, reloads the page. The in-memory ledger is
 * gone with it. So before each load a breadcrumb goes to `sessionStorage`, and
 * on boot a page that is a `reload` with live breadcrumbs and no `pagehide`
 * marker is read as a crash: the family and variant go on a cooldown list, and
 * the proven ceiling (ram-estimate.ts) shrinks.
 *
 * Generalises lib/llm/load-guard.ts, which stays for the LLM panels' own
 * auto-resume logic. The pure `assessCrash` is unit-tested; the storage
 * wrappers are best effort because embedded webviews restrict storage.
 */

import type { ModelFamily } from "./types";

const CRUMBS_KEY = "ec_browser_ai_loads";
const PAGEHIDE_KEY = "ec_browser_ai_pagehide";
const BLOCKED_KEY = "ec_browser_ai_blocked";

/** A family that crashed the tab is not loaded again on this device for this long. */
export const BLOCK_COOLDOWN_MS = 24 * 60 * 60_000;

export interface LoadCrumb {
	family: ModelFamily;
	variant: string | null;
	bytes: number;
	startedAt: number;
	phase: "loading" | "ready";
}

export interface CrashAssessment {
	crashed: boolean;
	/** Families that were loading or resident when the page went away. */
	crumbs: LoadCrumb[];
	/** The one most likely at fault: still loading, else the largest resident. */
	suspect: LoadCrumb | null;
	residentBytes: number;
}

/**
 * Pure: is this page view the aftermath of a crash?
 *
 * A reload with no breadcrumbs is the user pressing refresh. A reload after a
 * clean `pagehide` is the same (pagehide fires on a user reload, not on a
 * renderer kill). Only a reload with live breadcrumbs and no pagehide marker
 * counts, and a fresh navigation never does.
 */
export function assessCrash(input: {
	crumbs: LoadCrumb[];
	pagehideAt: number | null;
	navigationType: string | null;
}): CrashAssessment {
	const crumbs = input.crumbs.filter((c) => c && typeof c.family === "string");
	const residentBytes = crumbs.reduce(
		(n, c) => n + (c.bytes > 0 ? c.bytes : 0),
		0,
	);
	const reload = input.navigationType === "reload";
	const pagehideAt = input.pagehideAt;
	const cleanExit =
		pagehideAt !== null && crumbs.every((c) => c.startedAt <= pagehideAt);
	const crashed = reload && crumbs.length > 0 && !cleanExit;
	let suspect: LoadCrumb | null = null;
	if (crashed) {
		suspect =
			crumbs.find((c) => c.phase === "loading") ??
			crumbs.reduce<LoadCrumb | null>(
				(best, c) => (!best || c.bytes > best.bytes ? c : best),
				null,
			);
	}
	return { crashed, crumbs, suspect, residentBytes };
}

function session(): Storage | null {
	try {
		return typeof sessionStorage === "undefined" ? null : sessionStorage;
	} catch {
		return null;
	}
}

function local(): Storage | null {
	try {
		return typeof localStorage === "undefined" ? null : localStorage;
	} catch {
		return null;
	}
}

function readCrumbs(): LoadCrumb[] {
	const store = session();
	if (!store) return [];
	try {
		const raw = store.getItem(CRUMBS_KEY);
		if (!raw) return [];
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? (parsed as LoadCrumb[]) : [];
	} catch {
		return [];
	}
}

function writeCrumbs(crumbs: LoadCrumb[]): void {
	const store = session();
	if (!store) return;
	try {
		if (crumbs.length === 0) store.removeItem(CRUMBS_KEY);
		else store.setItem(CRUMBS_KEY, JSON.stringify(crumbs));
	} catch {
		/* best effort */
	}
}

function crumbKey(family: ModelFamily, variant: string | null): string {
	return `${family}:${variant ?? ""}`;
}

/** Before a load starts. */
export function markLoadStart(
	family: ModelFamily,
	variant: string | null,
	bytes: number,
): void {
	const crumbs = readCrumbs().filter(
		(c) => crumbKey(c.family, c.variant) !== crumbKey(family, variant),
	);
	crumbs.push({
		family,
		variant,
		bytes,
		startedAt: Date.now(),
		phase: "loading",
	});
	writeCrumbs(crumbs);
}

/** After a load settled into ready; the entry stays as a resident crumb. */
export function markLoadReady(
	family: ModelFamily,
	variant: string | null,
	bytes?: number,
): void {
	const crumbs = readCrumbs();
	const idx = crumbs.findIndex(
		(c) => crumbKey(c.family, c.variant) === crumbKey(family, variant),
	);
	if (idx === -1) {
		crumbs.push({
			family,
			variant,
			bytes: bytes ?? 0,
			startedAt: Date.now(),
			phase: "ready",
		});
	} else {
		crumbs[idx] = {
			...crumbs[idx],
			phase: "ready",
			bytes: bytes ?? crumbs[idx].bytes,
		};
	}
	writeCrumbs(crumbs);
}

/** After an unload or a failed load. */
export function markUnloaded(
	family: ModelFamily,
	variant: string | null,
): void {
	writeCrumbs(
		readCrumbs().filter(
			(c) => crumbKey(c.family, c.variant) !== crumbKey(family, variant),
		),
	);
}

/** Call from a `pagehide` listener: the page is leaving on purpose. */
export function markPagehide(): void {
	const store = session();
	if (!store) return;
	try {
		store.setItem(PAGEHIDE_KEY, String(Date.now()));
	} catch {
		/* best effort */
	}
}

function readPagehide(): number | null {
	const store = session();
	if (!store) return null;
	try {
		const raw = store.getItem(PAGEHIDE_KEY);
		const n = raw ? Number(raw) : Number.NaN;
		return Number.isFinite(n) ? n : null;
	} catch {
		return null;
	}
}

function navigationType(): string | null {
	try {
		if (typeof performance === "undefined") return null;
		const entries = performance.getEntriesByType(
			"navigation",
		) as PerformanceNavigationTiming[];
		return entries[0]?.type ?? null;
	} catch {
		return null;
	}
}

/**
 * Once per boot. Reads and clears the breadcrumbs so the next boot starts
 * clean; the caller records the result and blocks the suspect.
 */
export function assessCrashOnBoot(): CrashAssessment {
	const result = assessCrash({
		crumbs: readCrumbs(),
		pagehideAt: readPagehide(),
		navigationType: navigationType(),
	});
	writeCrumbs([]);
	const store = session();
	if (store) {
		try {
			store.removeItem(PAGEHIDE_KEY);
		} catch {
			/* best effort */
		}
	}
	return result;
}

// ─── Blocked list ────────────────────────────────────────────────────────────

type BlockedMap = Record<string, number>;

function readBlocked(): BlockedMap {
	const store = local();
	if (!store) return {};
	try {
		const raw = store.getItem(BLOCKED_KEY);
		const parsed = raw ? JSON.parse(raw) : {};
		return parsed && typeof parsed === "object" ? (parsed as BlockedMap) : {};
	} catch {
		return {};
	}
}

function writeBlocked(map: BlockedMap): void {
	const store = local();
	if (!store) return;
	try {
		store.setItem(BLOCKED_KEY, JSON.stringify(map));
	} catch {
		/* best effort */
	}
}

/** Pure: the map after expired entries are dropped. */
export function pruneBlocked(map: BlockedMap, now: number): BlockedMap {
	const out: BlockedMap = {};
	for (const [key, until] of Object.entries(map)) {
		if (typeof until === "number" && until > now) out[key] = until;
	}
	return out;
}

export function blockFamily(
	family: ModelFamily,
	variant: string | null,
	cooldownMs: number = BLOCK_COOLDOWN_MS,
	now: number = Date.now(),
): void {
	const map = pruneBlocked(readBlocked(), now);
	map[crumbKey(family, variant)] = now + cooldownMs;
	writeBlocked(map);
}

/** When this family+variant is blocked, the epoch ms the block lifts; otherwise null. */
export function blockedUntil(
	family: ModelFamily,
	variant: string | null,
	now: number = Date.now(),
): number | null {
	const map = pruneBlocked(readBlocked(), now);
	const until = map[crumbKey(family, variant)];
	return typeof until === "number" && until > now ? until : null;
}

export function isBlocked(
	family: ModelFamily,
	variant: string | null,
	now: number = Date.now(),
): boolean {
	return blockedUntil(family, variant, now) !== null;
}

export function unblockFamily(
	family: ModelFamily,
	variant: string | null,
): void {
	const map = readBlocked();
	delete map[crumbKey(family, variant)];
	writeBlocked(map);
}

export function listBlocked(
	now: number = Date.now(),
): Array<{ family: string; variant: string | null; until: number }> {
	return Object.entries(pruneBlocked(readBlocked(), now)).map(
		([key, until]) => {
			const idx = key.indexOf(":");
			const family = idx === -1 ? key : key.slice(0, idx);
			const variant = idx === -1 ? null : key.slice(idx + 1) || null;
			return { family, variant, until };
		},
	);
}
