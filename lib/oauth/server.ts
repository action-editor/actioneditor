/**
 * Action Editor's OAuth 2.1 authorization server: the protocol rules, with
 * storage injected (lib/oauth/store.ts) so every rule is unit-tested without a
 * database. Routes under app/api/oauth/* are thin wrappers around this.
 *
 * - Public clients only (token_endpoint_auth_method "none"), registered
 *   dynamically (RFC 7591). Redirect URIs match exactly; https is required
 *   except for loopback hosts.
 * - A redirect URI never proves control of the site it names: anyone may
 *   register a client whose redirect URI is on someone else's site, approve it
 *   with their own account and read the code from their own address bar. A
 *   token says which account granted it, nothing about where the client runs.
 *   Whatever needs proof of a site asks the site (integrations/hosts/proof.ts).
 * - Authorization code + PKCE, S256 only. Codes last 5 minutes, are single
 *   use, and a replayed code revokes every token issued from it.
 * - Opaque access tokens (1 h) and refresh tokens (60 d), stored as SHA-256.
 *   Refresh tokens rotate on each use; presenting a used one revokes the
 *   whole grant (reuse detection, OAuth 2.1 §4.3.1).
 *
 * Generalised from the HighLevel-only provider in lib/ghl/external-auth.ts,
 * which is left as it is.
 */

import { randomUUID } from "node:crypto";
import {
	ACCESS_TOKEN_PREFIX,
	AUTH_CODE_PREFIX,
	CLIENT_ID_PREFIX,
	isValidCodeChallenge,
	REFRESH_TOKEN_PREFIX,
	randomToken,
	safeEqual,
	sha256Hex,
	verifyPkceS256,
} from "./crypto";
import { DEFAULT_SCOPE, formatScope, type OAuthScope, OAUTH_SCOPES, parseScope } from "./scopes";
import type { OAuthClient, OAuthStore, OAuthTokenRecord } from "./store";

export const ACCESS_TOKEN_TTL_SEC = 60 * 60;
export const REFRESH_TOKEN_TTL_SEC = 60 * 24 * 60 * 60;
export const AUTH_CODE_TTL_SEC = 5 * 60;
const MAX_REDIRECT_URIS = 10;
const MAX_URI_LENGTH = 2000;

export class OAuthError extends Error {
	constructor(
		readonly error: string,
		readonly description: string,
		readonly status = 400,
	) {
		super(description);
		this.name = "OAuthError";
	}
	toJSON(): { error: string; error_description: string } {
		return { error: this.error, error_description: this.description };
	}
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** https, or http on a loopback host; absolute, no fragment, no credentials. */
export function isAllowedRedirectUri(raw: string): boolean {
	if (typeof raw !== "string" || raw.length > MAX_URI_LENGTH) return false;
	let u: URL;
	try {
		u = new URL(raw);
	} catch {
		return false;
	}
	if (u.hash || raw.includes("#")) return false;
	if (u.username || u.password) return false;
	if (u.protocol === "https:") return true;
	return u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname);
}

function optionalHttpsUrl(v: unknown): string | null {
	if (typeof v !== "string" || !v) return null;
	try {
		const u = new URL(v);
		return u.protocol === "https:" && v.length <= MAX_URI_LENGTH ? v : null;
	} catch {
		return null;
	}
}

function cleanText(v: unknown, max: number): string | null {
	if (typeof v !== "string") return null;
	// Strip control characters; the name is shown on the consent page.
	const s = [...v].filter((ch) => ch.charCodeAt(0) > 31 && ch.charCodeAt(0) !== 127).join("").trim();
	return s ? s.slice(0, max) : null;
}

export interface RegisterResponse {
	client_id: string;
	client_id_issued_at: number;
	client_name: string;
	redirect_uris: string[];
	grant_types: string[];
	response_types: string[];
	token_endpoint_auth_method: "none";
	scope: string;
	client_uri?: string;
	logo_uri?: string;
}

export interface AuthorizeRequest {
	client: OAuthClient;
	redirectUri: string;
	scopes: OAuthScope[];
	state: string | null;
	codeChallenge: string;
	resource: string | null;
}

/** An authorize check that failed: `redirect` says whether the error may go back to the client. */
export type AuthorizeCheck =
	| { ok: true; request: AuthorizeRequest }
	| { ok: false; redirect: false; error: string; description: string }
	| { ok: false; redirect: true; redirectUri: string; state: string | null; error: string; description: string };

