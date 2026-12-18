/**
 * A member's link to their Action Editor account, and the calls made with it.
 * Server only.
 *
 * This site is a public OAuth client of Action Editor (registered on first
 * use, RFC 7591). Linking runs in a popup: /api/ae/link/start sends the member
 * to Action Editor's sign-in and consent with PKCE, /api/ae/link/callback
 * trades the code for tokens and keeps them sealed in `learn_links`. Calls to
 * Action Editor then carry the member's access token, refreshed when it runs
 * out; only one request refreshes at a time, because Action Editor treats a
 * refresh token used twice as stolen and ends the link.
 *
 * Every function takes the remote it is about (`https://host`), Action Editor
 * when none is given. Another remote is one the owner allowed
 * (`extraLearnRemotes`): it has its own client registration, its own link per
 * member and its own sealed tokens (`remote` column of `learn_clients` and
 * `learn_links`), and every request to it goes through the SSRF guard
 * (lib/rss/public-url.ts): https only, public addresses only, sent to the
 * address that was checked.
 *
 * Which remotes exist is not decided here: the registry is ./sources.ts
 * (its header says how one is added; index: docs/PLUGGABLE-SEAMS.md), and
 * `extraLearnRemotes` reads the owner's list from the site settings. A
 * remote is never allowed by naming its host in this file.
 */

import { createHash, randomBytes } from "node:crypto";
import { open as openSealed, seal } from "@/lib/credentials/seal";
import { signState, verifyState } from "@/lib/ghl/sso";
import { siteSettings } from "@/lib/site/settings";
import { getServiceSupabase } from "@/lib/supabase/service";
import { requestPublicUrl } from "@/lib/rss/public-url";
import {
	ACTION_EDITOR_LEARN_SOURCE,
	DEFAULT_LEARN_REMOTE,
	type LearnSourceDef,
	learnSources,
	MAX_EXTRA_LEARN_REMOTES,
	normalizeLearnRemote,
} from "./sources";
import { unlockProductParam } from "./types";

const PURPOSE = "learn-link";
export const LINK_COOKIE = "ae_learn_link";
const LINK_COOKIE_TTL_MS = 15 * 60 * 1000;
/** Refresh a little before the token runs out. */
const EXPIRY_MARGIN_MS = 60 * 1000;
const LEASE_MS = 15 * 1000;
const TIMEOUT_MS = 15 * 1000;

/** Action Editor's address. `LEARN_REMOTE_ORIGIN` points a local copy at another one for testing. */
export function learnRemote(): string {
	const set = process.env.LEARN_REMOTE_ORIGIN?.trim();
	return (set || DEFAULT_LEARN_REMOTE).replace(/\/+$/, "");
}

/**
 * The page on a remote where a member pays for one of ITS access products
 * (`<origin>/unlock?product=access_<id>`), opened in the link popup once the
 * member is linked.
 *
 * Action Editor's (no `remote` given) carries this site owner's referral code
 * there when they set one (/admin → Affiliates), so the owner earns Action
 * Editor's commission on the sale.
 *
 * Another remote's is built only for an origin in the owner's `learnRemotes`
 * list, https, and carries the product and nothing else. Throws for any other
 * address, or for something that is not an access product id: a member is
 * never sent to a site the owner did not allow.
 */
export function remoteUnlockUrl(product: string, remote: string = learnRemote()): string {
	if (remote === learnRemote()) {
		const url = new URL(`${remote}/unlock`);
		url.searchParams.set("product", product);
		const ref = siteSettings().actionEditorReferralCode;
		if (ref) url.searchParams.set("ref", ref);
		return url.toString();
	}
	const origin = normalizeLearnRemote(remote);
	if (!origin || !extraLearnRemotes().includes(origin)) throw new Error("That site is not an allowed source.");
	const id = unlockProductParam(product);
	if (!id) throw new Error("That is not a product.");
	const url = new URL(`${origin}/unlock`);
	url.searchParams.set("product", id);
	return url.toString();
}

/** Whether this site shows Action Editor's training and community. */
export function learnSourceOn(siteOrigin: string): boolean {
	return ACTION_EDITOR_LEARN_SOURCE.enabled(siteSettings(), { siteOrigin, remote: learnRemote() });
}

/**
 * More remote sites whose training and community this site shows, as
 * `https://host` origins: the owner's `learnRemotes` site setting (/admin →
 * Community). Checked again here: anything that is not a plain https origin
 * of a public host name is dropped.
 */
export function extraLearnRemotes(): string[] {
	const out: string[] = [];
	for (const raw of siteSettings().learnRemotes) {
		const origin = normalizeLearnRemote(raw);
		if (origin && !out.includes(origin) && out.length < MAX_EXTRA_LEARN_REMOTES) out.push(origin);
	}
	return out;
}

