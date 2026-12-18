/**
 * PLUGGABLE SEAM: training and community sources (index: docs/PLUGGABLE-SEAMS.md)
 *
 * Where training and community come from: a registry of sources both the server and the page read. Pure and
 * browser-safe.
 *
 * Two are built in: `site` (this site's own courses and boards, /api/training
 * and /api/community) and `action-editor` (actioneditor.com's, through this
 * site's server at /api/ae/<same path>, lib/learn/link.ts). An owner can allow
 * more REMOTE sites that answer the same routes: each is `remote:<host>`,
 * reached through /api/ae/@<host>/<same path> with the same fixed list of
 * routes and its own account link.
 *
 * A source's items carry its id in `source`; this site's own carry none, as
 * they always have.
 *
 * What plugs in: a source of courses and boards. Two ways, and no other:
 * - a site's owner allows a remote site as data: its `https://host` origin in
 *   the `learnRemotes` site setting (lib/site/settings.ts; set at /admin →
 *   Community through app/api/community/admin/route.ts). No code changes. It
 *   becomes `remote:<host>`, at most MAX_EXTRA_LEARN_REMOTES of them;
 * - built-in code adds a LearnSourceDef to BUILT_IN_LEARN_SOURCES.
 * No plugin and no pack adds a source. (A course pack, lib/training/pack.ts,
 * adds courses to this site's own source.)
 *
 * To add a remote: the owner saves the origin; `normalizeLearnRemote` must
 * accept it (https, a public DNS name, no port, path or query). The remote
 * must answer the routes in ROUTES (lib/learn/types.ts) under its /api, the
 * OAuth routes the account link uses (lib/learn/link.ts) and `/unlock` (the
 * whole contract: docs/developers/training-and-community.md).
 * To add a built-in source: its def here, with `capabilities` saying what it
 * offers, and a server route behind its `apiBase`.
 *
 * Keep in step:
 * - ROUTES in lib/learn/types.ts, the only paths passed on to any remote,
 *   with `learnPathOffered` here when a capability should gate a new one;
 * - the proxy, app/api/ae/[...path]/route.ts (`targetFor` picks the source
 *   from the path) and Action Editor's own link routes, app/api/ae/link/;
 * - lib/learn/remote-link.ts, the link and pay steps of a `remote:<host>`
 *   source (the same steps as Action Editor's own routes);
 * - lib/learn/link.ts, which keeps one client registration per remote and
 *   one sealed link per member and remote;
 * - the two stores that read the registry,
 *   packages/actioneditor-editor/training/training-store.ts and
 *   community/community-store.ts.
 *
 * Do not: fetch /api/training, /api/ae/… or a remote's address from a
 * component; ask `learnApiBase(source)` (lib/learn/types.ts) or
 * `learnLinkBase(source)`. Do not take a base, an origin or `moderate` from
 * an answer: `parseLearnSourceInfos` rebuilds them from the id. Do not write
 * a host name into code to allow it.
 *
 * Not on the seam yet (ids still tested by hand, keep in step with the defs):
 * `learnSourceApiBase`, `isRemoteLearnSource`, `learnSourceName` and
 * `parseLearnSourceInfos` below know `action-editor` and the `remote:`
 * prefix and nothing else, so a third built-in source would read as this
 * site's until they learn it.
 *
 * Paying: a product of any remote is paid for on that remote, in the link
 * popup (`<link base>/start?product=access_<id>`). The server sends the
 * member on to `<remote origin>/unlock?product=…` once linked
 * (`remoteUnlockUrl`, lib/learn/link.ts; lib/learn/remote-link.ts for
 * `remote:<host>`). What was bought is held by the member's account THERE and
 * read through their link with that remote; nothing about it is kept here.
 *
 * Names: `learnSourceName(source)` below names a source for a label (the
 * rail's "{title} ({source})"); a remote is named by its host.
 *
 * Not pluggable yet:
 * - the other remotes are learned from Action Editor's list answer
 *   (`sources`, added by the proxy), not asked for on their own;
 * - a remote is never moderated from here, and it is named by its host name,
 *   not by a name it reports;
 * - the owner's referral code (`actionEditorReferralCode`) goes to Action
 *   Editor's checkout only: no other remote is sent one.
 *
 * Tests: test/learn-sources.test.ts, test/learn-remotes-setting.test.ts,
 * test/learn-link.test.ts, test/learn-remote-unlock.test.ts.
 */

