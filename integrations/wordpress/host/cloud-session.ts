/**
 * The WordPress site session in the editor a WordPress site opened
 * (/host/editor). The contract with the plugin is in ./host-session.ts.
 *
 * A launch whose address carries `launch=<site-signed token>` is posted once
 * to POST /api/hosts/launch. The answer says the tier ("free" | "site" |
 * "own"), who pays, and (for a signed-in WordPress user) a `sessionToken`.
 * That token is kept in memory and in this tab's sessionStorage (a reload
 * reuses it until `sessionExpiresAt`; the launch token itself is single use)
 * and is sent in the session header to the routes in
 * integrations/hosts/cloud-routes.ts, and to nothing else: never another origin,
 * never another path, never without a session. A 401 from one of those routes
 * asks the site for a fresh launch token once and retries.
 *
 * Without `launch` (today's plugin), nothing here runs: no call to
 * /api/hosts/*, the free tier, the editor exactly as before.
 *
 * Browser module state, like ./host-session.ts: one tab, one site.
 */

import { acceptsHostSession, HOST_SESSION_HEADER_NAME } from "@/integrations/hosts/browser";
import type { WpCloudTier, WpLaunch, WpSiteClient } from "./site-client";

export const WP_LAUNCH_PATH = "/api/hosts/launch";
export const WP_SESSION_PATH = "/api/hosts/session";
export const WP_DEFAULT_SESSION_HEADER = HOST_SESSION_HEADER_NAME;
// Renamed with the host-neutral launch answer (2026-12-09): an older kept answer is not read.
const STORE_KEY = "ec.host.cloud";
/** A stored session this close to its end is not reused: a fresh launch is cheaper than a 401 mid-call. */
const EXPIRY_MARGIN_MS = 60_000;

/** POST /api/hosts/launch, 200 (integrations/hosts/launch.ts handleHostLaunch). */
export interface WpLaunchAnswer {
	hostAppId: string;
	connectionId: string;
	/** The site's address (the connection's external id). */
	externalId: string;
	tier: WpCloudTier;
	requestedTier: WpCloudTier;
	hostUser: { id: string; role: string; caps: string[] };
	linked: boolean;
	payer: "site_owner" | "linked_user" | null;
	session: boolean;
	sessionToken?: string;
	sessionHeader?: string;
	/** Epoch ms. */
	sessionExpiresAt?: number;
	/**
	 * Whether own-account linking is allowed: the site's account mode allows
	 * it, the user is signed in, and the site is verified.
	 */
	linkAllowed?: boolean;
	/**
	 * Whether the site proved it holds its key at its address. False: personal
	 * accounts cannot be linked (`linkAllowed` is false too). Absent from older answers.
	 */
	verified?: boolean;
	accountMode?: string;
	/** The linked Action Editor account's email. Not in the launch answer today; shown when present. */
	accountEmail?: string;
}

export interface WpCloudState {
	/** False: no `launch` was given (or it failed); the free tier, nothing sent anywhere. */
	active: boolean;
	tier: WpCloudTier;
	payer: WpLaunchAnswer["payer"];
	linked: boolean;
	hostUser: WpLaunchAnswer["hostUser"] | null;
	/** Role's monthly allowance on the site account (GET /api/hosts/session); null when none applies or unknown. */
	monthlyCap: number | null;
	creditsRemaining: number | null;
	/** Whether to offer "Use my Action Editor account": a signed-in WordPress user, not on their own account, and the site does not refuse it. */
	canLink: boolean;
	hasSession: boolean;
	/** The linked account's email, when the server says it. */
	accountEmail: string | null;
	/** False when Action Editor could not confirm the site (no personal accounts); null when the answer did not say. */
	verified: boolean | null;
}

const FREE: WpCloudState = {
	active: false,
	tier: "free",
	payer: null,
	linked: false,
	hostUser: null,
	monthlyCap: null,
	creditsRemaining: null,
	canLink: false,
	hasSession: false,
	accountEmail: null,
	verified: null,
};

const TIERS = new Set<WpCloudTier>(["free", "site", "own"]);

