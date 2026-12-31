/**
 * What can be done with a person's own tool servers: add one, check it, sign in to it, list its
 * tools, call one, and save a file a tool returned into their library. The settings routes
 * (lib/tool-servers/http.ts) and the MCP tools (lib/mcp/tools/tool-servers.ts) both come here.
 *
 * `userId` is always the caller's own, from the signed session or the API key. A connection is
 * found only among that account's rows, and its secret is opened only to build the request
 * headers (lib/tool-servers/client.ts sends them to the saved origin and nowhere else).
 *
 * What a server sends back is a third party's text. It is cut to size (client.ts), every stored
 * secret is taken out of it in case the server echoed one, and it is returned as data for the
 * caller to mark as third-party content.
 *
 * Server only.
 */
import { requireAppOrigin } from "@/lib/site/app-origin";
import { randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ImportProviderResult, ProviderImportDeps } from "@/lib/generators/import";
import type { ProviderImportFile } from "@/lib/generators/types";
import { assertPublicHttpUrl, PublicUrlRefused } from "@/lib/rss/public-url";
import {
	callRemoteTool,
	type EmbeddedFile,
	listRemoteTools,
	probeSignIn,
	type RemoteLink,
	type RemoteServerInfo,
	type RemoteTool,
	type RemoteToolResult,
	type ToolServerNetDeps,
	type ToolServerTarget,
} from "./client";
import { guardedFetch, TOOL_SERVER_MAX_METADATA_BYTES, ToolServerError } from "./net";
import { accessTokenFresh, finishOAuthSignIn, type OAuthKept, oauthSecrets, refreshOAuth, startOAuthSignIn } from "./oauth";
import {
	cleanHeaderName,
	cleanToolServerUrl,
	MAX_LABEL_CHARS,
	MAX_SECRET_CHARS,
	MAX_TOOL_SERVERS,
	TOOL_SERVER_AUTH_KINDS,
	type ToolServerInfo,
} from "./shared";
import {
	deleteToolServer,
	findToolServer,
	findToolServerByOAuthState,
	findToolServerByUrl,
	hintOfSecret,
	listToolServers,
	markToolServer,
	openToolServerSecret,
	replaceToolServerSecret,
	saveToolServer,
	type ToolServerRow,
	type ToolServerSecret,
	ToolServersUnavailable,
	toolServersAvailable,
} from "./store";

/** A sign-in that has not come back in this long is no longer finished. */
export const OAUTH_SIGN_IN_MINUTES = 10;
const OAUTH_TIMEOUT_MS = 30_000;

/** Stand-ins for everything outside these files. Tests only, except `redirectUrl`. */
export interface ToolServerDeps extends ToolServerNetDeps {
	now?: () => number;
	/** Where the vendor sends the browser back. On the site's own address by default (lib/site/app-origin.ts). */
	redirectUrl?: string;
	newState?: () => string;
	storeProviderFile?: (
		opts: { supabase: SupabaseClient; userId: string; provider: string; file: ProviderImportFile; model?: string; folderId?: string },
		deps?: ProviderImportDeps,
	) => Promise<ImportProviderResult>;
}

export function toolServerRedirectUrl(env: Record<string, string | undefined> = process.env): string {
	return `${requireAppOrigin({ env }, "Tool server sign-in")}/api/user/tool-servers/oauth/callback`;
}

export type ToolServerAnswer<T> = { ok: true; value: T } | { ok: false; status: number; code: string; error: string };

const refuse = (status: number, code: string, error: string): { ok: false; status: number; code: string; error: string } => ({ ok: false, status, code, error });

/** The HTTP status and code a failure talking to a server is answered with. */
function fromError(err: unknown): { ok: false; status: number; code: string; error: string } {
	if (err instanceof ToolServersUnavailable) return refuse(503, "unavailable", "Tool servers cannot be kept on this install yet.");
	if (err instanceof ToolServerError) {
		const status =
			err.code === "unauthorized" || err.code === "refused" || err.code === "invalid_request" || err.code === "tool_missing"
				? 400
				: err.code === "forbidden"
					? 403
					: err.code === "timeout"
						? 504
						: 502;
		return refuse(status, err.code, err.message);
	}
	throw err;
}

const URL_PROBLEMS: Record<string, string> = {
	invalid: "Enter the server's address, starting with https://.",
	not_https: "A tool server's address must start with https://.",
	credentials: "Take the user name and password out of the address.",
	query: "Take everything after the ? out of the address. If it is a key, put it in the token field.",
	too_long: "That address is too long.",
};