/** Where Action Editor's training and community live. */
import { PROJECT_HOME } from "../site/project-home";
export const DEFAULT_LEARN_REMOTE = PROJECT_HOME;

/** This site's own courses and boards. Their items carry no `source`. */
export const SITE_SOURCE = "site" as const;
/** A course or board from Action Editor rather than this site. */
export const ACTION_EDITOR_SOURCE = "action-editor" as const;
/** A course or board from another site the owner allowed: `remote:<host>`. */
export type RemoteLearnSourceId = `remote:${string}`;

export type LearnSourceId = typeof SITE_SOURCE | typeof ACTION_EDITOR_SOURCE | RemoteLearnSourceId;
/** What an item's `source` holds (absent: this site's). */
export type LearnSource = LearnSourceId;

export interface LearnCapabilities {
	/** It has courses. */
	training: boolean;
	/** It has boards. */
	community: boolean;
	/** Threads and replies can be written to it from this site. */
	post: boolean;
	/** This site's owners moderate it (never true for a remote: owners here are not owners there). */
	moderate: boolean;
	/** Finished lessons are kept on the account there. */
	progress: boolean;
}

/** The site settings a source's `enabled` reads (lib/site/settings.ts). */
export interface LearnSourceSettings {
	actionEditorSource: boolean;
}

/** What `enabled` knows about this install. */
export interface LearnSourceEnv {
	/** This site's own origin. */
	siteOrigin: string;
	/** Action Editor's origin (`learnRemote()`; DEFAULT_LEARN_REMOTE when absent). */
	remote?: string;
}

export interface LearnSourceDef {
	id: LearnSourceId;
	label: string;
	kind: "local" | "remote";
	/** The base the page calls: `<apiBase>/training`, `<apiBase>/community/…`. */
	apiBase: string;
	/** A remote source's origin (`https://host`); absent for `site` and for Action Editor (lib/learn/link.ts `learnRemote()`). */
	origin?: string;
	/** When its list cannot be read the whole section fails; any other source just shows nothing. */
	required: boolean;
	enabled: (settings: LearnSourceSettings, env: LearnSourceEnv) => boolean;
	capabilities: LearnCapabilities;
}

/** A source as a page is told about it. */
export interface LearnSourceInfo {
	id: LearnSourceId;
	label: string;
	kind: "local" | "remote";
	apiBase: string;
	capabilities: LearnCapabilities;
}

/** Whether two origins are the same site (www. or not). */
export function isLearnRemote(siteOrigin: string, remote: string = DEFAULT_LEARN_REMOTE): boolean {
	try {
		const a = new URL(siteOrigin).hostname.replace(/^www\./, "");
		const b = new URL(remote).hostname.replace(/^www\./, "");
		return a === b;
	} catch {
		return false;
	}
}

const REMOTE_CAPABILITIES: LearnCapabilities = { training: true, community: true, post: true, moderate: false, progress: true };

export const SITE_LEARN_SOURCE: LearnSourceDef = {
	id: SITE_SOURCE,
	label: "This site",
	kind: "local",
	apiBase: "/api",
	required: true,
	enabled: () => true,
	capabilities: { training: true, community: true, post: true, moderate: true, progress: true },
};

export const ACTION_EDITOR_LEARN_SOURCE: LearnSourceDef = {
	id: ACTION_EDITOR_SOURCE,
	label: "Action Editor",
	kind: "remote",
	apiBase: "/api/ae",
	required: false,
	// On unless the owner turned it off, and never on Action Editor itself (it shows its own courses once, not twice).
	enabled: (settings, env) => settings.actionEditorSource && !isLearnRemote(env.siteOrigin, env.remote ?? DEFAULT_LEARN_REMOTE),
	capabilities: REMOTE_CAPABILITIES,
};

