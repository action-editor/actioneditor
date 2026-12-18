/**
 * OAuth sign-in to a person's tool server: authorization code with PKCE, as the MCP
 * authorization specification (2025-11-25) describes it for a remote server.
 *
 * The protocol is the MCP SDK's own client (`auth` in @modelcontextprotocol/sdk/client/auth.js):
 * protected-resource metadata (RFC 9728), authorization-server metadata (RFC 8414, then OpenID
 * discovery), dynamic client registration (RFC 7591), PKCE with S256, the `resource` parameter
 * (RFC 8707), the code exchange and the refresh. It also binds a registration and a refresh
 * token to the authorization server that issued them and will not present them to another.
 *
 * What this file adds: the SDK is given a fetch that goes through our guard (lib/tool-servers/
 * net.ts), its state is one plain object we keep sealed on the connection's row, the
 * authorization address must be https before a browser is sent to it, and a server that does
 * not say it supports PKCE with S256 is refused (the SDK lets that pass).
 *
 * A request runs in a serverless function, so nothing here redirects anyone: starting a sign-in
 * answers the address to open, and the callback route finishes it.
 *
 * Server only.
 */
import { auth, type OAuthClientProvider, type OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { type FetchLike, ToolServerError } from "./net";

/** Everything the OAuth client remembers for one connection. Kept sealed; never leaves the server. */
export interface OAuthKept {
	clientInformation?: OAuthClientInformationMixed;
	tokens?: OAuthTokens;
	discovery?: OAuthDiscoveryState;
	/** Held only between starting a sign-in and its callback. */
	codeVerifier?: string;
	/** When the access token stops working (ms since 1970), when the server said how long it lasts. */
	expiresAt?: number;
}

/** The name the vendor's consent page shows. */
export const OAUTH_CLIENT_NAME = "Action Editor";

function clientMetadata(redirectUrl: string, clientUri: string): OAuthClientMetadata {
	return {
		client_name: OAUTH_CLIENT_NAME,
		client_uri: clientUri,
		redirect_uris: [redirectUrl],
		grant_types: ["authorization_code", "refresh_token"],
		response_types: ["code"],
		// A public client: PKCE proves the exchange, and no client secret has to be kept.
		token_endpoint_auth_method: "none",
	};
}

class KeptProvider implements OAuthClientProvider {
	authorizationUrl: URL | null = null;
	constructor(
		readonly kept: OAuthKept,
		private readonly redirect: string,
		private readonly stateValue: string | undefined,
		private readonly now: () => number,
	) {}
	get redirectUrl(): string {
		return this.redirect;
	}
	get clientMetadata(): OAuthClientMetadata {
		return clientMetadata(this.redirect, new URL(this.redirect).origin);
	}
	state(): string {
		return this.stateValue ?? "";
	}
	clientInformation(): OAuthClientInformationMixed | undefined {
		return this.kept.clientInformation;
	}
	saveClientInformation(info: OAuthClientInformationMixed): void {
		this.kept.clientInformation = info;
	}
	tokens(): OAuthTokens | undefined {
		return this.kept.tokens;
	}
	saveTokens(tokens: OAuthTokens): void {
		// A refresh that returns no new refresh token keeps the one it used.
		const refresh = tokens.refresh_token ?? this.kept.tokens?.refresh_token;
		this.kept.tokens = { ...tokens, ...(refresh ? { refresh_token: refresh } : {}) };
		const lasts = typeof tokens.expires_in === "number" && Number.isFinite(tokens.expires_in) ? tokens.expires_in : null;
		if (lasts !== null && lasts > 0) this.kept.expiresAt = this.now() + lasts * 1000;
		else delete this.kept.expiresAt;
		delete this.kept.codeVerifier;
	}
	redirectToAuthorization(url: URL): void {
		this.authorizationUrl = url;
	}
	saveCodeVerifier(verifier: string): void {
		this.kept.codeVerifier = verifier;
	}
	codeVerifier(): string {
		if (!this.kept.codeVerifier) throw new Error("No sign-in is in progress for this connection");
		return this.kept.codeVerifier;
	}
	discoveryState(): OAuthDiscoveryState | undefined {
		return this.kept.discovery;
	}
	saveDiscoveryState(state: OAuthDiscoveryState): void {
		this.kept.discovery = state;
	}
}

export interface OAuthDeps {
	fetch: FetchLike;
	now?: () => number;
}

/** A sentence for a failed OAuth step. The server's own words are not passed on. */
function oauthFailure(err: unknown, what: string): ToolServerError {
	if (err instanceof ToolServerError) return err;
	return new ToolServerError("protocol", `${what} The server's sign-in did not answer the way the MCP specification describes.`);
}

function supportsS256(kept: OAuthKept): boolean {
	const methods = (kept.discovery?.authorizationServerMetadata as { code_challenge_methods_supported?: unknown } | undefined)?.code_challenge_methods_supported;
	return Array.isArray(methods) && methods.includes("S256");
}

/**
 * Start a sign-in: discover the server's authorization server, register with it (or reuse a
 * registration kept from before, when it is the same authorization server), and work out the
 * address the person must open. Nothing is authorized yet.
 */
export async function startOAuthSignIn(
	opts: {
		serverUrl: string;
		redirectUrl: string;
		state: string;
		/** A registration and discovery kept from an earlier sign-in to the same row. Its tokens are not reused. */
		seed?: OAuthKept;
		/** From the server's 401, when it sent them. */
		scope?: string;
		resourceMetadataUrl?: URL;
	},
	deps: OAuthDeps,
): Promise<{ authorizationUrl: string; kept: OAuthKept }> {
	const kept: OAuthKept = opts.seed?.clientInformation ? { clientInformation: opts.seed.clientInformation } : {};
	const provider = new KeptProvider(kept, opts.redirectUrl, opts.state, deps.now ?? Date.now);
	let outcome: string;
	try {
		outcome = await auth(provider, {
			serverUrl: opts.serverUrl,
			...(opts.scope ? { scope: opts.scope } : {}),
			...(opts.resourceMetadataUrl ? { resourceMetadataUrl: opts.resourceMetadataUrl } : {}),
			fetchFn: deps.fetch,
		});
	} catch (err) {
		throw oauthFailure(err, "The sign-in could not be started.");
	}
	const url = provider.authorizationUrl;
	if (outcome !== "REDIRECT" || !url) throw new ToolServerError("protocol", "The sign-in could not be started.");
	if (url.protocol !== "https:") throw new ToolServerError("refused", "The server's sign-in page is not an https address, so it was not opened.");
	if (!supportsS256(kept)) {
		throw new ToolServerError("protocol", "The server's sign-in does not say it supports PKCE (S256), so it was not used.");
	}
	if (url.searchParams.get("state") !== opts.state || !kept.codeVerifier) {
		throw new ToolServerError("protocol", "The sign-in could not be started.");
	}
	return { authorizationUrl: url.toString(), kept };
}

/** Exchange the code the callback received. Throws when the server refuses it. */
export async function finishOAuthSignIn(
	opts: { serverUrl: string; redirectUrl: string; kept: OAuthKept; code: string },
	deps: OAuthDeps,
): Promise<OAuthKept> {
	const kept: OAuthKept = { ...opts.kept };
	const provider = new KeptProvider(kept, opts.redirectUrl, undefined, deps.now ?? Date.now);
	let outcome: string;
	try {
		outcome = await auth(provider, { serverUrl: opts.serverUrl, authorizationCode: opts.code, fetchFn: deps.fetch });
	} catch (err) {
		throw oauthFailure(err, "The sign-in could not be finished.");
	}
	if (outcome !== "AUTHORIZED" || !kept.tokens?.access_token) throw new ToolServerError("protocol", "The sign-in could not be finished.");
	return kept;
}

/** Whether the access token is still good for at least a minute, as far as the server said. */
export function accessTokenFresh(kept: OAuthKept, now: number = Date.now()): boolean {
	if (!kept.tokens?.access_token) return false;
	if (typeof kept.expiresAt !== "number") return true;
	return kept.expiresAt - now > 60_000;
}

/**
 * A new access token from the refresh token. Null when the person has to sign in again (no
 * refresh token, or the authorization server refused it). A server that could not be reached
 * throws, so a passing outage does not mark the connection as broken.
 */
export async function refreshOAuth(opts: { serverUrl: string; redirectUrl: string; kept: OAuthKept }, deps: OAuthDeps): Promise<OAuthKept | null> {
	if (!opts.kept.tokens?.refresh_token || !opts.kept.clientInformation) return null;
	const kept: OAuthKept = { ...opts.kept };
	const provider = new KeptProvider(kept, opts.redirectUrl, "refresh", deps.now ?? Date.now);
	// The SDK treats a refresh it could not send like one that was refused. They are told apart
	// here: an unreachable or failing authorization server is an outage, not a lost sign-in.
	let outage: ToolServerError | null = null;
	const watched: FetchLike = async (url, init) => {
		try {
			const res = await deps.fetch(url, init);
			if (res.status >= 500) outage = new ToolServerError("unreachable", "The server's sign-in service is not answering. Try again.");
			return res;
		} catch (err) {
			outage = err instanceof ToolServerError ? err : new ToolServerError("unreachable", "The server's sign-in service could not be reached.");
			throw err;
		}
	};
	let outcome: string;
	try {
		outcome = await auth(provider, { serverUrl: opts.serverUrl, fetchFn: watched });
	} catch {
		if (outage) throw outage;
		return null;
	}
	if (outage) throw outage;
	if (outcome !== "AUTHORIZED" || !kept.tokens?.access_token) return null;
	delete kept.codeVerifier;
	return kept;
}

/** Every secret in the kept state, for taking them out of anything a server echoes back. */
export function oauthSecrets(kept: OAuthKept | undefined): string[] {
	if (!kept) return [];
	const info = kept.clientInformation as { client_secret?: unknown } | undefined;
	return [kept.tokens?.access_token, kept.tokens?.refresh_token, kept.tokens?.id_token, info?.client_secret, kept.codeVerifier].filter(
		(v): v is string => typeof v === "string" && v.length > 0,
	);
}
