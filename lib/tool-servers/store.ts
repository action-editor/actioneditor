/**
 * The user_tool_servers record: a person's own remote MCP servers, with what signs in to each
 * kept encrypted.
 *
 * The rules, enforced here and not by convention:
 * - One owner. Every read and write is by (user_id, id); the id alone never finds a row, except
 *   the OAuth callback's lookup by the hash of a state only that person's browser was given.
 * - The secret never leaves the server. `ToolServerInfo` is everything a page or an agent sees.
 * - The secret is sealed with lib/credentials/seal.ts, bound to `<userId>:<id>`: a row copied to
 *   another account or another connection does not open there.
 *
 * The table arrives with a migration applied apart from the deploy. Until it exists, a listing
 * is empty and a save throws `ToolServersUnavailable`.
 *
 * Server only.
 */
import { createHash, randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { CredentialsKeyMissing, CredentialsUnreadable, canSeal, open, seal } from "@/lib/credentials/seal";
import type { OAuthKept } from "./oauth";
import { hostOfUrl, type ToolServerAuthKind, type ToolServerInfo, type ToolServerStatus } from "./shared";

/** Thrown when this install cannot keep a connection (no encryption secret), or the table is missing. */
export class ToolServersUnavailable extends Error {}

/** What is sealed on a row. One of these by auth kind; `none` seals nothing. */
export interface ToolServerSecret {
	token?: string;
	headerValue?: string;
	oauth?: OAuthKept;
}

export interface ToolServerRow {
	info: ToolServerInfo;
	userId: string;
	ciphertext: string | null;
	oauthStartedAt: string | null;
}

const TABLE = "user_tool_servers";
const PURPOSE = "tool-servers";
const INFO_COLUMNS = "id, user_id, label, url, auth_kind, header_name, hint, status, last_error, last_verified_at, server_info, oauth_started_at, created_at";
const ROW_COLUMNS = `${INFO_COLUMNS}, ciphertext`;
const MAX_ERROR_CHARS = 300;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Raw = Record<string, unknown>;
type DbError = { code?: string; message?: string } | null | undefined;

const aadFor = (userId: string, id: string) => `${userId}:${id}`;

function tableMissing(error: DbError): boolean {
	if (!error) return false;
	return error.code === "42P01" || error.code === "PGRST205" || error.code === "42703" || error.code === "PGRST204";
}

function fail(what: string, error: DbError): never {
	throw new Error(`${what}: ${error?.message ?? "database error"}`);
}

function toInfo(r: Raw): ToolServerInfo {
	const url = String(r.url ?? "");
	const kind = r.auth_kind === "oauth" || r.auth_kind === "bearer" || r.auth_kind === "header" ? r.auth_kind : "none";
	const status: ToolServerStatus = r.status === "needs_reconnect" || r.status === "pending" ? r.status : "ok";
	const said = r.server_info && typeof r.server_info === "object" ? (r.server_info as Raw) : {};
	return {
		id: String(r.id),
		label: typeof r.label === "string" ? r.label : "",
		url,
		host: hostOfUrl(url),
		authKind: kind as ToolServerAuthKind,
		headerName: typeof r.header_name === "string" && r.header_name ? r.header_name : null,
		hint: typeof r.hint === "string" ? r.hint : "",
		status,
		lastError: typeof r.last_error === "string" && r.last_error ? r.last_error : null,
		lastVerifiedAt: typeof r.last_verified_at === "string" ? r.last_verified_at : null,
		serverName: typeof said.name === "string" && said.name ? said.name.slice(0, 120) : null,
		toolCount: typeof said.toolCount === "number" && Number.isFinite(said.toolCount) ? said.toolCount : null,
		createdAt: typeof r.created_at === "string" ? r.created_at : "",
	};
}

function toRow(r: Raw): ToolServerRow {
	return {
		info: toInfo(r),
		userId: String(r.user_id),
		ciphertext: typeof r.ciphertext === "string" && r.ciphertext ? r.ciphertext : null,
		oauthStartedAt: typeof r.oauth_started_at === "string" ? r.oauth_started_at : null,
	};
}

/** "…a91f": the end of a typed token, and nothing at all of a short one. */
export function hintOfSecret(value: string | undefined): string {
	if (!value) return "";
	return value.length >= 12 ? `…${value.slice(-4)}` : "…";
}

export function toolServersAvailable(env: Record<string, string | undefined> = process.env): boolean {
	return canSeal(env);
}

/** The hash a sign-in in progress is found by. The state itself is never stored. */
export function oauthStateHash(state: string): string {
	return createHash("sha256").update(`tool-server-oauth:${state}`).digest("hex");
}

export async function listToolServers(supabase: SupabaseClient, userId: string): Promise<ToolServerInfo[]> {
	if (!userId) return [];
	const { data, error } = await supabase.from(TABLE).select(INFO_COLUMNS).eq("user_id", userId).order("created_at", { ascending: true });
	if (error) {
		if (tableMissing(error)) return [];
		fail("Could not list tool servers", error);
	}
	return ((data ?? []) as unknown as Raw[]).map(toInfo);
}

/**
 * One of the person's own servers, by its id, or by its name or host as they would say it
 * ("Higgsfield", "mcp.higgsfield.ai"). Null when they have none like it, or more than one.
 */
export async function findToolServer(supabase: SupabaseClient, userId: string, ref: string): Promise<ToolServerRow | null> {
	const wanted = (ref ?? "").trim();
	if (!userId || !wanted) return null;
	const { data, error } = await supabase.from(TABLE).select(ROW_COLUMNS).eq("user_id", userId);
	if (error) {
		if (tableMissing(error)) return null;
		fail("Could not read the tool server", error);
	}
	const rows = ((data ?? []) as unknown as Raw[]).map(toRow);
	if (UUID.test(wanted)) return rows.find((r) => r.info.id === wanted.toLowerCase()) ?? null;
	const lower = wanted.toLowerCase();
	const matches = rows.filter((r) => r.info.label.toLowerCase() === lower || r.info.host === lower);
	return matches.length === 1 ? matches[0] : null;
}

export async function findToolServerByUrl(supabase: SupabaseClient, userId: string, url: string): Promise<ToolServerRow | null> {
	const { data, error } = await supabase.from(TABLE).select(ROW_COLUMNS).eq("user_id", userId).eq("url", url).maybeSingle();
	if (error) {
		if (tableMissing(error)) return null;
		fail("Could not read the tool server", error);
	}
	return data ? toRow(data as unknown as Raw) : null;
}

/** The row a sign-in in progress belongs to. The caller checks its age and its owner. */
export async function findToolServerByOAuthState(supabase: SupabaseClient, state: string): Promise<ToolServerRow | null> {
	if (!state || state.length > 200) return null;
	const { data, error } = await supabase.from(TABLE).select(ROW_COLUMNS).eq("oauth_state_hash", oauthStateHash(state)).maybeSingle();
	if (error) {
		if (tableMissing(error)) return null;
		fail("Could not read the sign-in", error);
	}
	return data ? toRow(data as unknown as Raw) : null;
}

/** The row's secret, or null when it has none or it does not open on this install. */
export function openToolServerSecret(row: ToolServerRow): ToolServerSecret | null {
	if (!row.ciphertext) return row.info.authKind === "none" ? {} : null;
	try {
		const parsed = JSON.parse(open(PURPOSE, aadFor(row.userId, row.info.id), row.ciphertext)) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as ToolServerSecret) : null;
	} catch (e) {
		if (e instanceof CredentialsKeyMissing || e instanceof CredentialsUnreadable || e instanceof SyntaxError) {
			console.warn(`[tool-servers] a connection's secret could not be opened: ${e.name}`);
			return null;
		}
		throw e;
	}
}