/** The allowed remote sources this site shows now (never Action Editor, never this site itself). */
export function extraLearnSources(siteOrigin: string): LearnSourceDef[] {
	const env = { siteOrigin, remote: learnRemote() };
	const settings = siteSettings();
	return learnSources(extraLearnRemotes()).filter((s) => s.origin !== undefined && s.enabled(settings, env));
}

/** The allowed remote source reached at /api/ae/@<host>, or null. */
export function extraLearnSourceForHost(siteOrigin: string, host: string): LearnSourceDef | null {
	const wanted = host.toLowerCase();
	return extraLearnSources(siteOrigin).find((s) => s.origin === `https://${wanted}`) ?? null;
}

/** Where a remote sends the member back after consent: Action Editor's has its own route, another remote's is under its base. */
export function linkCallbackUrl(siteOrigin: string, remote: string = learnRemote()): string {
	return remote === learnRemote() ? `${siteOrigin}/api/ae/link/callback` : `${siteOrigin}/api/ae/@${new URL(remote).hostname}/link/callback`;
}

/** What a remote is called in a message. */
function remoteName(remote: string): string {
	return remote === learnRemote() ? "Action Editor" : new URL(remote).hostname;
}

/**
 * One request to a remote. Action Editor's own goes out as it always has;
 * any other remote's is https only and goes through the SSRF guard, which
 * refuses private and local addresses and connects to the address it checked.
 * No cookie of this site is ever among the headers: callers build them here.
 */
function remoteRequest(
	remote: string,
	path: string,
	init: { method: string; headers: Record<string, string>; body?: string },
): Promise<Response> {
	const signal = AbortSignal.timeout(TIMEOUT_MS);
	if (remote === learnRemote()) {
		return fetch(`${remote}${path}`, { method: init.method, headers: init.headers, body: init.body, redirect: "manual", signal });
	}
	const origin = normalizeLearnRemote(remote);
	if (!origin) return Promise.reject(new Error("That site is not an allowed source."));
	// The guard's type names the methods feeds use; the request under it sends any method.
	return requestPublicUrl(`${origin}${path}`, { method: init.method as "POST", headers: init.headers, body: init.body, signal });
}

const MAX_OAUTH_ANSWER = 64 * 1024;

function aad(userId: string, remote: string): string {
	return `${userId}:${remote}`;
}

async function remotePost(
	remote: string,
	path: string,
	body: Record<string, string> | object,
	form: boolean,
): Promise<{ status: number; json: Record<string, unknown> }> {
	const init = {
		method: "POST",
		headers: { "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json", Accept: "application/json" },
		body: form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body),
	};
	if (remote === learnRemote()) {
		const res = await fetch(`${remote}${path}`, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
		const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
		return { status: res.status, json };
	}
	const res = await remoteRequest(remote, path, init);
	const parsed = await readJsonCapped(res, MAX_OAUTH_ANSWER);
	const json = (parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}) as Record<string, unknown>;
	return { status: res.status, json };
}

/** An answer's JSON when it is no longer than `max` bytes; null otherwise (the rest is not read). */
export async function readJsonCapped(response: Response, max: number): Promise<unknown> {
	const reader = response.body?.getReader();
	if (!reader) return null;
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > max) {
				await reader.cancel().catch(() => {});
				return null;
			}
			chunks.push(value);
		}
	} catch {
		return null;
	}
	const all = new Uint8Array(size);
	let at = 0;
	for (const c of chunks) {
		all.set(c, at);
		at += c.byteLength;
	}
	try {
		return JSON.parse(new TextDecoder().decode(all));
	} catch {
		return null;
	}
}

/** This site's client id at Action Editor for one callback address, registering it the first time. */
async function clientIdFor(redirectUri: string, siteName: string, remote: string): Promise<string> {
	const db = getServiceSupabase();
	const { data } = await db.from("learn_clients").select("client_id").eq("remote", remote).eq("redirect_uri", redirectUri).maybeSingle();
	if (data?.client_id) return String(data.client_id);
	const reg = await remotePost(
		remote,
		"/api/oauth/register",
		{
			redirect_uris: [redirectUri],
			client_name: siteName.slice(0, 80),
			client_uri: new URL(redirectUri).origin,
			scope: "learn",
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		},
		false,
	);
	const clientId = typeof reg.json.client_id === "string" ? reg.json.client_id : "";
	if (reg.status !== 201 || !clientId) {
		throw new Error(`${remoteName(remote)} did not register this site (${reg.status}${reg.json.error_description ? `: ${String(reg.json.error_description).slice(0, 200)}` : ""}).`);
	}
	await db.from("learn_clients").upsert({ remote, redirect_uri: redirectUri, client_id: clientId }, { onConflict: "remote,redirect_uri" });
	return clientId;
}