/** The launch answer, or null when the body is not one. */
export function parseLaunchAnswer(body: unknown): WpLaunchAnswer | null {
	if (!body || typeof body !== "object") return null;
	const b = body as Record<string, unknown>;
	// The answer is host-neutral (integrations/hosts/launch.ts): a connection is this site, its
	// external id the site's address, its host user the WordPress user.
	if (typeof b.connectionId !== "string" || !TIERS.has(b.tier as WpCloudTier)) return null;
	const user = (b.hostUser ?? {}) as Record<string, unknown>;
	const answer: WpLaunchAnswer = {
		hostAppId: typeof b.hostAppId === "string" ? b.hostAppId : "wordpress",
		connectionId: b.connectionId,
		externalId: typeof b.externalId === "string" ? b.externalId : "",
		tier: b.tier as WpCloudTier,
		requestedTier: TIERS.has(b.requestedTier as WpCloudTier) ? (b.requestedTier as WpCloudTier) : (b.tier as WpCloudTier),
		hostUser: {
			id: typeof user.id === "string" ? user.id : "0",
			role: typeof user.role === "string" ? user.role : "",
			caps: Array.isArray(user.caps) ? user.caps.filter((c): c is string => typeof c === "string") : [],
		},
		linked: b.linked === true,
		payer: b.payer === "site_owner" || b.payer === "linked_user" ? b.payer : null,
		session: b.session === true,
	};
	if (typeof b.sessionToken === "string" && b.sessionToken) {
		answer.sessionToken = b.sessionToken;
		answer.sessionHeader =
			typeof b.sessionHeader === "string" && /^[A-Za-z0-9-]+$/.test(b.sessionHeader)
				? b.sessionHeader
				: WP_DEFAULT_SESSION_HEADER;
		if (typeof b.sessionExpiresAt === "number") answer.sessionExpiresAt = b.sessionExpiresAt;
	}
	if (typeof b.linkAllowed === "boolean") answer.linkAllowed = b.linkAllowed;
	if (typeof b.verified === "boolean") answer.verified = b.verified;
	if (typeof b.accountMode === "string") answer.accountMode = b.accountMode;
	if (typeof b.accountEmail === "string" && b.accountEmail) answer.accountEmail = b.accountEmail;
	return answer;
}

/** Whether a launch answer may be reused at `nowMs` (a visitor's, with no session, always may). */
export function launchAnswerUsable(answer: WpLaunchAnswer, nowMs: number): boolean {
	if (!answer.sessionToken) return true;
	return typeof answer.sessionExpiresAt === "number" && answer.sessionExpiresAt - EXPIRY_MARGIN_MS > nowMs;
}

export function stateFromAnswer(answer: WpLaunchAnswer, credits?: { monthlyCap: number | null; creditsRemaining: number | null }): WpCloudState {
	const signedIn = answer.hostUser.id !== "0";
	const modeRefuses = answer.linkAllowed === false || answer.accountMode === "site" || answer.verified === false;
	return {
		active: true,
		tier: answer.tier,
		payer: answer.payer,
		linked: answer.linked,
		hostUser: answer.hostUser,
		monthlyCap: credits?.monthlyCap ?? null,
		creditsRemaining: credits?.creditsRemaining ?? null,
		canLink: signedIn && !!answer.sessionToken && answer.tier !== "own" && !modeRefuses,
		hasSession: !!answer.sessionToken,
		accountEmail: answer.tier === "own" ? (answer.accountEmail ?? null) : null,
		verified: typeof answer.verified === "boolean" ? answer.verified : null,
	};
}

function requestUrl(input: RequestInfo | URL): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.href;
	return input.url;
}

/** The same-origin path a request goes to, or null for another origin or an unreadable address. */
export function sameOriginPath(input: RequestInfo | URL, origin: string): string | null {
	try {
		const url = new URL(requestUrl(input), origin);
		return url.origin === origin ? url.pathname : null;
	} catch {
		return null;
	}
}

/** Whether this request may carry the session: same origin, on the allow-list, and a session exists. */
export function shouldAttachSession(input: RequestInfo | URL, origin: string, sessionToken: string | null | undefined): boolean {
	if (!sessionToken) return false;
	const path = sameOriginPath(input, origin);
	return path !== null && acceptsHostSession(path);
}

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface StoredCloud {
	rest: string;
	answer: WpLaunchAnswer;
}

export interface WpCloudDeps {
	/** Same-origin calls (the launch, the session summary, and retries). */
	fetch: Fetch;
	origin: string;
	/** The site's REST base: what a stored session is bound to. */
	rest: string;
	/** POST {rest}/launch-token on the site; null when the site has no such route. */
	launchToken: (opts: { tier?: WpCloudTier }) => Promise<string | null>;
	storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
	now?: () => number;
}

/**
 * One tab's WordPress cloud session. Pure apart from the injected fetch,
 * storage and site client, so the rules are tested without a browser.
 */
