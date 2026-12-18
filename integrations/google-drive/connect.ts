/**
 * Connecting a person's own Google Drive to save files in:
 * Google's OAuth code flow with offline access, so the server holds
 * a refresh token and mints a short-lived access token when it writes.
 *
 * The scope is `drive.file` only (D2): the app sees and changes only the
 * files and folders it made, never the rest of the person's Drive, and Google
 * asks for no security assessment. So a destination's folder is one this app
 * makes (./writer.ts), and this connection does not read shared links: those
 * stay on the API key or Google's public pages (./reader.ts).
 *
 * Needs this install's Google OAuth client with the Drive API on:
 * GOOGLE_DRIVE_CLIENT_ID + GOOGLE_DRIVE_CLIENT_SECRET, else the Google sign-in
 * client (GOOGLE_SIGN_IN_CLIENT_ID + GOOGLE_SIGN_IN_CLIENT_SECRET), so one
 * client serves both. Without either, Google Drive is not offered in Settings.
 * Server only: reads env.
 */

import { type NewStorageConnection, type StorageConnect, StorageConnectError } from "@/lib/storage/providers/connect";
import type { FetchLike } from "@/lib/storage/providers/types";

/** Google's token revocation endpoint. */
const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";

export const GOOGLE_DRIVE_SCOPES = ["https://www.googleapis.com/auth/drive.file", "openid", "email"];
export const GOOGLE_DRIVE_START_PATH = "/api/google-drive/auth/start";
export const GOOGLE_DRIVE_CALLBACK_PATH = "/api/google-drive/callback";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REFRESH_MS = 5 * 60_000;

type Stored = { v: 1; refreshToken: string; accessToken: string; expiresAt: string };

/** This install's OAuth client for Drive: its own pair, else the Google sign-in pair (never one name from each). */
export function googleDriveApp(env: Record<string, string | undefined> = process.env): { clientId: string; secret: string } | null {
	for (const prefix of ["GOOGLE_DRIVE_CLIENT", "GOOGLE_SIGN_IN_CLIENT"]) {
		const clientId = env[`${prefix}_ID`]?.trim();
		const secret = env[`${prefix}_SECRET`]?.trim();
		if (clientId && secret) return { clientId, secret };
	}
	return null;
}

/** Where Google sends the person back: GOOGLE_DRIVE_REDIRECT_URI, else this site's own callback. */
export function googleDriveRedirectUri(origin: string, env: Record<string, string | undefined> = process.env): string {
	return env.GOOGLE_DRIVE_REDIRECT_URI?.trim() || `${origin.replace(/\/+$/, "")}${GOOGLE_DRIVE_CALLBACK_PATH}`;
}

/** Google's sign-in page for this install's client. `state` comes back to the callback untouched. */
export function googleDriveAuthorizeUrl(opts: { clientId: string; redirectUri: string; state: string }): string {
	const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
	u.searchParams.set("client_id", opts.clientId);
	u.searchParams.set("response_type", "code");
	u.searchParams.set("redirect_uri", opts.redirectUri);
	u.searchParams.set("scope", GOOGLE_DRIVE_SCOPES.join(" "));
	u.searchParams.set("access_type", "offline");
	// Pick the Google account each time (a person may connect more than one Drive), and consent:
	// a refresh token is only sent on consent, and connecting again must work.
	u.searchParams.set("prompt", "select_account consent");
	u.searchParams.set("include_granted_scopes", "true");
	u.searchParams.set("state", opts.state);
	return u.href;
}

async function token(body: Record<string, string>, doFetch: FetchLike): Promise<{ status: number; json: Record<string, unknown> }> {
	const app = googleDriveApp();
	if (!app) throw new StorageConnectError("not_configured", "Google Drive sign-in is not set up on this site.");
	const res = await doFetch(TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ ...body, client_id: app.clientId, client_secret: app.secret }).toString(),
	});
	return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

