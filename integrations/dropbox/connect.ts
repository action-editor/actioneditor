/**
 * Connecting a person's own Dropbox account: the OAuth code flow with offline access, so the server holds a
 * refresh token and mints a short-lived access token when a link is read.
 * Needs this install's Dropbox app (DROPBOX_APP_KEY, DROPBOX_APP_SECRET);
 * without it Dropbox sign-in is not offered.
 *
 * The scopes: account name, file metadata and content, shared links, and
 * writing files (./writer.ts: a destination in Settings). A connection made
 * before writing was asked for still reads; choosing it as a destination asks
 * the person to connect again.
 *
 * Server only: reads env. The reader (./reader.ts) takes the token as an argument.
 */

import {
	type NewStorageConnection,
	type StorageConnect,
	StorageConnectError,
} from "@/lib/storage/providers/connect";
import type { FetchLike } from "@/lib/storage/providers/types";

export const DROPBOX_SCOPES = ["account_info.read", "files.metadata.read", "files.content.read", "files.content.write", "sharing.read"];
export const DROPBOX_START_PATH = "/api/dropbox/auth/start";
export const DROPBOX_CALLBACK_PATH = "/api/dropbox/callback";

const TOKEN_URL = "https://api.dropboxapi.com/oauth2/token";
/** Refresh an access token with less than this left. */
const REFRESH_MS = 5 * 60_000;

type Stored = { v: 1; refreshToken: string; accessToken: string; expiresAt: string };

export function dropboxApp(env: Record<string, string | undefined> = process.env): { key: string; secret: string } | null {
	const key = env.DROPBOX_APP_KEY?.trim();
	const secret = env.DROPBOX_APP_SECRET?.trim();
	return key && secret ? { key, secret } : null;
}

/** Where Dropbox sends the person back: DROPBOX_REDIRECT_URI, else this site's own callback. */
export function dropboxRedirectUri(origin: string, env: Record<string, string | undefined> = process.env): string {
	return env.DROPBOX_REDIRECT_URI?.trim() || `${origin.replace(/\/+$/, "")}${DROPBOX_CALLBACK_PATH}`;
}

/** Dropbox's sign-in page for this install's app. `state` comes back to the callback untouched. */
export function dropboxAuthorizeUrl(opts: { appKey: string; redirectUri: string; state: string }): string {
	const u = new URL("https://www.dropbox.com/oauth2/authorize");
	u.searchParams.set("client_id", opts.appKey);
	u.searchParams.set("response_type", "code");
	u.searchParams.set("token_access_type", "offline");
	u.searchParams.set("redirect_uri", opts.redirectUri);
	u.searchParams.set("scope", DROPBOX_SCOPES.join(" "));
	u.searchParams.set("state", opts.state);
	return u.href;
}

async function token(body: Record<string, string>, doFetch: FetchLike): Promise<{ status: number; json: Record<string, unknown> }> {
	const app = dropboxApp();
	if (!app) throw new StorageConnectError("not_configured", "Dropbox sign-in is not set up on this site.");
	const res = await doFetch(TOKEN_URL, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Authorization: `Basic ${Buffer.from(`${app.key}:${app.secret}`).toString("base64")}`,
		},
		body: new URLSearchParams(body).toString(),
	});
	const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	return { status: res.status, json };
}

function expiry(expiresIn: unknown): string {
	const seconds = typeof expiresIn === "number" && expiresIn > 0 ? expiresIn : 4 * 3600;
	return new Date(Date.now() + seconds * 1000).toISOString();
}

/** The callback's half: swap the code for tokens and name the account. Throws StorageConnectError. */
export async function dropboxConnectionFromCode(
	code: string,
	redirectUri: string,
	doFetch: FetchLike = (i, init) => fetch(i, init),
): Promise<NewStorageConnection> {
	const { status, json } = await token({ grant_type: "authorization_code", code, redirect_uri: redirectUri }, doFetch);
	const accessToken = typeof json.access_token === "string" ? json.access_token : "";
	const refreshToken = typeof json.refresh_token === "string" ? json.refresh_token : "";
	const accountId = typeof json.account_id === "string" ? json.account_id : "";
	if (status !== 200 || !accessToken || !refreshToken || !accountId) {
		throw new StorageConnectError(
			status === 400 ? "invalid" : "provider",
			status === 400 ? "Dropbox did not accept that sign-in. Try connecting again." : `Dropbox sign-in failed (${status}).`,
		);
	}
	// The name is for the list in Settings; the connection works without it.
	let displayName = "Dropbox";
	try {
		const res = await doFetch("https://api.dropboxapi.com/2/users/get_current_account", {
			method: "POST",
			headers: { Authorization: `Bearer ${accessToken}` },
		});
		if (res.ok) {
			const me = (await res.json()) as { email?: string; name?: { display_name?: string } };
			displayName = [me.name?.display_name, me.email && `(${me.email})`].filter(Boolean).join(" ") || displayName;
		}
	} catch {
		/* keep the plain name */
	}
	const stored: Stored = { v: 1, refreshToken, accessToken, expiresAt: expiry(json.expires_in) };
	return {
		accountId,
		displayName,
		method: "oauth",
		stored,
		scopes: typeof json.scope === "string" ? json.scope.split(/\s+/).filter(Boolean) : DROPBOX_SCOPES,
	};
}

export const dropboxConnect: StorageConnect = {
	provider: "dropbox",

	async methods() {
		return [{ id: "oauth", available: Boolean(dropboxApp()), startPath: DROPBOX_START_PATH }];
	},

	async credentials(stored, ctx) {
		const s = stored as Stored | null;
		if (!s?.refreshToken) throw new StorageConnectError("needs_reconnect", "This Dropbox connection can no longer be read. Connect Dropbox again.");
		if (s.accessToken && new Date(s.expiresAt).getTime() - Date.now() > REFRESH_MS) {
			return { creds: { dropbox: { token: s.accessToken } } };
		}
		const doFetch: FetchLike = ctx.fetch ?? ((i, init) => fetch(i, init));
		const { status, json } = await token({ grant_type: "refresh_token", refresh_token: s.refreshToken }, doFetch);
		const accessToken = typeof json.access_token === "string" ? json.access_token : "";
		if (status === 400 || status === 401) {
			// invalid_grant: the person removed the app in Dropbox, or the token was revoked.
			throw new StorageConnectError("needs_reconnect", "Dropbox no longer accepts this connection. Connect Dropbox again in Settings.");
		}
		if (status !== 200 || !accessToken) throw new StorageConnectError("provider", `Dropbox could not renew the connection (${status}).`);
		const next: Stored = { ...s, accessToken, expiresAt: expiry(json.expires_in) };
		return { creds: { dropbox: { token: accessToken } }, stored: next };
	},
};