/** The sources every install has, in the order their squares show. */
export const BUILT_IN_LEARN_SOURCES: readonly LearnSourceDef[] = [SITE_LEARN_SOURCE, ACTION_EDITOR_LEARN_SOURCE];

/** How many more remote sites one install shows. */
export const MAX_EXTRA_LEARN_REMOTES = 8;

/** A host name as it is written in a source id and in /api/ae/@<host>. */
const HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/;
const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home", ".corp", ".test", ".invalid", ".example"];

/** Whether `host` is a public-looking DNS name: no IP address, no port, no local name. Reads the text only. */
export function isLearnRemoteHost(host: string): boolean {
	return HOST.test(host) && !LOCAL_SUFFIXES.some((s) => host.endsWith(s));
}

/**
 * An allowed remote as `https://host`, or null when it is not one: https only,
 * a DNS name (no IP address, no local name), no port, user name, path or query.
 * What the name resolves to is checked when a request is sent (lib/learn/link.ts).
 */
export function normalizeLearnRemote(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		return null;
	}
	if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
	if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) return null;
	const host = url.hostname.toLowerCase();
	return isLearnRemoteHost(host) ? `https://${host}` : null;
}

/** The id of the remote source at `origin` (a normalizeLearnRemote answer). */
export function remoteLearnSourceId(origin: string): RemoteLearnSourceId {
	return `remote:${new URL(origin).hostname}`;
}

/** The host of a `remote:<host>` id, or null for any other id (or a host that is not a public name). */
export function remoteLearnSourceHost(id: string | null | undefined): string | null {
	if (!id?.startsWith("remote:")) return null;
	const host = id.slice("remote:".length);
	return isLearnRemoteHost(host) ? host : null;
}

/** The source for one allowed remote origin, or null when the origin is refused. */
export function remoteLearnSource(rawOrigin: unknown): LearnSourceDef | null {
	const origin = normalizeLearnRemote(rawOrigin);
	if (!origin) return null;
	const host = new URL(origin).hostname;
	return {
		id: `remote:${host}`,
		label: host.replace(/^www\./, ""),
		kind: "remote",
		apiBase: `/api/ae/@${host}`,
		origin,
		required: false,
		// Never this site itself, and never Action Editor a second time.
		enabled: (_settings, env) => !isLearnRemote(env.siteOrigin, origin) && !isLearnRemote(origin, env.remote ?? DEFAULT_LEARN_REMOTE),
		capabilities: REMOTE_CAPABILITIES,
	};
}

/** Every source: the built-in ones, then the allowed remotes (refused and repeated ones dropped). */
export function learnSources(extraRemotes: readonly unknown[] = []): LearnSourceDef[] {
	const out: LearnSourceDef[] = [...BUILT_IN_LEARN_SOURCES];
	for (const raw of extraRemotes) {
		if (out.length >= BUILT_IN_LEARN_SOURCES.length + MAX_EXTRA_LEARN_REMOTES) break;
		const source = remoteLearnSource(raw);
		if (source && !out.some((s) => s.id === source.id)) out.push(source);
	}
	return out;
}

/** The sources this install shows. */
export function enabledLearnSources(settings: LearnSourceSettings, env: LearnSourceEnv, extraRemotes: readonly unknown[] = []): LearnSourceDef[] {
	return learnSources(extraRemotes).filter((s) => s.enabled(settings, env));
}

export function findLearnSource(id: string | null | undefined, extraRemotes: readonly unknown[] = []): LearnSourceDef | undefined {
	const wanted = id ?? SITE_SOURCE;
	return learnSources(extraRemotes).find((s) => s.id === wanted);
}

/**
 * The base the page calls for an item's routes, from its `source` alone:
 * `/api` for this site's, `/api/ae` for Action Editor's, `/api/ae/@<host>` for
 * another remote's. An id that is none of them reads as this site's.
 */