function cleanLabel(raw: unknown, fallback: string): string {
	const text = typeof raw === "string" ? raw.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim().slice(0, MAX_LABEL_CHARS) : "";
	return text || fallback.slice(0, MAX_LABEL_CHARS);
}

function cleanSecret(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const value = raw.trim();
	if (!value || value.length > MAX_SECRET_CHARS || /[\r\n\0]/.test(value)) return null;
	return value;
}

/** The headers that sign in, from the row and its opened secret. Null when the secret is missing. */
function headersFor(info: ToolServerInfo, secret: ToolServerSecret | null): Record<string, string> | null {
	if (info.authKind === "none") return {};
	if (!secret) return null;
	if (info.authKind === "bearer") return secret.token ? { authorization: `Bearer ${secret.token}` } : null;
	if (info.authKind === "header") return secret.headerValue && info.headerName ? { [info.headerName.toLowerCase()]: secret.headerValue } : null;
	const token = secret.oauth?.tokens?.access_token;
	return token ? { authorization: `Bearer ${token}` } : null;
}

function secretsOf(secret: ToolServerSecret | null): string[] {
	if (!secret) return [];
	return [secret.token, secret.headerValue, ...oauthSecrets(secret.oauth)].filter((v): v is string => typeof v === "string" && v.length >= 6);
}

/** `text` with every stored secret taken out, in case the server echoed one. */
export function withoutSecrets(text: string, secrets: readonly string[]): string {
	let out = text;
	for (const secret of secrets) out = out.split(secret).join("[removed]");
	return out;
}

function scrubResult(result: RemoteToolResult, secrets: readonly string[]): RemoteToolResult {
	if (secrets.length === 0) return result;
	const links: RemoteLink[] = result.links.filter((l) => !secrets.some((s) => l.uri.includes(s))).map((l) => ({ ...l, ...(l.name ? { name: withoutSecrets(l.name, secrets) } : {}) }));
	let structured = result.structured;
	if (structured !== undefined) {
		try {
			structured = JSON.parse(withoutSecrets(JSON.stringify(structured), secrets));
		} catch {
			structured = undefined;
		}
	}
	return { ...result, text: withoutSecrets(result.text, secrets), links, ...(structured !== undefined ? { structured } : {}) };
}

function oauthFetch(deps: ToolServerDeps): { fetch: ReturnType<typeof guardedFetch>["fetch"]; done: () => void } {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), OAUTH_TIMEOUT_MS);
	// No credentials are attached: the SDK puts each OAuth secret in the one request it belongs to.
	const guard = guardedFetch({ signal: controller.signal, maxBytes: TOOL_SERVER_MAX_METADATA_BYTES, request: deps.request, maxRequests: 12 });
	return {
		fetch: guard.fetch,
		done: () => {
			clearTimeout(timer);
			controller.abort();
		},
	};
}

// ── Adding ───────────────────────────────────────────────────────────────────

export interface AddedToolServer {
	server: ToolServerInfo;
	/** With `oauth`: the vendor's page the person must open to finish. */
	authorizeUrl?: string;
}

/**
 * Add a server (or replace the same account's connection to the same address). The server is
 * asked first: a token it refuses, or an address nothing answers at, is not kept. For `oauth`
 * the row is kept as `pending` and the answer carries the address of the vendor's sign-in page.
 */