function expiry(expiresIn: unknown): string {
	const seconds = typeof expiresIn === "number" && expiresIn > 0 ? expiresIn : 3600;
	return new Date(Date.now() + seconds * 1000).toISOString();
}

/** The claims of an ID token Google's own token endpoint just answered (no signature check needed). */
function idClaims(idToken: unknown): { sub?: string; email?: string } {
	if (typeof idToken !== "string") return {};
	try {
		const part = idToken.split(".")[1] ?? "";
		return JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
	} catch {
		return {};
	}
}

/** The callback's half: swap the code for tokens and name the account. Throws StorageConnectError. */
export async function googleDriveConnectionFromCode(
	code: string,
	redirectUri: string,
	doFetch: FetchLike = (i, init) => fetch(i, init),
): Promise<NewStorageConnection> {
	const { status, json } = await token({ grant_type: "authorization_code", code, redirect_uri: redirectUri }, doFetch);
	const accessToken = typeof json.access_token === "string" ? json.access_token : "";
	const refreshToken = typeof json.refresh_token === "string" ? json.refresh_token : "";
	const claims = idClaims(json.id_token);
	const scopes = typeof json.scope === "string" ? json.scope.split(/\s+/).filter(Boolean) : [];
	if (status !== 200 || !accessToken || !refreshToken || !claims.sub) {
		throw new StorageConnectError(
			status === 400 ? "invalid" : "provider",
			status === 400 ? "Google did not accept that sign-in. Try connecting again." : `Google sign-in failed (${status}).`,
		);
	}
	if (!scopes.includes(GOOGLE_DRIVE_SCOPES[0])) {
		throw new StorageConnectError("invalid", "Google Drive was connected without leave to save files. Connect again and tick the Drive box.");
	}
	const stored: Stored = { v: 1, refreshToken, accessToken, expiresAt: expiry(json.expires_in) };
	return {
		accountId: claims.sub,
		displayName: claims.email || "Google Drive",
		method: "oauth",
		stored,
		scopes,
	};
}

export const googleDriveConnect: StorageConnect = {
	provider: "google_drive",

	async methods() {
		return [{ id: "oauth", available: Boolean(googleDriveApp()), startPath: GOOGLE_DRIVE_START_PATH }];
	},

	async credentials(stored, ctx) {
		const s = stored as Stored | null;
		if (!s?.refreshToken) throw new StorageConnectError("needs_reconnect", "This Google Drive connection can no longer be used. Connect Google Drive again.");
		if (s.accessToken && new Date(s.expiresAt).getTime() - Date.now() > REFRESH_MS) {
			return { creds: { googleDrive: { accessToken: s.accessToken } } };
		}
		const doFetch: FetchLike = ctx.fetch ?? ((i, init) => fetch(i, init));
		const { status, json } = await token({ grant_type: "refresh_token", refresh_token: s.refreshToken }, doFetch);
		const accessToken = typeof json.access_token === "string" ? json.access_token : "";
		if (status === 400 || status === 401) {
			// invalid_grant: the person removed access in their Google account, or the token was revoked.
			throw new StorageConnectError("needs_reconnect", "Google no longer accepts this connection. Connect Google Drive again in Settings.");
		}
		if (status !== 200 || !accessToken) throw new StorageConnectError("provider", `Google could not renew the connection (${status}).`);
		return { creds: { googleDrive: { accessToken } }, stored: { ...s, accessToken, expiresAt: expiry(json.expires_in) } satisfies Stored };
	},

	/** Removed in Settings: Google forgets this app's access to that account (it leaves "Third-party access"). */
	async revoke(stored) {
		const s = stored as Stored | null;
		const tokenToRevoke = s?.refreshToken || s?.accessToken;
		if (!tokenToRevoke) return;
		await fetch(GOOGLE_REVOKE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ token: tokenToRevoke }).toString(),
			signal: AbortSignal.timeout(5000),
		});
	},
};