export interface TokenResponse {
	access_token: string;
	token_type: "Bearer";
	expires_in: number;
	refresh_token: string;
	scope: string;
}

export interface ResolvedAccessToken {
	userId: string;
	clientId: string;
	scopes: OAuthScope[];
	familyId: string;
	resource: string | null;
}

export interface OAuthServerOptions {
	store: OAuthStore;
	now?: () => number;
}

export function createOAuthServer({ store, now = Date.now }: OAuthServerOptions) {
	async function issueTokens(args: {
		familyId: string;
		clientId: string;
		userId: string;
		scopes: OAuthScope[];
		resource: string | null;
	}): Promise<TokenResponse> {
		const t = now();
		const access = randomToken(ACCESS_TOKEN_PREFIX);
		const refresh = randomToken(REFRESH_TOKEN_PREFIX);
		const record: OAuthTokenRecord = {
			id: randomUUID(),
			familyId: args.familyId,
			clientId: args.clientId,
			userId: args.userId,
			scopes: args.scopes,
			resource: args.resource,
			accessHash: sha256Hex(access),
			accessExpiresAt: t + ACCESS_TOKEN_TTL_SEC * 1000,
			refreshHash: sha256Hex(refresh),
			refreshExpiresAt: t + REFRESH_TOKEN_TTL_SEC * 1000,
			refreshUsedAt: null,
			revokedAt: null,
			createdAt: t,
		};
		await store.insertToken(record);
		return {
			access_token: access,
			token_type: "Bearer",
			expires_in: ACCESS_TOKEN_TTL_SEC,
			refresh_token: refresh,
			scope: formatScope(args.scopes),
		};
	}

	return {
		/** RFC 7591 dynamic registration of a public client. */
		async registerClient(meta: Record<string, unknown>): Promise<RegisterResponse> {
			const uris = meta.redirect_uris;
			if (!Array.isArray(uris) || uris.length === 0) {
				throw new OAuthError("invalid_redirect_uri", "redirect_uris must be a non-empty array.");
			}
			if (uris.length > MAX_REDIRECT_URIS) {
				throw new OAuthError("invalid_redirect_uri", `At most ${MAX_REDIRECT_URIS} redirect URIs.`);
			}
			for (const u of uris) {
				if (typeof u !== "string" || !isAllowedRedirectUri(u)) {
					throw new OAuthError(
						"invalid_redirect_uri",
						"Each redirect URI must be an absolute https URL (http only for localhost or 127.0.0.1) without a fragment.",
					);
				}
			}
			const method = meta.token_endpoint_auth_method ?? "none";
			if (method !== "none") {
				throw new OAuthError(
					"invalid_client_metadata",
					'Only public clients are supported: token_endpoint_auth_method must be "none".',
				);
			}
			const grantTypes = meta.grant_types ?? ["authorization_code", "refresh_token"];
			if (
				!Array.isArray(grantTypes) ||
				grantTypes.some((g) => g !== "authorization_code" && g !== "refresh_token")
			) {
				throw new OAuthError("invalid_client_metadata", "grant_types may hold authorization_code and refresh_token only.");
			}
			const responseTypes = meta.response_types ?? ["code"];
			if (!Array.isArray(responseTypes) || responseTypes.some((r) => r !== "code")) {
				throw new OAuthError("invalid_client_metadata", 'response_types may hold "code" only.');
			}
			let scopes: OAuthScope[] = [...OAUTH_SCOPES];
			if (meta.scope !== undefined) {
				const parsed = typeof meta.scope === "string" ? parseScope(meta.scope) : null;
				if (!parsed || parsed.length === 0) {
					throw new OAuthError("invalid_client_metadata", `scope must be drawn from: ${OAUTH_SCOPES.join(" ")}.`);
				}
				scopes = parsed;
			}
			const client: OAuthClient = {
				clientId: randomToken(CLIENT_ID_PREFIX, 16),
				clientName: cleanText(meta.client_name, 100) ?? "Unnamed app",
				redirectUris: [...new Set(uris as string[])],
				scopes,
				clientUri: optionalHttpsUrl(meta.client_uri),
				logoUri: optionalHttpsUrl(meta.logo_uri),
				softwareId: cleanText(meta.software_id, 200),
				softwareVersion: cleanText(meta.software_version, 100),
				createdAt: now(),
			};
			await store.insertClient(client);
			return {
				client_id: client.clientId,
				client_id_issued_at: Math.floor(client.createdAt / 1000),
				client_name: client.clientName,
				redirect_uris: client.redirectUris,
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
				token_endpoint_auth_method: "none",
				scope: formatScope(client.scopes),
				...(client.clientUri ? { client_uri: client.clientUri } : {}),
				...(client.logoUri ? { logo_uri: client.logoUri } : {}),
			};
		},

		/**
		 * Validate an authorization request. Errors about the client or redirect
		 * URI are never sent to the redirect URI (it is not trusted yet).
		 */
		async checkAuthorizeRequest(params: URLSearchParams): Promise<AuthorizeCheck> {
			const clientId = params.get("client_id") ?? "";
			const redirectUri = params.get("redirect_uri") ?? "";
			const state = params.get("state");
			const client = clientId ? await store.getClient(clientId) : null;
			if (!client) {
				return { ok: false, redirect: false, error: "invalid_client", description: "Unknown client_id." };
			}
			if (!redirectUri || !client.redirectUris.some((u) => safeEqual(u, redirectUri))) {
				return {
					ok: false,
					redirect: false,
					error: "invalid_request",
					description: "redirect_uri does not match a URI this app registered.",
				};
			}
			const fail = (error: string, description: string): AuthorizeCheck => ({
				ok: false,
				redirect: true,
				redirectUri,
				state,
				error,
				description,
			});
			if (params.get("response_type") !== "code") {
				return fail("unsupported_response_type", 'response_type must be "code".');
			}
			const challenge = params.get("code_challenge") ?? "";
			const method = params.get("code_challenge_method") ?? "";
			if (!challenge) return fail("invalid_request", "code_challenge is required (PKCE).");
			if (method !== "S256") return fail("invalid_request", 'code_challenge_method must be "S256".');
			if (!isValidCodeChallenge(challenge)) return fail("invalid_request", "code_challenge is malformed.");
			const rawScope = params.get("scope");
			const parsed = rawScope ? parseScope(rawScope) : DEFAULT_SCOPE.filter((s) => client.scopes.includes(s));
			if (!parsed || parsed.length === 0) return fail("invalid_scope", "Unknown or empty scope.");
			if (parsed.some((s) => !client.scopes.includes(s))) {
				return fail("invalid_scope", "This app did not register for one of the requested scopes.");
			}
			const resource = params.get("resource");
			if (resource !== null) {
				try {
					const u = new URL(resource);
					if (u.hash) throw new Error("fragment");
				} catch {
					return fail("invalid_target", "resource must be an absolute URL without a fragment.");
				}
			}
			return {
				ok: true,
				request: { client, redirectUri, scopes: parsed, state, codeChallenge: challenge, resource },
			};
		},

		/** After consent: mint a single-use code bound to the client, redirect URI, user and PKCE challenge. */
		async issueCode(userId: string, req: AuthorizeRequest): Promise<string> {
			const code = randomToken(AUTH_CODE_PREFIX);
			await store.insertCode({
				codeHash: sha256Hex(code),
				clientId: req.client.clientId,
				userId,
				redirectUri: req.redirectUri,
				scopes: req.scopes,
				codeChallenge: req.codeChallenge,
				resource: req.resource,
				familyId: randomUUID(),
				expiresAt: now() + AUTH_CODE_TTL_SEC * 1000,
				usedAt: null,
			});
			return code;
		},

		/** grant_type=authorization_code */
		async exchangeCode(args: {
			code: string | null;
			clientId: string | null;
			redirectUri: string | null;
			codeVerifier: string | null;
		}): Promise<TokenResponse> {
			if (!args.code || !args.clientId || !args.redirectUri || !args.codeVerifier) {
				throw new OAuthError("invalid_request", "code, client_id, redirect_uri and code_verifier are required.");
			}
			const client = await store.getClient(args.clientId);
			if (!client) throw new OAuthError("invalid_client", "Unknown client_id.", 401);
			// Consumed before any other check: a code gets one try.
			const consumed = await store.consumeCode(sha256Hex(args.code), now());
			if (!consumed) throw new OAuthError("invalid_grant", "Unknown authorization code.");
			const { record, alreadyUsed } = consumed;
			if (alreadyUsed) {
				// Replay: whoever redeemed it first may be an attacker. Revoke the grant.
				await store.revokeFamily(record.familyId, now());
				throw new OAuthError("invalid_grant", "Authorization code was already used.");
			}
			if (record.expiresAt <= now()) throw new OAuthError("invalid_grant", "Authorization code expired.");
			if (!safeEqual(record.clientId, client.clientId)) {
				throw new OAuthError("invalid_grant", "Authorization code was issued to another client.");
			}
			if (!safeEqual(record.redirectUri, args.redirectUri)) {
				throw new OAuthError("invalid_grant", "redirect_uri does not match the authorization request.");
			}
			if (!verifyPkceS256(args.codeVerifier, record.codeChallenge)) {
				throw new OAuthError("invalid_grant", "PKCE verification failed.");
			}
			return issueTokens({
				familyId: record.familyId,
				clientId: client.clientId,
				userId: record.userId,
				scopes: record.scopes,
				resource: record.resource,
			});
		},

		/** grant_type=refresh_token, with rotation and reuse detection. */
		async refresh(args: { refreshToken: string | null; clientId: string | null; scope?: string | null }) {
			if (!args.refreshToken || !args.clientId) {
				throw new OAuthError("invalid_request", "refresh_token and client_id are required.");
			}
			const record = await store.findTokenByRefreshHash(sha256Hex(args.refreshToken));
			if (!record) throw new OAuthError("invalid_grant", "Unknown refresh token.");
			if (!safeEqual(record.clientId, args.clientId)) {
				throw new OAuthError("invalid_grant", "Refresh token was issued to another client.");
			}
			if (record.revokedAt !== null) throw new OAuthError("invalid_grant", "Refresh token was revoked.");
			if (record.refreshUsedAt !== null) {
				await store.revokeFamily(record.familyId, now());
				throw new OAuthError("invalid_grant", "Refresh token was already used; the grant is revoked.");
			}
			if (record.refreshExpiresAt <= now()) throw new OAuthError("invalid_grant", "Refresh token expired.");
			let scopes = record.scopes;
			if (args.scope) {
				const asked = parseScope(args.scope);
				if (!asked || asked.length === 0 || asked.some((s) => !record.scopes.includes(s))) {
					throw new OAuthError("invalid_scope", "A refresh may only narrow the granted scope.");
				}
				scopes = asked;
			}
			// Two requests racing with the same token: only one wins, the other is a reuse.
			if (!(await store.markRefreshUsed(record.id, now()))) {
				await store.revokeFamily(record.familyId, now());
				throw new OAuthError("invalid_grant", "Refresh token was already used; the grant is revoked.");
			}
			return issueTokens({
				familyId: record.familyId,
				clientId: record.clientId,
				userId: record.userId,
				scopes,
				resource: record.resource,
			});
		},

		/**
		 * RFC 7009. A refresh token revokes its whole grant; an access token only
		 * itself. Unknown tokens and another client's tokens are ignored (the
		 * endpoint answers 200 either way).
		 */
		async revoke(args: { token: string | null; clientId: string | null }): Promise<void> {
			if (!args.token) throw new OAuthError("invalid_request", "token is required.");
			if (!args.clientId) throw new OAuthError("invalid_client", "client_id is required.", 401);
			const hash = sha256Hex(args.token);
			const byRefresh = await store.findTokenByRefreshHash(hash);
			if (byRefresh) {
				if (safeEqual(byRefresh.clientId, args.clientId)) await store.revokeFamily(byRefresh.familyId, now());
				return;
			}
			const byAccess = await store.findTokenByAccessHash(hash);
			if (byAccess && safeEqual(byAccess.clientId, args.clientId)) await store.revokeToken(byAccess.id, now());
		},

		/** The user, client and scopes behind a live access token, or null. */
		async resolveAccessToken(token: string): Promise<ResolvedAccessToken | null> {
			if (!token.startsWith(ACCESS_TOKEN_PREFIX)) return null;
			const record = await store.findTokenByAccessHash(sha256Hex(token));
			if (!record || record.revokedAt !== null || record.accessExpiresAt <= now()) return null;
			return {
				userId: record.userId,
				clientId: record.clientId,
				scopes: record.scopes,
				familyId: record.familyId,
				resource: record.resource,
			};
		},
	};
}

export type OAuthServer = ReturnType<typeof createOAuthServer>;