export async function addToolServer(supabase: SupabaseClient, userId: string, raw: unknown, deps: ToolServerDeps = {}): Promise<ToolServerAnswer<AddedToolServer>> {
	const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
	const cleaned = cleanToolServerUrl(body.url);
	if ("problem" in cleaned) return refuse(400, "invalid_request", URL_PROBLEMS[cleaned.problem]);
	const url = cleaned.url;
	try {
		assertPublicHttpUrl(url);
	} catch (e) {
		if (e instanceof PublicUrlRefused) return refuse(400, "refused", "That address is not a public one, so it cannot be a tool server here.");
		throw e;
	}
	const authKind = TOOL_SERVER_AUTH_KINDS.find((k) => k === body.authKind);
	if (!authKind) return refuse(400, "invalid_request", "Choose how the server signs in.");
	const label = cleanLabel(body.label, new URL(url).hostname);

	let secret: ToolServerSecret | null = null;
	let headerName: string | null = null;
	if (authKind === "bearer") {
		const token = cleanSecret(body.token);
		if (!token) return refuse(400, "invalid_request", "Enter the token.");
		secret = { token };
	} else if (authKind === "header") {
		headerName = cleanHeaderName(body.headerName);
		if (!headerName) return refuse(400, "invalid_request", "Enter the header's name: letters, numbers and dashes. Some names, like Host and Cookie, cannot be used.");
		const headerValue = cleanSecret(body.headerValue);
		if (!headerValue) return refuse(400, "invalid_request", "Enter the header's value.");
		secret = { headerValue };
	}
	// Before the server is asked: a secret this install cannot keep is not sent anywhere.
	if (!toolServersAvailable()) return refuse(503, "unavailable", "Tool servers cannot be kept on this install yet.");

	try {
		const existing = await findToolServerByUrl(supabase, userId, url);
		if (!existing) {
			const all = await listToolServers(supabase, userId);
			if (all.length >= MAX_TOOL_SERVERS) return refuse(409, "too_many", `An account can keep ${MAX_TOOL_SERVERS} tool servers. Remove one first.`);
		}

		if (authKind === "oauth") {
			const probe = await probeSignIn(url, deps);
			if (!probe.needsSignIn) {
				return refuse(400, "no_sign_in", "This server did not ask for a sign-in. Choose None, a token or a header for it.");
			}
			const state = (deps.newState ?? (() => randomBytes(32).toString("base64url")))();
			const seed = existing?.info.authKind === "oauth" ? (openToolServerSecret(existing)?.oauth ?? undefined) : undefined;
			const net = oauthFetch(deps);
			let started: Awaited<ReturnType<typeof startOAuthSignIn>>;
			try {
				started = await startOAuthSignIn(
					{ serverUrl: url, redirectUrl: deps.redirectUrl ?? toolServerRedirectUrl(), state, seed, scope: probe.scope, resourceMetadataUrl: probe.resourceMetadataUrl },
					{ fetch: net.fetch, now: deps.now },
				);
			} finally {
				net.done();
			}
			const server = await saveToolServer(
				supabase,
				userId,
				{ id: existing?.info.id, label, url, authKind, secret: { oauth: started.kept }, status: "pending", oauthState: state },
				new Date((deps.now ?? Date.now)()),
			);
			return { ok: true, value: { server, authorizeUrl: started.authorizationUrl } };
		}

		const target: ToolServerTarget = { url, headers: headersFor({ authKind, headerName } as ToolServerInfo, secret) ?? {} };
		let listed: Awaited<ReturnType<typeof listRemoteTools>>;
		try {
			listed = await listRemoteTools(target, deps);
		} catch (err) {
			if (err instanceof ToolServerError && err.code === "unauthorized") {
				return refuse(
					400,
					authKind === "none" ? "needs_sign_in" : "bad_key",
					authKind === "none" ? "This server needs a sign-in. Choose how it signs in and try again." : "The server refused that. Check it and try again.",
				);
			}
			throw err;
		}
		const server = await saveToolServer(
			supabase,
			userId,
			{
				id: existing?.info.id,
				label,
				url,
				authKind,
				headerName,
				secret,
				hint: hintOfSecret(secret?.token ?? secret?.headerValue),
				status: "ok",
				verified: true,
				serverInfo: { ...listed.server, toolCount: listed.total },
			},
			new Date((deps.now ?? Date.now)()),
		);
		return { ok: true, value: { server } };
	} catch (err) {
		return fromError(err);
	}
}

/**
 * The vendor sent the browser back. The row is found by the state, which only the person who
 * started the sign-in was given; a signed-in visitor who is somebody else is refused.
 */