function sealSecret(userId: string, id: string, secret: ToolServerSecret | null): string | null {
	if (!secret || Object.keys(secret).length === 0) return null;
	try {
		return seal(PURPOSE, aadFor(userId, id), JSON.stringify(secret));
	} catch (e) {
		if (e instanceof CredentialsKeyMissing) throw new ToolServersUnavailable(e.message);
		throw e;
	}
}

export interface SaveToolServer {
	/** The row to replace (the same account's, at the same address); a new row when absent. */
	id?: string;
	label: string;
	url: string;
	authKind: ToolServerAuthKind;
	headerName?: string | null;
	secret: ToolServerSecret | null;
	hint?: string;
	status: ToolServerStatus;
	lastError?: string | null;
	verified?: boolean;
	serverInfo?: { name: string | null; version: string | null; toolCount: number | null } | null;
	/** The state of a sign-in that is starting; null clears one. */
	oauthState?: string | null;
}

/** Insert the connection, or replace the same account's row at the same address. */
export async function saveToolServer(supabase: SupabaseClient, userId: string, save: SaveToolServer, now: Date = new Date()): Promise<ToolServerInfo> {
	if (!userId) throw new Error("A tool server needs an account");
	const id = save.id ?? randomUUID();
	const stamp = now.toISOString();
	const { data, error } = await supabase
		.from(TABLE)
		.upsert(
			{
				id,
				user_id: userId,
				label: save.label,
				url: save.url,
				auth_kind: save.authKind,
				header_name: save.authKind === "header" ? (save.headerName ?? null) : null,
				ciphertext: sealSecret(userId, id, save.secret),
				hint: save.hint ?? "",
				status: save.status,
				last_error: save.lastError ? save.lastError.slice(0, MAX_ERROR_CHARS) : null,
				last_verified_at: save.verified ? stamp : null,
				server_info: save.serverInfo ?? null,
				oauth_state_hash: save.oauthState ? oauthStateHash(save.oauthState) : null,
				oauth_started_at: save.oauthState ? stamp : null,
				updated_at: stamp,
			},
			{ onConflict: "id" },
		)
		.select(INFO_COLUMNS)
		.single();
	if (error) {
		if (tableMissing(error)) throw new ToolServersUnavailable("The tool servers table has not been created yet");
		fail("Could not save the tool server", error);
	}
	return toInfo(data as unknown as Raw);
}