interface LinkCookie {
	k: "learn_link";
	u: string;
	v: string;
	s: string;
	c: string;
	r: string;
	p: string | null;
	/** The remote this link is with; absent: Action Editor. */
	o?: string;
	exp: number;
}

/**
 * The address on Action Editor that starts linking (sign in, consent), and the
 * cookie that carries the PKCE verifier to the callback. `product` is an
 * access product on Action Editor to open for payment once linked.
 */
export async function startLink(
	userId: string,
	siteOrigin: string,
	product: string | null,
	remote: string = learnRemote(),
): Promise<{ url: string; cookie: string }> {
	const redirectUri = linkCallbackUrl(siteOrigin, remote);
	const siteName = siteSettings().name?.trim() || new URL(siteOrigin).hostname;
	const clientId = await clientIdFor(redirectUri, siteName, remote);
	const verifier = randomBytes(32).toString("base64url");
	const state = randomBytes(16).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	const cookie = signState({
		k: "learn_link",
		u: userId,
		v: verifier,
		s: state,
		c: clientId,
		r: redirectUri,
		p: product,
		...(remote === learnRemote() ? {} : { o: remote }),
		exp: Date.now() + LINK_COOKIE_TTL_MS,
	} satisfies LinkCookie);
	const url = new URL(`${remote}/api/oauth/authorize`);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("client_id", clientId);
	url.searchParams.set("redirect_uri", redirectUri);
	url.searchParams.set("scope", "learn");
	url.searchParams.set("state", state);
	url.searchParams.set("code_challenge", challenge);
	url.searchParams.set("code_challenge_method", "S256");
	return { url: url.toString(), cookie };
}

export type FinishResult = { ok: true; product: string | null } | { ok: false; message: string };

/** The callback: checks the state, trades the code for tokens and keeps them. */
export async function finishLink(
	userId: string,
	cookie: string | null | undefined,
	params: URLSearchParams,
	remote: string = learnRemote(),
): Promise<FinishResult> {
	const data = verifyState<LinkCookie>(cookie);
	if (!data || data.k !== "learn_link" || data.u !== userId || Date.now() > data.exp) {
		return { ok: false, message: "This link expired. Close this window and try again." };
	}
	// A link started with one remote is never finished with another.
	if ((data.o ?? learnRemote()) !== remote) return { ok: false, message: "This answer was not for this window. Close it and try again." };
	const name = remoteName(remote);
	if (params.get("state") !== data.s) return { ok: false, message: "This answer was not for this window. Close it and try again." };
	const iss = params.get("iss");
	if (iss && iss.replace(/\/+$/, "") !== remote) return { ok: false, message: "The answer came from the wrong site." };
	if (params.get("error")) {
		return { ok: false, message: params.get("error") === "access_denied" ? "You chose not to link your account." : (params.get("error_description") ?? "Linking failed.") };
	}
	const code = params.get("code");
	if (!code) return { ok: false, message: `${name} sent no code. Try again.` };
	const tok = await remotePost(
		remote,
		"/api/oauth/token",
		{ grant_type: "authorization_code", code, client_id: data.c, redirect_uri: data.r, code_verifier: data.v },
		true,
	);
	if (tok.status !== 200 || typeof tok.json.access_token !== "string") {
		return { ok: false, message: `${name} refused the link (${String(tok.json.error_description ?? tok.json.error ?? tok.status).slice(0, 200)}).` };
	}
	await saveTokens(userId, data.c, tok.json, remote);
	return { ok: true, product: data.p };
}

async function saveTokens(userId: string, clientId: string, tok: Record<string, unknown>, remote: string): Promise<string> {
	const access = String(tok.access_token);
	const refresh = String(tok.refresh_token ?? "");
	const expiresIn = typeof tok.expires_in === "number" ? tok.expires_in : 3600;
	const { error } = await getServiceSupabase()
		.from("learn_links")
		.upsert(
			{
				user_id: userId,
				remote,
				client_id: clientId,
				access_token: seal(PURPOSE, aad(userId, remote), access),
				access_expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
				refresh_token: seal(PURPOSE, aad(userId, remote), refresh),
				refresh_lease_until: null,
				updated_at: new Date().toISOString(),
			},
			{ onConflict: "user_id,remote" },
		);
	if (error) throw new Error(error.message);
	return access;
}

interface LinkRow {
	client_id: string;
	access_token: string;
	access_expires_at: string;
	refresh_token: string;
	refresh_lease_until: string | null;
	updated_at: string;
}

