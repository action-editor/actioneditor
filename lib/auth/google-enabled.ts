/**
 * Whether "Continue with Google" can work on this install, and which way.
 *
 * PUBLIC_AUTH_GOOGLE=1 says the operator wants the button. Two ways can
 * carry it out:
 *
 *   - "supabase": the Supabase project behind the site has its Google
 *     provider on (actioneditor.com). Supabase talks to Google.
 *   - "own": the provider is off, as on an AI Studio Cloud database, where it
 *     cannot be turned on, but this app has a Google OAuth client of its own
 *     (GOOGLE_SIGN_IN_CLIENT_ID / _SECRET, else the Google Drive client). The
 *     app talks to Google itself (lib/auth/google-own.ts).
 *
 * With neither, there is no button: a click would end on Supabase's
 * "Unsupported provider: provider is not enabled". The provider is read from
 * the project's public auth settings (`GET /auth/v1/settings`, anon key),
 * cached for a few minutes.
 */

export type GoogleSignInMode = "supabase" | "own";

const TTL_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 2500;

let cached: { url: string; value: boolean | null; at: number } | null = null;

/** Reads `external.google` from a Supabase `/auth/v1/settings` reply; null when it is not there. */
export function googleFromAuthSettings(body: unknown): boolean | null {
	if (!body || typeof body !== "object") return null;
	const external = (body as { external?: unknown }).external;
	if (!external || typeof external !== "object") return null;
	const google = (external as { google?: unknown }).google;
	return typeof google === "boolean" ? google : null;
}

/** This app's own Google OAuth client, when it has one. */
export function ownGoogleClient(): { clientId: string; clientSecret: string } | null {
	const env = process.env;
	const pairs: [string | undefined, string | undefined][] = [
		[env.GOOGLE_SIGN_IN_CLIENT_ID, env.GOOGLE_SIGN_IN_CLIENT_SECRET],
		[env.GOOGLE_DRIVE_CLIENT_ID, env.GOOGLE_DRIVE_CLIENT_SECRET],
	];
	for (const [id, secret] of pairs) {
		if (id?.trim() && secret?.trim()) return { clientId: id.trim(), clientSecret: secret.trim() };
	}
	return null;
}

/** The backend's Google provider: true, false, or null when it could not be read. */
async function supabaseHasGoogle(): Promise<boolean | null> {
	const url = process.env.PUBLIC_SUPABASE_URL?.replace(/\/+$/, "");
	const key = process.env.PUBLIC_SUPABASE_ANON_KEY;
	if (!url || !key) return false;
	if (cached && cached.url === url && Date.now() - cached.at < TTL_MS) return cached.value;
	let value: boolean | null = null;
	try {
		const res = await fetch(`${url}/auth/v1/settings`, {
			headers: { apikey: key },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (res.ok) value = googleFromAuthSettings(await res.json());
	} catch {
		value = null;
	}
	// A failed read is not cached: the next page load asks again.
	if (value !== null) cached = { url, value, at: Date.now() };
	return value;
}

/** How Google sign-in runs here; null for no Google button. */
export async function googleSignInMode(): Promise<GoogleSignInMode | null> {
	if (process.env.PUBLIC_AUTH_GOOGLE !== "1") return null;
	const backend = await supabaseHasGoogle();
	if (backend === true) return "supabase";
	if (ownGoogleClient()) return "own";
	// Unreadable settings and no client of our own: the switch alone decides, as before.
	return backend === null ? "supabase" : null;
}

export async function googleSignInEnabled(): Promise<boolean> {
	return (await googleSignInMode()) !== null;
}

/** Test seam: forget the cached provider read. */
export function resetGoogleSignInCache(): void {
	cached = null;
}
