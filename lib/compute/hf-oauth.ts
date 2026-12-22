/**
 * "Connect Hugging Face" with OAuth and PKCE.
 *
 * Each site registers its own public Hugging Face OAuth app; its client id comes from the
 * site's manifest (`connections.huggingFace.clientId`). PKCE needs no client secret, so the tab
 * (or the desktop app's window) does the whole exchange with Hugging Face: nothing passes
 * through our server. The token is then kept on the account (sealed) or in the device vault,
 * as the person chose (D1).
 *
 * The sign-in runs in a popup that comes back to `/oauth/hf-callback.html` on this site, a
 * static page that hands the code to this window with postMessage.
 *
 * The pure half (addresses, challenge, token answers) is tested; the popup half is browser only.
 */

export const HF_AUTHORIZE_URL = "https://huggingface.co/oauth/authorize";
export const HF_TOKEN_URL = "https://huggingface.co/oauth/token";
export const HF_CALLBACK_PATH = "/oauth/hf-callback.html";

/** What a connection asks for. Repo access (to run work on the person's own Space) is asked for separately, when it is needed (D5). */
export const HF_BASE_SCOPES = ["openid", "profile", "inference-api", "jobs"] as const;
export const HF_SPACE_SCOPE = "contribute-repos";
/**
 * Read, change and restart the person's own repositories, Spaces they made themselves included: restarting
 * a Space was refused with read-repos + write-repos alone (2026-12-22), so manage-repos too. contribute-repos
 * reaches only what this app made, so a private Space made by hand stays out of sight and can't be woken
 * (own-cloud.ts). Asked for only from "Let Action Editor wake my private Space", and kept by later sign-ins.
 */
export const HF_WAKE_SCOPES = ["read-repos", "write-repos", "manage-repos"] as const;

/** A sign-in that may see and restart any of the person's Spaces. */
export function hfMayWakeAnySpace(scopes: readonly string[] | null | undefined): boolean {
	return HF_WAKE_SCOPES.every((s) => (scopes ?? []).includes(s));
}

/**
 * What a new sign-in asks for: the usual scopes, plus wake access when the sign-in it replaces had any of
 * it (one granted before manage-repos joined the set asks for the whole set again), or `wake`.
 */
export function hfSignInScopes(had?: readonly string[] | null, wake = false): string[] {
	const hadWake = HF_WAKE_SCOPES.some((s) => (had ?? []).includes(s));
	return [...HF_BASE_SCOPES, HF_SPACE_SCOPE, ...(wake || hadWake ? HF_WAKE_SCOPES : [])];
}

/** A token as Hugging Face hands it back. */
export interface HfTokens {
	accessToken: string;
	refreshToken: string | null;
	/** Milliseconds since 1970; null when Hugging Face did not say. */
	expiresAt: number | null;
	scopes: string[];
}

function base64url(bytes: Uint8Array): string {
	let s = "";
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A PKCE verifier: 64 random characters from the allowed set. */
export function makeVerifier(random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
	return base64url(random(48));
}

/** The S256 challenge for a verifier. */
export async function challengeFor(verifier: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	return base64url(new Uint8Array(digest));
}

/** The address the popup opens. */
export function hfAuthorizeUrl(opts: { clientId: string; origin: string; challenge: string; state: string; scopes?: readonly string[] }): string {
	const q = new URLSearchParams({
		client_id: opts.clientId,
		redirect_uri: `${opts.origin}${HF_CALLBACK_PATH}`,
		response_type: "code",
		scope: (opts.scopes ?? HF_BASE_SCOPES).join(" "),
		state: opts.state,
		code_challenge: opts.challenge,
		code_challenge_method: "S256",
	});
	return `${HF_AUTHORIZE_URL}?${q}`;
}

/** Hugging Face's token answer as {@link HfTokens}, or null when it holds no access token. */
export function readHfTokenAnswer(body: unknown, now = Date.now()): HfTokens | null {
	const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
	if (typeof b.access_token !== "string" || !b.access_token) return null;
	const expiresIn = Number(b.expires_in);
	return {
		accessToken: b.access_token,
		refreshToken: typeof b.refresh_token === "string" && b.refresh_token ? b.refresh_token : null,
		expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? now + expiresIn * 1000 : null,
		scopes: typeof b.scope === "string" ? b.scope.split(/\s+/).filter(Boolean) : [],
	};
}

type FetchLike = typeof fetch;

async function tokenRequest(form: Record<string, string>, fetchImpl: FetchLike): Promise<HfTokens> {
	const res = await fetchImpl(HF_TOKEN_URL, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams(form).toString(),
	});
	const body = await res.json().catch(() => null);
	const tokens = res.ok ? readHfTokenAnswer(body) : null;
	if (!tokens) {
		const said = body && typeof body === "object" ? String((body as Record<string, unknown>).error_description ?? (body as Record<string, unknown>).error ?? "") : "";
		throw new Error(`Hugging Face did not finish the sign-in${said ? `: ${said}` : ` (${res.status})`}.`);
	}
	return tokens;
}

