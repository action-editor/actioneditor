/**
 * Storage the authorization server needs, as an interface so the protocol
 * logic in lib/oauth/server.ts runs against memory in tests and against
 * Supabase (lib/oauth/supabase-store.ts) in the app. Times are epoch ms.
 */

import type { OAuthScope } from "./scopes";

export interface OAuthClient {
	clientId: string;
	clientName: string;
	redirectUris: string[];
	/** Scopes the client registered for; requests may ask for a subset. */
	scopes: OAuthScope[];
	clientUri: string | null;
	logoUri: string | null;
	softwareId: string | null;
	softwareVersion: string | null;
	createdAt: number;
}

export interface OAuthCodeRecord {
	codeHash: string;
	clientId: string;
	userId: string;
	redirectUri: string;
	scopes: OAuthScope[];
	codeChallenge: string;
	resource: string | null;
	/** Grant id the tokens from this code share; revoked as one when the code is replayed. */
	familyId: string;
	expiresAt: number;
	usedAt: number | null;
}

export interface OAuthTokenRecord {
	id: string;
	familyId: string;
	clientId: string;
	userId: string;
	scopes: OAuthScope[];
	resource: string | null;
	accessHash: string;
	accessExpiresAt: number;
	refreshHash: string;
	refreshExpiresAt: number;
	/** Set when the refresh token was exchanged; a second use is a replay. */
	refreshUsedAt: number | null;
	revokedAt: number | null;
	createdAt: number;
}

export interface OAuthStore {
	insertClient(client: OAuthClient): Promise<void>;
	getClient(clientId: string): Promise<OAuthClient | null>;

	insertCode(code: OAuthCodeRecord): Promise<void>;
	/**
	 * Atomically mark a code used. Returns the stored record and whether it had
	 * already been used before this call; null when no such code exists.
	 */
	consumeCode(codeHash: string, now: number): Promise<{ record: OAuthCodeRecord; alreadyUsed: boolean } | null>;

	insertToken(token: OAuthTokenRecord): Promise<void>;
	findTokenByAccessHash(accessHash: string): Promise<OAuthTokenRecord | null>;
	findTokenByRefreshHash(refreshHash: string): Promise<OAuthTokenRecord | null>;
	/** Compare-and-set: true only for the one call that marked it. */
	markRefreshUsed(tokenId: string, now: number): Promise<boolean>;
	revokeToken(tokenId: string, now: number): Promise<void>;
	revokeFamily(familyId: string, now: number): Promise<void>;
}

/** In-memory store for tests and local experiments. */
export function createMemoryOAuthStore(): OAuthStore & {
	clients: Map<string, OAuthClient>;
	codes: Map<string, OAuthCodeRecord>;
	tokens: Map<string, OAuthTokenRecord>;
} {
	const clients = new Map<string, OAuthClient>();
	const codes = new Map<string, OAuthCodeRecord>();
	const tokens = new Map<string, OAuthTokenRecord>();
	const clone = <T>(v: T): T => structuredClone(v);
	return {
		clients,
		codes,
		tokens,
		async insertClient(client) {
			clients.set(client.clientId, clone(client));
		},
		async getClient(clientId) {
			const c = clients.get(clientId);
			return c ? clone(c) : null;
		},
		async insertCode(code) {
			codes.set(code.codeHash, clone(code));
		},
		async consumeCode(codeHash, now) {
			const rec = codes.get(codeHash);
			if (!rec) return null;
			const alreadyUsed = rec.usedAt !== null;
			const before = clone(rec);
			if (!alreadyUsed) rec.usedAt = now;
			return { record: before, alreadyUsed };
		},
		async insertToken(token) {
			tokens.set(token.id, clone(token));
		},
		async findTokenByAccessHash(accessHash) {
			for (const t of tokens.values()) if (t.accessHash === accessHash) return clone(t);
			return null;
		},
		async findTokenByRefreshHash(refreshHash) {
			for (const t of tokens.values()) if (t.refreshHash === refreshHash) return clone(t);
			return null;
		},
		async markRefreshUsed(tokenId, now) {
			const t = tokens.get(tokenId);
			if (!t || t.refreshUsedAt !== null) return false;
			t.refreshUsedAt = now;
			return true;
		},
		async revokeToken(tokenId, now) {
			const t = tokens.get(tokenId);
			if (t && t.revokedAt === null) t.revokedAt = now;
		},
		async revokeFamily(familyId, now) {
			for (const t of tokens.values()) if (t.familyId === familyId && t.revokedAt === null) t.revokedAt = now;
		},
	};
}