export function learnSourceApiBase(source: string | null | undefined): string {
	// Not on the seam yet: the two remote shapes are tested by hand here, keep in step with BUILT_IN_LEARN_SOURCES and `remoteLearnSource`.
	if (source === ACTION_EDITOR_SOURCE) return ACTION_EDITOR_LEARN_SOURCE.apiBase;
	const host = remoteLearnSourceHost(source);
	return host ? `/api/ae/@${host}` : SITE_LEARN_SOURCE.apiBase;
}

/** Whether an item is another site's: read and written as the member's linked account there. */
export function isRemoteLearnSource(source: string | null | undefined): boolean {
	return source === ACTION_EDITOR_SOURCE || remoteLearnSourceHost(source) !== null;
}

/**
 * What a remote source is called in a label: Action Editor's label, another
 * remote's host (without `www.`). Null for this site's own and for an id that
 * is no source. The id alone decides: nothing an answer says is shown.
 */
export function learnSourceName(source: string | null | undefined): string | null {
	// Not on the seam yet: the two remote shapes are tested by hand, as in `learnSourceApiBase`.
	if (source === ACTION_EDITOR_SOURCE) return ACTION_EDITOR_LEARN_SOURCE.label;
	const host = remoteLearnSourceHost(source);
	return host ? host.replace(/^www\./, "") : null;
}

/** Where a remote source's account link is read, started and ended (`GET`/`DELETE <base>`, `<base>/start`). */
export function learnLinkBase(source: string | null | undefined): string | null {
	return isRemoteLearnSource(source) ? `${learnSourceApiBase(source)}/link` : null;
}

export function learnSourceInfo(source: LearnSourceDef): LearnSourceInfo {
	return { id: source.id, label: source.label, kind: source.kind, apiBase: source.apiBase, capabilities: { ...source.capabilities } };
}

/**
 * The extra sources a list answer names (`sources`), as the page may use them:
 * `remote:<host>` ids only, and the base is worked out here from the id, never
 * taken from the answer.
 */
export function parseLearnSourceInfos(raw: unknown): LearnSourceInfo[] {
	if (!Array.isArray(raw)) return [];
	const out: LearnSourceInfo[] = [];
	for (const item of raw) {
		if (out.length >= MAX_EXTRA_LEARN_REMOTES) break;
		if (!item || typeof item !== "object") continue;
		const o = item as Record<string, unknown>;
		const host = typeof o.id === "string" ? remoteLearnSourceHost(o.id) : null;
		if (!host || out.some((s) => s.id === o.id)) continue;
		const caps = (o.capabilities && typeof o.capabilities === "object" ? o.capabilities : {}) as Record<string, unknown>;
		out.push({
			id: `remote:${host}`,
			label: typeof o.label === "string" && o.label.trim() ? o.label.trim().slice(0, 80) : host,
			kind: "remote",
			apiBase: `/api/ae/@${host}`,
			capabilities: {
				training: caps.training !== false,
				community: caps.community !== false,
				post: caps.post !== false,
				moderate: false,
				progress: caps.progress !== false,
			},
		});
	}
	return out;
}

/** Whether a proxied route is one this source offers (its capabilities). `path` is the part after the base, e.g. `community/boards/<id>`. */
export function learnPathOffered(capabilities: LearnCapabilities, method: string, path: string): boolean {
	const write = !["GET", "HEAD"].includes(method.toUpperCase());
	if (path === "training/progress") return capabilities.training && capabilities.progress;
	if (path === "training" || path.startsWith("training/")) return capabilities.training;
	if (path === "community" || path.startsWith("community/")) return capabilities.community && (!write || capabilities.post);
	return true;
}

// --- Reading every source's list (the rail's Training and Community stores) ---

export type LearnListKind = "courses" | "boards";