/** The code from the popup, exchanged for tokens. */
export function exchangeHfCode(
	opts: { clientId: string; origin: string; code: string; verifier: string },
	fetchImpl: FetchLike = fetch,
): Promise<HfTokens> {
	return tokenRequest(
		{
			grant_type: "authorization_code",
			code: opts.code,
			redirect_uri: `${opts.origin}${HF_CALLBACK_PATH}`,
			client_id: opts.clientId,
			code_verifier: opts.verifier,
		},
		fetchImpl,
	);
}

/** A fresh access token from a refresh token (account tokens on the server, device tokens in the tab). */
export function refreshHfToken(opts: { clientId: string; refreshToken: string }, fetchImpl: FetchLike = fetch): Promise<HfTokens> {
	return tokenRequest({ grant_type: "refresh_token", refresh_token: opts.refreshToken, client_id: opts.clientId }, fetchImpl);
}

/** A sign-in ended because a newer one started in this tab: say nothing about it. */
export class HfSignInReplaced extends Error {
	constructor() {
		super("A newer Hugging Face sign-in took over.");
		this.name = "HfSignInReplaced";
	}
}

/** The sign-in this tab is waiting on, so a new one can end it. */
let endWaiting: ((err: Error) => void) | null = null;

/**
 * Browser only: open the popup, wait for the callback page's message, and exchange the code.
 * Call it straight from a click, so the popup is not blocked. A sign-in still waiting (its window
 * may have been closed: that cannot be seen) ends quietly with HfSignInReplaced.
 */
export async function signInWithHuggingFace(opts: { clientId: string; scopes?: readonly string[]; timeoutMs?: number }): Promise<HfTokens> {
	const origin = window.location.origin;
	const verifier = makeVerifier();
	const state = makeVerifier().slice(0, 24);
	// Opened before any await, so it counts as the click's own window.
	const popup = window.open("about:blank", "ae-hf-oauth", "popup,width=520,height=720");
	endWaiting?.(new HfSignInReplaced());
	if (!popup) throw new Error("The browser blocked the sign-in window. Allow pop-ups for this site and press Connect again.");
	popup.location.href = hfAuthorizeUrl({ clientId: opts.clientId, origin, challenge: await challengeFor(verifier), state, scopes: opts.scopes });
	const code = await new Promise<string>((resolve, reject) => {
		// No "window closed" check: once Hugging Face's pages cut the popup off (COOP), `closed` reads
		// true at once. The timeout ends a sign-in nobody finishes.
		const timer = window.setTimeout(() => finish(new Error("The sign-in took too long. Press Connect again.")), opts.timeoutMs ?? 10 * 60_000);
		const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("ae-hf-oauth") : null;
		let done = false;
		function finish(err: Error | null, value?: string) {
			if (done) return;
			done = true;
			window.clearTimeout(timer);
			window.removeEventListener("message", onMessage);
			channel?.close();
			if (endWaiting === finish) endWaiting = null;
			if (err) reject(err);
			else resolve(value as string);
		}
		function onMessage(e: MessageEvent) {
			const d = e.data as { type?: string; code?: string | null; state?: string | null; error?: string | null } | null;
			// A channel message has no origin of its own: BroadcastChannel only ever joins this site's pages.
			if ((e.origin && e.origin !== origin) || d?.type !== "ae-hf-oauth") return;
			// Another sign-in's answer (an earlier window, another tab): not this one's to take.
			if (d.state !== state) return;
			if (d.error || !d.code) return finish(new Error(d.error ? `Hugging Face said: ${d.error}` : "Hugging Face sent no sign-in code."));
			finish(null, d.code);
		}
		window.addEventListener("message", onMessage);
		if (channel) channel.onmessage = onMessage;
		endWaiting = finish;
	});
	return exchangeHfCode({ clientId: opts.clientId, origin, code, verifier });
}