export async function completeToolServerSignIn(
	supabase: SupabaseClient,
	params: { state: string; code: string; error: string; sessionUserId: string | null },
	deps: ToolServerDeps = {},
): Promise<ToolServerAnswer<{ server: ToolServerInfo }>> {
	const row = params.state ? await findToolServerByOAuthState(supabase, params.state) : null;
	if (!row || row.info.status !== "pending") return refuse(400, "no_sign_in", "This sign-in is not one that was started here, or it was already finished.");
	if (params.sessionUserId && params.sessionUserId !== row.userId) return refuse(403, "forbidden", "This sign-in was started from another account.");
	const now = (deps.now ?? Date.now)();
	const started = row.oauthStartedAt ? Date.parse(row.oauthStartedAt) : Number.NaN;
	const save = (status: "ok" | "needs_reconnect", secret: ToolServerSecret | null, extra: { lastError?: string; serverInfo?: { name: string | null; version: string | null; toolCount: number | null } }) =>
		saveToolServer(
			supabase,
			row.userId,
			{ id: row.info.id, label: row.info.label, url: row.info.url, authKind: "oauth", secret, status, oauthState: null, verified: status === "ok", ...extra },
			new Date(now),
		);
	const kept = openToolServerSecret(row)?.oauth;
	if (!kept || !Number.isFinite(started) || now - started > OAUTH_SIGN_IN_MINUTES * 60_000) {
		await save("needs_reconnect", null, { lastError: "The sign-in took too long. Start it again." });
		return refuse(400, "expired", "The sign-in took too long. Start it again from Settings.");
	}
	if (!params.code) {
		// The vendor's own error text is not shown: only that the sign-in did not happen.
		await save("needs_reconnect", { oauth: { clientInformation: kept.clientInformation, discovery: kept.discovery } }, { lastError: "The sign-in was not finished." });
		return refuse(400, "cancelled", "The sign-in was not finished. Start it again from Settings.");
	}
	try {
		const net = oauthFetch(deps);
		let done: OAuthKept;
		try {
			done = await finishOAuthSignIn(
				{ serverUrl: row.info.url, redirectUrl: deps.redirectUrl ?? toolServerRedirectUrl(), kept, code: params.code },
				{ fetch: net.fetch, now: deps.now },
			);
		} finally {
			net.done();
		}
		const headers = headersFor(row.info, { oauth: done }) ?? {};
		const listed = await listRemoteTools({ url: row.info.url, headers }, deps);
		const server = await save("ok", { oauth: done }, { serverInfo: { ...listed.server, toolCount: listed.total } });
		return { ok: true, value: { server } };
	} catch (err) {
		const failed = fromError(err);
		await save("needs_reconnect", { oauth: { clientInformation: kept.clientInformation, discovery: kept.discovery } }, { lastError: failed.error }).catch(() => {});
		return failed;
	}
}

// ── Using ────────────────────────────────────────────────────────────────────

const NOT_FOUND = "You have no tool server like that. List them first.";
const SIGN_IN_AGAIN = "Only the person can sign in again: Settings, Keys, Tool servers.";

interface Ready {
	row: ToolServerRow;
	target: ToolServerTarget;
	secret: ToolServerSecret | null;
}

/** The connection ready to call: its secret opened, and an OAuth token that is about to lapse refreshed. */
async function ready(supabase: SupabaseClient, userId: string, ref: string, deps: ToolServerDeps, forceRefresh = false): Promise<Ready> {
	const row = await findToolServer(supabase, userId, ref);
	if (!row) throw new ToolServerError("invalid_request", NOT_FOUND);
	if (row.info.status !== "ok") {
		throw new ToolServerError("unauthorized", `${row.info.label} is not signed in${row.info.status === "pending" ? " yet" : " any more"}. ${SIGN_IN_AGAIN}`);
	}
	let secret = openToolServerSecret(row);
	if (row.info.authKind === "oauth" && secret?.oauth && (forceRefresh || !accessTokenFresh(secret.oauth, (deps.now ?? Date.now)()))) {
		const net = oauthFetch(deps);
		let fresh: OAuthKept | null;
		try {
			fresh = await refreshOAuth({ serverUrl: row.info.url, redirectUrl: deps.redirectUrl ?? toolServerRedirectUrl(), kept: secret.oauth }, { fetch: net.fetch, now: deps.now });
		} finally {
			net.done();
		}
		if (fresh) {
			const stored = await replaceToolServerSecret(supabase, row, { oauth: fresh });
			if (stored) secret = { oauth: fresh };
			else {
				// Another call refreshed first and its tokens are the ones kept: use those.
				const again = await findToolServer(supabase, userId, row.info.id);
				secret = again ? openToolServerSecret(again) : null;
			}
		} else {
			// The refresh was refused. Another call may have used the same refresh token a moment ago.
			const again = await findToolServer(supabase, userId, row.info.id);
			const theirs = again && again.ciphertext !== row.ciphertext ? openToolServerSecret(again) : null;
			if (theirs?.oauth && accessTokenFresh(theirs.oauth, (deps.now ?? Date.now)())) secret = theirs;
			else {
				await markToolServer(supabase, userId, row.info.id, { status: "needs_reconnect", error: "The sign-in ran out." });
				throw new ToolServerError("unauthorized", `${row.info.label}'s sign-in ran out. ${SIGN_IN_AGAIN}`);
			}
		}
	}
	const headers = headersFor(row.info, secret);
	if (!headers) {
		throw new ToolServerError("unauthorized", `${row.info.label}'s sign-in could not be read. ${SIGN_IN_AGAIN}`);
	}
	return { row, target: { url: row.info.url, headers }, secret };
}