export function createWpCloud(deps: WpCloudDeps) {
	const now = deps.now ?? Date.now;
	let answer: WpLaunchAnswer | null = null;
	let state: WpCloudState = FREE;
	/** Cloud mode: a launch was given in the address, or a stored one for this site exists. */
	let active = false;
	let refreshing: Promise<boolean> | null = null;
	const listeners = new Set<() => void>();

	function emit(next: WpCloudState) {
		state = next;
		for (const cb of listeners) cb();
	}

	function save() {
		try {
			if (answer) deps.storage?.setItem(STORE_KEY, JSON.stringify({ rest: deps.rest, answer } satisfies StoredCloud));
			else deps.storage?.removeItem(STORE_KEY);
		} catch {
			// Storage refused: the session lasts until a reload.
		}
	}

	function stored(): WpLaunchAnswer | null {
		try {
			const raw = deps.storage?.getItem(STORE_KEY);
			if (!raw) return null;
			const kept = JSON.parse(raw) as Partial<StoredCloud>;
			if (kept.rest !== deps.rest) return null;
			return parseLaunchAnswer(kept.answer);
		} catch {
			return null;
		}
	}

	function off() {
		active = false;
		answer = null;
		save();
		emit(FREE);
	}

	function sessionHeader(): string {
		return answer?.sessionHeader ?? WP_DEFAULT_SESSION_HEADER;
	}

	/** POST the launch token; true when it was accepted. */
	async function launch(token: string): Promise<boolean> {
		let res: Response;
		try {
			res = await deps.fetch(WP_LAUNCH_PATH, {
				method: "POST",
				credentials: "same-origin",
				// Background: if anything stops it, no prompt opens for a call nobody clicked.
				headers: { "Content-Type": "application/json", "x-ec-background": "1" },
				body: JSON.stringify({ token }),
			});
		} catch {
			return false;
		}
		const next = res.ok ? parseLaunchAnswer(await res.json().catch(() => null)) : null;
		if (!next) return false;
		answer = next;
		save();
		emit(stateFromAnswer(next));
		void loadCredits();
		return true;
	}

	/** GET /api/hosts/session for the role's credit; the chip works without it. */
	async function loadCredits(): Promise<void> {
		if (!answer?.sessionToken) return;
		const was = answer;
		try {
			const res = await cloudFetch(WP_SESSION_PATH, { headers: { "x-ec-background": "1" } }, deps.fetch);
			if (!res.ok || answer !== was) return;
			const body = (await res.json()) as { monthlyCap?: unknown; creditsRemaining?: unknown };
			emit(
				stateFromAnswer(was, {
					monthlyCap: typeof body.monthlyCap === "number" ? body.monthlyCap : null,
					creditsRemaining: typeof body.creditsRemaining === "number" ? body.creditsRemaining : null,
				}),
			);
		} catch {
			// The chip shows the tier without the count.
		}
	}

	/** Ask the site for a fresh launch token and launch with it. One at a time. */
	function refresh(opts: { tier?: WpCloudTier } = {}): Promise<boolean> {
		if (!active) return Promise.resolve(false);
		refreshing ??= (async () => {
			let token: string | null = null;
			try {
				token = await deps.launchToken(opts);
			} catch {
				token = null;
			}
			if (!token) {
				// No route on the site (404) or the site said no: keep what works, drop an ended session.
				if (!answer || !launchAnswerUsable(answer, now())) off();
				return false;
			}
			return launch(token);
		})().finally(() => {
			refreshing = null;
		});
		return refreshing;
	}

	/**
	 * Start for one launch. `launchToken` is the address's (fresh, single use);
	 * without it a stored session for this site is reused while it lasts, and a
	 * fresh launch token is asked for once it has ended.
	 */
	async function start(launchToken: string | undefined): Promise<WpCloudState> {
		if (launchToken) {
			active = true;
			if (!(await launch(launchToken))) off();
			return state;
		}
		const kept = stored();
		if (!kept) return state;
		active = true;
		if (launchAnswerUsable(kept, now())) {
			answer = kept;
			emit(stateFromAnswer(kept));
			void loadCredits();
			return state;
		}
		answer = kept;
		if (!(await refresh())) off();
		return state;
	}

	/**
	 * fetch with the session header on allowed same-origin paths only, and one
	 * fresh launch after a 401. Any session header a caller put on another
	 * request is taken off.
	 */
	async function cloudFetch(input: RequestInfo | URL, init: RequestInit | undefined, base: Fetch): Promise<Response> {
		const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
		headers.delete(sessionHeader());
		headers.delete(WP_DEFAULT_SESSION_HEADER);
		const path = sameOriginPath(input, deps.origin);
		const token = answer?.sessionToken;
		if (!shouldAttachSession(input, deps.origin, token) || path === WP_LAUNCH_PATH) {
			return base(input, { ...init, headers });
		}
		headers.set(sessionHeader(), token as string);
		const res = await base(input, { ...init, headers });
		const replayable = !(input instanceof Request) && !(init?.body instanceof ReadableStream);
		if (res.status !== 401 || !replayable) return res;
		const sent = token;
		const ok = answer?.sessionToken !== sent || (await refresh());
		const fresh = answer?.sessionToken;
		if (!ok || !fresh || fresh === sent) return res;
		headers.set(sessionHeader(), fresh);
		return base(input, { ...init, headers });
	}

	/**
	 * For the guest fetch guard: the answer for a call it would block, or null
	 * to block it. Only the allowed paths pass, and only in cloud mode: the
	 * launch route bare, the rest with a session.
	 */
	function passThrough(input: RequestInfo | URL, init: RequestInit | undefined, base: Fetch): Promise<Response> | null {
		if (!active) return null;
		const path = sameOriginPath(input, deps.origin);
		if (path === null || !acceptsHostSession(path)) return null;
		if (path === WP_LAUNCH_PATH) return cloudFetch(input, init, base);
		if (!answer?.sessionToken) return null;
		return cloudFetch(input, init, base);
	}

	return {
		start,
		refresh,
		fetch: (input: RequestInfo | URL, init?: RequestInit) => cloudFetch(input, init, deps.fetch),
		passThrough,
		state: () => state,
		subscribe(cb: () => void) {
			listeners.add(cb);
			return () => listeners.delete(cb);
		},
		/** The session token, for tests and the link call. */
		sessionToken: () => answer?.sessionToken ?? null,
	};
}