/** One source's answer to "your courses" or "your boards". */
export interface LearnSourceAnswer<T> {
	source: LearnSourceId;
	/** False when the source could not be read: it then counts as empty. */
	ok: boolean;
	items: T[];
	signedIn: boolean;
	owner: boolean;
	/** A remote source: the member linked their account there. */
	linked: boolean;
	/** More sources this answer names (the built-in proxy lists the allowed remotes). */
	more: LearnSourceInfo[];
}

export interface LearnLists<T> {
	/** Every source's items, in source order; each remote one carries its `source`. */
	items: T[];
	/** Signed in to this site. */
	signedIn: boolean;
	/** An owner of this site. */
	owner: boolean;
	/** Per remote source id: whether the member linked their account there. */
	linked: Record<string, boolean>;
	/** Sources named by the answers that were not asked yet. */
	more: LearnSourceInfo[];
	answers: LearnSourceAnswer<T>[];
}

type FetchLike = (url: string, init: { credentials: "same-origin" }) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export interface LearnListOptions {
	fetch?: FetchLike;
	/** The message when a required source answers an error without one of its own. */
	failMessage?: (status: number) => string;
}

type AskedSource = Pick<LearnSourceDef, "id" | "apiBase"> & { required?: boolean };

/**
 * Asks one source for its list. A required source that cannot be read throws
 * (its own `error`, else `failMessage`); any other answers `ok: false` with
 * nothing in it, whatever went wrong.
 */
export async function fetchLearnSource<T extends object>(source: AskedSource, kind: LearnListKind, opts: LearnListOptions = {}): Promise<LearnSourceAnswer<T>> {
	const doFetch = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
	const url = `${source.apiBase}/${kind === "courses" ? "training" : "community"}`;
	const empty: LearnSourceAnswer<T> = { source: source.id, ok: false, items: [], signedIn: false, owner: false, linked: false, more: [] };
	const asked = doFetch(url, { credentials: "same-origin" });
	const res = source.required ? await asked : await asked.catch(() => null);
	if (!res) return empty;
	if (!source.required && !res.ok) return empty;
	const raw = await res.json().catch(() => ({}));
	const data = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
	if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : (opts.failMessage?.(res.status) ?? `This could not be read (${res.status}).`));
	const list = Array.isArray(data[kind]) ? (data[kind] as unknown[]) : [];
	const remote = source.id !== SITE_SOURCE;
	const items = list
		.filter((i): i is T => !!i && typeof i === "object")
		// This site's items carry no source; every other source's carry its id, whatever the answer said.
		.map((i) => (remote ? ({ ...i, source: source.id } as T) : i));
	return {
		source: source.id,
		ok: true,
		items,
		signedIn: data.signedIn === true,
		owner: data.owner === true,
		linked: remote && data.linked === true,
		more: remote ? parseLearnSourceInfos(data.sources) : [],
	};
}

/** Puts the sources' answers together, in the order given. */
export function mergeLearnAnswers<T>(answers: readonly LearnSourceAnswer<T>[]): LearnLists<T> {
	const site = answers.find((a) => a.source === SITE_SOURCE);
	const linked: Record<string, boolean> = {};
	const more: LearnSourceInfo[] = [];
	for (const a of answers) {
		if (a.source !== SITE_SOURCE) linked[a.source] = a.linked;
		for (const m of a.more) {
			if (!answers.some((x) => x.source === m.id) && !more.some((x) => x.id === m.id)) more.push(m);
		}
	}
	return {
		items: answers.flatMap((a) => a.items),
		// Signed in and owner are this site's alone: no other source can grant them.
		signedIn: site?.signedIn === true,
		owner: site?.owner === true,
		linked,
		more,
		answers: [...answers],
	};
}

/**
 * Asks every source at once and merges the answers. One source failing never
 * blanks another, except a required one (this site's own), whose failure is
 * thrown as it always was.
 */
export async function loadLearnLists<T extends object>(sources: readonly AskedSource[], kind: LearnListKind, opts: LearnListOptions = {}): Promise<LearnLists<T>> {
	return mergeLearnAnswers(await Promise.all(sources.map((s) => fetchLearnSource<T>(s, kind, opts))));
}