/**
 * Run `work` with the connection. A 401 from an OAuth server gets one refresh and one more try
 * (the server refused before doing anything, so nothing runs twice); any other 401 marks the
 * connection as needing a new sign-in.
 */
async function withConnection<T>(
	supabase: SupabaseClient,
	userId: string,
	ref: string,
	deps: ToolServerDeps,
	work: (r: Ready) => Promise<T>,
): Promise<{ value: T; r: Ready }> {
	let r = await ready(supabase, userId, ref, deps);
	try {
		return { value: await work(r), r };
	} catch (err) {
		if (!(err instanceof ToolServerError) || err.code !== "unauthorized") throw err;
		if (r.row.info.authKind === "oauth" && r.secret?.oauth?.tokens?.refresh_token) {
			r = await ready(supabase, userId, r.row.info.id, deps, true);
			try {
				return { value: await work(r), r };
			} catch (again) {
				if (!(again instanceof ToolServerError) || again.code !== "unauthorized") throw again;
			}
		}
		await markToolServer(supabase, userId, r.row.info.id, { status: "needs_reconnect", error: "The server refused the sign-in." });
		throw new ToolServerError("unauthorized", `${r.row.info.label} refused the sign-in. ${SIGN_IN_AGAIN}`);
	}
}

/** Check a connection by listing its tools, and keep what the server said. */
export async function testToolServer(
	supabase: SupabaseClient,
	userId: string,
	ref: string,
	deps: ToolServerDeps = {},
): Promise<ToolServerAnswer<{ server: ToolServerInfo; toolCount: number }>> {
	try {
		const { value, r } = await withConnection(supabase, userId, ref, deps, (c) => listRemoteTools(c.target, deps));
		await markToolServer(supabase, userId, r.row.info.id, { status: "ok", serverInfo: { ...value.server, toolCount: value.total } });
		const server = (await listToolServers(supabase, userId)).find((s) => s.id === r.row.info.id) ?? r.row.info;
		return { ok: true, value: { server, toolCount: value.total } };
	} catch (err) {
		return fromError(err);
	}
}

export async function removeToolServer(supabase: SupabaseClient, userId: string, id: string): Promise<void> {
	await deleteToolServer(supabase, userId, id);
}

export async function listServerTools(
	supabase: SupabaseClient,
	userId: string,
	ref: string,
	only: string | undefined,
	deps: ToolServerDeps = {},
): Promise<ToolServerAnswer<{ server: ToolServerInfo; remote: RemoteServerInfo; tools: RemoteTool[]; total: number; more: boolean }>> {
	try {
		const { value, r } = await withConnection(supabase, userId, ref, deps, (c) => listRemoteTools(c.target, deps, only));
		const secrets = secretsOf(r.secret);
		const tools = value.tools.map((t) => ({ ...t, description: withoutSecrets(t.description, secrets) }));
		return { ok: true, value: { server: r.row.info, remote: value.server, tools, total: value.total, more: value.more } };
	} catch (err) {
		return fromError(err);
	}
}

export interface SavedServerFile {
	ok: boolean;
	mediaId?: string | null;
	url?: string;
	name?: string;
	mediaType?: string;
	error?: string;
	code?: string;
}

/**
 * The id a connected server's files are stamped with: its host name. No integration has a dot
 * in its id, so lib/media/provenance.ts finds no manifest for it and treats the file as a third
 * party's output: kept out of training.
 */
export function provenanceIdOf(info: Pick<ToolServerInfo, "url">): string {
	try {
		return new URL(info.url).hostname.toLowerCase();
	} catch {
		return "tool-server.invalid";
	}
}

async function storeFile(
	supabase: SupabaseClient,
	userId: string,
	info: ToolServerInfo,
	file: ProviderImportFile,
	extra: { tool?: string; folderId?: string; bytes?: Uint8Array },
	deps: ToolServerDeps,
): Promise<SavedServerFile> {
	const store = deps.storeProviderFile ?? (await import("@/lib/generators/import")).storeProviderFile;
	const bytes = extra.bytes;
	const result = await store(
		{ supabase, userId, provider: provenanceIdOf(info), file, ...(extra.tool ? { model: extra.tool.slice(0, 120) } : {}), ...(extra.folderId ? { folderId: extra.folderId } : {}) },
		{
			providerLabel: () => info.label,
			// Bytes the tool result carried are handed over as the "download": no request is made.
			...(bytes
				? { requestPublicUrl: async () => new Response(new Uint8Array(bytes), { status: 200, headers: { "content-type": file.mime, "content-length": String(bytes.byteLength) } }) }
				: {}),
		},
	);
	if (!result.ok) return { ok: false, code: result.code, error: result.message };
	return { ok: true, mediaId: result.file.mediaId, url: result.file.url, name: result.file.name, mediaType: result.file.mediaType };
}