/**
 * Keep refreshed OAuth tokens. Guarded on the ciphertext that was read, so two calls refreshing
 * at once do not overwrite each other: false means another call already stored newer tokens.
 */
export async function replaceToolServerSecret(supabase: SupabaseClient, row: ToolServerRow, secret: ToolServerSecret): Promise<boolean> {
	const ciphertext = sealSecret(row.userId, row.info.id, secret);
	let query = supabase.from(TABLE).update({ ciphertext, updated_at: new Date().toISOString() }).eq("user_id", row.userId).eq("id", row.info.id);
	query = row.ciphertext ? query.eq("ciphertext", row.ciphertext) : query.is("ciphertext", null);
	const { data, error } = await query.select("id");
	if (error) {
		if (tableMissing(error)) return false;
		fail("Could not keep the refreshed sign-in", error);
	}
	return Array.isArray(data) && data.length > 0;
}

/** What a check or a call just learned about the connection. */
export async function markToolServer(
	supabase: SupabaseClient,
	userId: string,
	id: string,
	mark:
		| { status: "ok"; serverInfo?: { name: string | null; version: string | null; toolCount: number | null } }
		| { status: "needs_reconnect"; error: string },
): Promise<void> {
	const stamp = new Date().toISOString();
	const patch =
		mark.status === "ok"
			? { status: "ok", last_error: null, last_verified_at: stamp, updated_at: stamp, ...(mark.serverInfo ? { server_info: mark.serverInfo } : {}) }
			: { status: "needs_reconnect", last_error: String(mark.error ?? "").slice(0, MAX_ERROR_CHARS), updated_at: stamp };
	const { error } = await supabase.from(TABLE).update(patch).eq("user_id", userId).eq("id", id);
	if (error && !tableMissing(error)) fail("Could not update the tool server", error);
}

export async function deleteToolServer(supabase: SupabaseClient, userId: string, id: string): Promise<void> {
	const { error } = await supabase.from(TABLE).delete().eq("user_id", userId).eq("id", id);
	if (error && !tableMissing(error)) fail("Could not remove the tool server", error);
}