async function readLink(userId: string, remote: string): Promise<LinkRow | null> {
	const { data, error } = await getServiceSupabase()
		.from("learn_links")
		.select("client_id, access_token, access_expires_at, refresh_token, refresh_lease_until, updated_at")
		.eq("user_id", userId)
		.eq("remote", remote)
		.maybeSingle();
	// A site whose database is not updated yet has no links.
	if (error || !data) return null;
	return data as LinkRow;
}

export async function isLinked(userId: string | null, remote: string = learnRemote()): Promise<boolean> {
	return userId ? (await readLink(userId, remote)) !== null : false;
}

async function dropLink(userId: string, remote: string): Promise<void> {
	await getServiceSupabase().from("learn_links").delete().eq("user_id", userId).eq("remote", remote);
}

/** Unlinks: ends the grant on Action Editor (best effort) and forgets the tokens. */
export async function unlink(userId: string, remote: string = learnRemote()): Promise<void> {
	const row = await readLink(userId, remote);
	if (!row) return;
	try {
		const refresh = openSealed(PURPOSE, aad(userId, remote), row.refresh_token);
		await remotePost(remote, "/api/oauth/revoke", { token: refresh, client_id: row.client_id, token_type_hint: "refresh_token" }, true);
	} catch {
		/* Unreachable or already gone: the row goes anyway. */
	}
	await dropLink(userId, remote);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The member's access token, refreshed when it has run out (or `force`).
 * Null when not linked, or when the link has ended there (it is then removed).
 */
async function accessToken(userId: string, force: boolean, remote: string): Promise<string | null> {
	const row = await readLink(userId, remote);
	if (!row) return null;
	const fresh = Date.parse(row.access_expires_at) - EXPIRY_MARGIN_MS > Date.now();
	if (fresh && !force) return openSealed(PURPOSE, aad(userId, remote), row.access_token);

	// Take the lease: only the request that wins refreshes.
	const now = new Date().toISOString();
	const { data: won } = await getServiceSupabase()
		.from("learn_links")
		.update({ refresh_lease_until: new Date(Date.now() + LEASE_MS).toISOString() })
		.eq("user_id", userId)
		.eq("remote", remote)
		.eq("updated_at", row.updated_at)
		.or(`refresh_lease_until.is.null,refresh_lease_until.lt.${now}`)
		.select("user_id");
	if (!won?.length) {
		// Another request is refreshing: wait for its tokens.
		for (let i = 0; i < 12; i++) {
			await sleep(500);
			const next = await readLink(userId, remote);
			if (!next) return null;
			if (next.updated_at !== row.updated_at) return openSealed(PURPOSE, aad(userId, remote), next.access_token);
		}
		return null;
	}
	const refresh = openSealed(PURPOSE, aad(userId, remote), row.refresh_token);
	let tok: { status: number; json: Record<string, unknown> };
	try {
		tok = await remotePost(remote, "/api/oauth/token", { grant_type: "refresh_token", refresh_token: refresh, client_id: row.client_id }, true);
	} catch {
		await getServiceSupabase().from("learn_links").update({ refresh_lease_until: null }).eq("user_id", userId).eq("remote", remote);
		return null;
	}
	if (tok.status === 200 && typeof tok.json.access_token === "string") return saveTokens(userId, row.client_id, tok.json, remote);
	if (tok.json.error === "invalid_grant" || tok.json.error === "invalid_client") {
		// Unlinked there, revoked, or expired after 60 idle days: the member links again.
		await dropLink(userId, remote);
		return null;
	}
	await getServiceSupabase().from("learn_links").update({ refresh_lease_until: null }).eq("user_id", userId).eq("remote", remote);
	return null;
}

/**
 * Calls a remote's `path` (Action Editor's unless another is given) for this
 * member: with their token for THAT remote when linked (retried once with a
 * refreshed one on 401), else signed out. Returns the answer and whether it
 * was made as the linked account. A token is only ever sent to the remote it
 * was issued by, and a redirect is answered, never followed.
 */
export async function learnFetch(
	userId: string | null,
	path: string,
	init: { method: string; body?: string; contentType?: string | null; range?: string | null },
	remote: string = learnRemote(),
): Promise<{ response: Response; linked: boolean }> {
	const call = (token: string | null) => {
		const headers: Record<string, string> = { Accept: "application/json" };
		if (token) headers.Authorization = `Bearer ${token}`;
		if (init.contentType) headers["Content-Type"] = init.contentType;
		if (init.range) headers.Range = init.range;
		return remoteRequest(remote, path, { method: init.method, headers, body: init.body });
	};
	let token = userId ? await accessToken(userId, false, remote).catch(() => null) : null;
	let response = await call(token);
	if (response.status === 401 && token && userId) {
		void response.body?.cancel().catch(() => {});
		token = await accessToken(userId, true, remote).catch(() => null);
		response = await call(token);
	}
	return { response, linked: token !== null };
}