const EMBEDDED_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "audio/mpeg": "mp3", "audio/wav": "wav", "audio/ogg": "ogg", "audio/mp4": "m4a" };

export interface ServerToolCall {
	server: ToolServerInfo;
	result: Omit<RemoteToolResult, "embedded">;
	/** One entry per picture or sound the result carried: saved into the library, or why not. */
	embedded: Array<SavedServerFile & { kind: string; mime: string; bytes: number }>;
}

/** Call one tool on the person's server, and save the pictures and sounds its result carries. */
export async function callServerTool(
	supabase: SupabaseClient,
	userId: string,
	ref: string,
	call: { name: string; arguments: Record<string, unknown>; saveEmbedded: boolean; folderId?: string },
	deps: ToolServerDeps = {},
): Promise<ToolServerAnswer<ServerToolCall>> {
	try {
		const { value, r } = await withConnection(supabase, userId, ref, deps, (c) => callRemoteTool(c.target, { name: call.name, arguments: call.arguments }, deps));
		const { embedded, ...result } = scrubResult(value.result, secretsOf(r.secret));
		const saved: ServerToolCall["embedded"] = [];
		for (const [index, file] of (embedded as EmbeddedFile[]).entries()) {
			const about = { kind: file.kind, mime: file.mime, bytes: file.bytes.byteLength };
			if (!call.saveEmbedded) {
				saved.push({ ok: false, code: "not_saved", error: "Not saved: saveEmbedded was false.", ...about });
				continue;
			}
			const name = `${call.name}-${index + 1}.${EMBEDDED_EXT[file.mime] ?? file.kind}`;
			const stored = await storeFile(
				supabase,
				userId,
				r.row.info,
				{ url: `https://embedded.invalid/${encodeURIComponent(name)}`, mime: file.mime, name },
				{ tool: call.name, folderId: call.folderId, bytes: file.bytes },
				deps,
			).catch((): SavedServerFile => ({ ok: false, code: "failed", error: "Could not save this file to the library." }));
			saved.push({ ...stored, ...about });
		}
		return { ok: true, value: { server: r.row.info, result, embedded: saved } };
	} catch (err) {
		return fromError(err);
	}
}

/**
 * Save a file a tool returned as an https address. The address is read like one a stranger
 * typed (lib/generators/import.ts): https, public hosts, each redirect checked. The
 * connection's sign-in is not sent with the download.
 */
export async function saveServerFile(
	supabase: SupabaseClient,
	userId: string,
	ref: string,
	file: { url: string; name?: string; tool?: string; folderId?: string },
	deps: ToolServerDeps = {},
): Promise<ToolServerAnswer<{ server: ToolServerInfo; file: SavedServerFile }>> {
	try {
		const row = await findToolServer(supabase, userId, ref);
		if (!row) return refuse(400, "invalid_request", NOT_FOUND);
		let url: URL;
		try {
			url = new URL(file.url);
		} catch {
			return refuse(400, "invalid_request", "That is not an address.");
		}
		if (url.protocol !== "https:" || url.username || url.password) return refuse(400, "refused", "Only an https address can be saved.");
		const last = url.pathname.split("/").pop() ?? "";
		let fromPath = last;
		try {
			fromPath = decodeURIComponent(last);
		} catch {
			// A name that does not decode is used as it is.
		}
		const name = (file.name ?? "").trim().slice(0, 120) || fromPath.slice(0, 120) || `${row.info.label} file`;
		const stored = await storeFile(supabase, userId, row.info, { url: url.toString(), mime: "", name }, { tool: file.tool, folderId: file.folderId }, deps);
		if (!stored.ok) {
			const status = stored.code === "storage_full" ? 413 : stored.code === "too_large" ? 413 : stored.code === "not_importable" ? 400 : 502;
			return refuse(status, stored.code ?? "failed", stored.error ?? "Could not save this file.");
		}
		return { ok: true, value: { server: row.info, file: stored } };
	} catch (err) {
		return fromError(err);
	}
}

export { listToolServers };
