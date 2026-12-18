/**
 * {@link OAuthStore} on Supabase: tables oauth_clients, oauth_codes and
 * oauth_tokens. Service role
 * only; RLS is on with no policies.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { getServiceSupabase } from "@/lib/supabase/service";
import type { OAuthScope } from "./scopes";
import type { OAuthClient, OAuthCodeRecord, OAuthStore, OAuthTokenRecord } from "./store";

const iso = (ms: number) => new Date(ms).toISOString();
const ms = (v: string | null | undefined) => (v ? Date.parse(v) : null);

type ClientRow = {
	client_id: string;
	client_name: string;
	redirect_uris: string[];
	scopes: string[];
	client_uri: string | null;
	logo_uri: string | null;
	software_id: string | null;
	software_version: string | null;
	created_at: string;
};

type CodeRow = {
	code_hash: string;
	client_id: string;
	user_id: string;
	redirect_uri: string;
	scopes: string[];
	code_challenge: string;
	resource: string | null;
	family_id: string;
	expires_at: string;
	used_at: string | null;
};

type TokenRow = {
	id: string;
	family_id: string;
	client_id: string;
	user_id: string;
	scopes: string[];
	resource: string | null;
	access_hash: string;
	access_expires_at: string;
	refresh_hash: string;
	refresh_expires_at: string;
	refresh_used_at: string | null;
	revoked_at: string | null;
	created_at: string;
};

const toClient = (r: ClientRow): OAuthClient => ({
	clientId: r.client_id,
	clientName: r.client_name,
	redirectUris: r.redirect_uris ?? [],
	scopes: (r.scopes ?? []) as OAuthScope[],
	clientUri: r.client_uri,
	logoUri: r.logo_uri,
	softwareId: r.software_id,
	softwareVersion: r.software_version,
	createdAt: Date.parse(r.created_at),
});

const toCode = (r: CodeRow): OAuthCodeRecord => ({
	codeHash: r.code_hash,
	clientId: r.client_id,
	userId: r.user_id,
	redirectUri: r.redirect_uri,
	scopes: (r.scopes ?? []) as OAuthScope[],
	codeChallenge: r.code_challenge,
	resource: r.resource,
	familyId: r.family_id,
	expiresAt: Date.parse(r.expires_at),
	usedAt: ms(r.used_at),
});

const toToken = (r: TokenRow): OAuthTokenRecord => ({
	id: r.id,
	familyId: r.family_id,
	clientId: r.client_id,
	userId: r.user_id,
	scopes: (r.scopes ?? []) as OAuthScope[],
	resource: r.resource,
	accessHash: r.access_hash,
	accessExpiresAt: Date.parse(r.access_expires_at),
	refreshHash: r.refresh_hash,
	refreshExpiresAt: Date.parse(r.refresh_expires_at),
	refreshUsedAt: ms(r.refresh_used_at),
	revokedAt: ms(r.revoked_at),
	createdAt: Date.parse(r.created_at),
});

function fail(what: string, error: { message: string } | null): never {
	throw new Error(`oauth store: ${what} failed${error ? `: ${error.message}` : ""}`);
}

export function createSupabaseOAuthStore(db: SupabaseClient = getServiceSupabase()): OAuthStore {
	return {
		async insertClient(c) {
			const { error } = await db.from("oauth_clients").insert({
				client_id: c.clientId,
				client_name: c.clientName,
				redirect_uris: c.redirectUris,
				scopes: c.scopes,
				client_uri: c.clientUri,
				logo_uri: c.logoUri,
				software_id: c.softwareId,
				software_version: c.softwareVersion,
				created_at: iso(c.createdAt),
			});
			if (error) fail("insert client", error);
		},
		async getClient(clientId) {
			const { data, error } = await db.from("oauth_clients").select("*").eq("client_id", clientId).maybeSingle();
			if (error) fail("read client", error);
			return data ? toClient(data as ClientRow) : null;
		},
		async insertCode(c) {
			const { error } = await db.from("oauth_codes").insert({
				code_hash: c.codeHash,
				client_id: c.clientId,
				user_id: c.userId,
				redirect_uri: c.redirectUri,
				scopes: c.scopes,
				code_challenge: c.codeChallenge,
				resource: c.resource,
				family_id: c.familyId,
				expires_at: iso(c.expiresAt),
			});
			if (error) fail("insert code", error);
		},
		async consumeCode(codeHash, now) {
			// Compare-and-set on used_at: only one caller gets the row back.
			const { data: won, error } = await db
				.from("oauth_codes")
				.update({ used_at: iso(now) })
				.eq("code_hash", codeHash)
				.is("used_at", null)
				.select("*")
				.maybeSingle();
			if (error) fail("consume code", error);
			if (won) {
				const record = toCode(won as CodeRow);
				return { record: { ...record, usedAt: null }, alreadyUsed: false };
			}
			const { data: existing, error: readError } = await db
				.from("oauth_codes")
				.select("*")
				.eq("code_hash", codeHash)
				.maybeSingle();
			if (readError) fail("read code", readError);
			return existing ? { record: toCode(existing as CodeRow), alreadyUsed: true } : null;
		},
		async insertToken(t) {
			const { error } = await db.from("oauth_tokens").insert({
				id: t.id,
				family_id: t.familyId,
				client_id: t.clientId,
				user_id: t.userId,
				scopes: t.scopes,
				resource: t.resource,
				access_hash: t.accessHash,
				access_expires_at: iso(t.accessExpiresAt),
				refresh_hash: t.refreshHash,
				refresh_expires_at: iso(t.refreshExpiresAt),
				created_at: iso(t.createdAt),
			});
			if (error) fail("insert token", error);
		},
		async findTokenByAccessHash(accessHash) {
			const { data, error } = await db.from("oauth_tokens").select("*").eq("access_hash", accessHash).maybeSingle();
			if (error) fail("read token", error);
			return data ? toToken(data as TokenRow) : null;
		},
		async findTokenByRefreshHash(refreshHash) {
			const { data, error } = await db.from("oauth_tokens").select("*").eq("refresh_hash", refreshHash).maybeSingle();
			if (error) fail("read token", error);
			return data ? toToken(data as TokenRow) : null;
		},
		async markRefreshUsed(tokenId, now) {
			const { data, error } = await db
				.from("oauth_tokens")
				.update({ refresh_used_at: iso(now) })
				.eq("id", tokenId)
				.is("refresh_used_at", null)
				.select("id")
				.maybeSingle();
			if (error) fail("mark refresh used", error);
			return Boolean(data);
		},
		async revokeToken(tokenId, now) {
			const { error } = await db
				.from("oauth_tokens")
				.update({ revoked_at: iso(now) })
				.eq("id", tokenId)
				.is("revoked_at", null);
			if (error) fail("revoke token", error);
		},
		async revokeFamily(familyId, now) {
			const { error } = await db
				.from("oauth_tokens")
				.update({ revoked_at: iso(now) })
				.eq("family_id", familyId)
				.is("revoked_at", null);
			if (error) fail("revoke grant", error);
		},
	};
}