export type WpCloud = ReturnType<typeof createWpCloud>;

// ── The tab's one instance ──────────────────────────────────────────────────

let cloud: WpCloud | null = null;
const tabListeners = new Set<() => void>();
let unsubscribe: (() => void) | null = null;

function notifyTab() {
	for (const cb of tabListeners) cb();
}

/** Set (or clear) the tab's WordPress cloud session. Called by the /host/editor page. */
export function setWpCloud(next: WpCloud | null): void {
	unsubscribe?.();
	unsubscribe = null;
	cloud = next;
	if (next) unsubscribe = next.subscribe(notifyTab);
	notifyTab();
}

export function getWpCloud(): WpCloud | null {
	return cloud;
}

/** For the UI: tier, payer, link state and credit. The free state when there is no WordPress cloud session. */
export function getWpCloudState(): WpCloudState {
	return cloud?.state() ?? FREE;
}

export function subscribeWpCloud(cb: () => void): () => void {
	tabListeners.add(cb);
	return () => tabListeners.delete(cb);
}

/** fetch that carries the WordPress site session to the allowed routes only. Plain fetch without one. */
export function wpCloudFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
	return cloud ? cloud.fetch(input, init) : fetch(input, init);
}

let started: { key: string; cloud: WpCloud; ready: Promise<WpCloudState> } | null = null;

/**
 * The cloud session for this launch, started once per launch even when the
 * page mounts twice (React's development double effect): the launch token is
 * single use. Calls go through window.fetch, so the fetch guard sees them.
 */
export function startWpCloudForLaunch(
	launch: WpLaunch,
	client: Pick<WpSiteClient, "launchToken">,
): { cloud: WpCloud; ready: Promise<WpCloudState> } {
	const key = `${launch.rest} ${launch.token} ${launch.launchToken ?? ""}`;
	if (started?.key === key) return started;
	let storage: Storage | null = null;
	try {
		storage = window.sessionStorage;
	} catch {
		storage = null;
	}
	const next = createWpCloud({
		fetch: (input, init) => window.fetch(input, init),
		origin: window.location.origin,
		rest: launch.rest,
		launchToken: (opts) => client.launchToken(opts),
		storage,
	});
	// Started on the next tick, so the caller can hand `passThrough` to the fetch guard first.
	started = { key, cloud: next, ready: Promise.resolve().then(() => next.start(launch.launchToken)) };
	return started;
}

/** Drop the stored session (a new launch from the site replaces it). */
export function clearStoredWpCloud(storage: Pick<Storage, "removeItem"> | null | undefined): void {
	try {
		storage?.removeItem(STORE_KEY);
	} catch {
		// Nothing kept.
	}
}

/** The account line the editor shows for a WordPress launch. */
export function wpTierLabel(
	state: Pick<WpCloudState, "tier" | "creditsRemaining"> & { accountEmail?: string | null },
	site: string,
): string {
	if (state.tier === "own") return state.accountEmail ? `Your Action Editor account (${state.accountEmail})` : "Your Action Editor account";
	if (state.tier === "site") {
		const credits =
			state.creditsRemaining === null
				? ""
				: ` · ${state.creditsRemaining} credit${state.creditsRemaining === 1 ? "" : "s"} left this month`;
		return `Site account (paid by ${site})${credits}`;
	}
	return "Free — runs in this browser";
}
