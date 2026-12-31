/**
 * GoHighLevel API client: OAuth token exchange, refresh, location tokens, and
 * authenticated fetch wrapper with automatic token renewal.
 */

import { createClient } from "@supabase/supabase-js";
import { supabaseFetch } from "@/lib/supabase/fetch";
import { serviceRoleKey } from "@/lib/supabase/service-role-key";
import { usableLocation } from "@/lib/ghl/location-access";
import { isSharedGhlLocation, requireSharedGhlLocationId, sharedGhlLocationId } from "@/lib/ghl/shared-location";

const GHL_API_BASE =
	process.env.GHL_API_BASE || "https://services.leadconnectorhq.com";
const GHL_CLIENT_ID = process.env.GHL_CLIENT_ID!;
const GHL_CLIENT_SECRET = process.env.GHL_CLIENT_SECRET!;
const GHL_REDIRECT_URI = process.env.GHL_REDIRECT_URI!;

const API_VERSION = "v3";

function getSupabase() {
	const url = process.env.PUBLIC_SUPABASE_URL;
	const key = serviceRoleKey();
	if (!url || !key) throw new Error("Supabase not configured");
	return createClient(url, key, { global: { fetch: supabaseFetch } });
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface GhlTokenResponse {
	access_token: string;
	token_type: string;
	expires_in: number;
	refresh_token: string;
	scope: string;
	userType: "Company" | "Location";
	companyId: string;
	locationId?: string;
	userId?: string;
	isBulkInstallation?: boolean;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * HighLevel sometimes returns locationId with one or more `location/` prefixes
 * (e.g. `location/<id>` or even `location/location/...`).
 * Strip ALL such prefixes so we always store and match on the bare ID.
 */
export function sanitizeLocationId(id: string): string;
export function sanitizeLocationId(id: undefined): undefined;
export function sanitizeLocationId(id: string | undefined): string | undefined;
export function sanitizeLocationId(id: string | undefined): string | undefined {
	if (!id) return id;
	return id.replace(/^(?:location\/)+/, "");
}

/**
 * Sanitize locationId (and any other known quirks) on a GHL token response
 * so downstream code always gets clean values.
 */
function sanitizeTokenResponse(data: GhlTokenResponse): GhlTokenResponse {
	if (data.locationId) {
		data.locationId = sanitizeLocationId(data.locationId);
	}
	return data;
}

// ---------------------------------------------------------------------------
// Token exchange helpers
// ---------------------------------------------------------------------------

export async function exchangeCodeForToken(
	code: string,
	userType: "Company" | "Location",
): Promise<GhlTokenResponse> {
	const res = await fetch(`${GHL_API_BASE}/oauth/token`, {
		method: "POST",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/x-www-form-urlencoded",
		},
		body: new URLSearchParams({
			client_id: GHL_CLIENT_ID,
			client_secret: GHL_CLIENT_SECRET,
			grant_type: "authorization_code",
			code,
			user_type: userType,
			redirect_uri: GHL_REDIRECT_URI,
		}),
	});

	if (!res.ok) {
		const err = await res.text();
		throw new Error(`GHL token exchange failed: ${res.status} ${err}`);
	}

	const data = (await res.json()) as GhlTokenResponse;
	return sanitizeTokenResponse(data);
}

/**
 * HighLevel refused the refresh_token itself (`invalid_grant`): "Location is not
 * active", "Invalid refresh token". Retrying the same token cannot help: a
 * location is minted a new one from its agency connection when that still
 * works, and is otherwise reactivated in HighLevel and reconnected.
 */
export class GhlGrantRevokedError extends Error {
	readonly status: number;
	readonly description: string;
	constructor(status: number, body: string, description: string) {
		super(`GHL token refresh failed: ${status} ${body}`);
		this.name = "GhlGrantRevokedError";
		this.status = status;
		this.description = description;
	}
}

function grantRevoked(status: number, body: string): GhlGrantRevokedError | null {
	if (status !== 400 && status !== 401) return null;
	try {
		const parsed = JSON.parse(body) as { error?: unknown; error_description?: unknown };
		if (parsed.error !== "invalid_grant") return null;
		return new GhlGrantRevokedError(status, body, String(parsed.error_description ?? ""));
	} catch {
		return null;
	}
}

export async function refreshAccessToken(
	refreshToken: string,
	userType: "Company" | "Location",
): Promise<GhlTokenResponse> {
	const res = await fetch(`${GHL_API_BASE}/oauth/token`, {
		method: "POST",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/x-www-form-urlencoded",
		},
		body: new URLSearchParams({
			client_id: GHL_CLIENT_ID,
			client_secret: GHL_CLIENT_SECRET,
			grant_type: "refresh_token",
			refresh_token: refreshToken,
			user_type: userType,
			redirect_uri: GHL_REDIRECT_URI,
		}),
	});

	if (!res.ok) {
		const err = await res.text();
		throw grantRevoked(res.status, err) ?? new Error(`GHL token refresh failed: ${res.status} ${err}`);
	}

	const data = (await res.json()) as GhlTokenResponse;
	return sanitizeTokenResponse(data);
}

/**
 * HighLevel removed `/oauth/locationToken` from API version v3 ("This endpoint
 * was removed in version v3. Please use a version before v3."), so this one
 * call pins the dated version the rest of the OAuth endpoints still accept.
 */
const LOCATION_TOKEN_API_VERSION = "2021-07-28";

export async function getLocationTokenFromAgency(
	agencyAccessToken: string,
	companyId: string,
	locationId: string,
): Promise<GhlTokenResponse> {
	const res = await fetch(`${GHL_API_BASE}/oauth/locationToken`, {
		method: "POST",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
			Version: LOCATION_TOKEN_API_VERSION,
			Authorization: `Bearer ${agencyAccessToken}`,
		},
		body: JSON.stringify({ companyId, locationId }),
	});

	if (!res.ok) {
		const err = await res.text();
		throw new Error(`GHL location token failed: ${res.status} ${err}`);
	}

	const data = (await res.json()) as GhlTokenResponse;
	return sanitizeTokenResponse(data);
}

// ---------------------------------------------------------------------------
// DB-backed token helpers
// ---------------------------------------------------------------------------

/**
 * Placeholder values of a `ghl_locations` row that a first visit made (`link.ts`)
 * before the actual GHL OAuth install completes.
 * Sending these to /oauth/token returns a 401 ("Invalid refresh token") that
 * looks like a generic auth failure but actually means "this connection was
 * never finished".
 */
const PLACEHOLDER_TOKENS = new Set(["pending", "pending-link"]);

function isPlaceholderToken(t: string | null | undefined): boolean {
	return !t || PLACEHOLDER_TOKENS.has(t);
}

// ---------------------------------------------------------------------------
// Token-refresh lease
// ---------------------------------------------------------------------------
// HighLevel rotates the refresh_token on every refresh and invalidates the old
// one immediately. If two devices refresh the same location concurrently, the
// loser persists a stale refresh_token and the user gets locked out. We
// serialize refreshes with a short compare-and-set lease on
// ghl_locations.token_refreshing_until. A waiter that can't acquire the lease
// waits for the holder to publish a fresh access_token instead of refreshing
// itself (which would double-rotate and cause the lockout we're preventing).

const REFRESH_LEASE_TTL_MS = 30_000;
const REFRESH_WAIT_MAX_MS = 25_000;
const REFRESH_EXPIRY_BUFFER_MS = 5 * 60 * 1000;

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

async function acquireRefreshLease(
	supabase: ReturnType<typeof getSupabase>,
	id: string,
	force = false,
): Promise<boolean> {
	const nowIso = new Date().toISOString();
	const untilIso = new Date(Date.now() + REFRESH_LEASE_TTL_MS).toISOString();
	let q = supabase
		.from("ghl_locations")
		.update({ token_refreshing_until: untilIso })
		.eq("id", id);
	if (!force) {
		q = q.or(`token_refreshing_until.is.null,token_refreshing_until.lt.${nowIso}`);
	}
	const { data } = await q.select("id").maybeSingle();
	return !!data;
}

async function releaseRefreshLease(
	supabase: ReturnType<typeof getSupabase>,
	id: string,
): Promise<void> {
	try {
		await supabase
			.from("ghl_locations")
			.update({ token_refreshing_until: null })
			.eq("id", id);
	} catch {
		/* best-effort; the TTL frees it otherwise */
	}
}

/**
 * Wait for the lease holder to publish a fresh access_token. Returns the token
 * if one becomes available, or null if the holder released the lease without a
 * usable token (caller should then refresh itself) or we timed out. The `old`
 * token does not count, though it has not run out.
 */
async function waitForFreshToken(
	supabase: ReturnType<typeof getSupabase>,
	id: string,
	old?: string,
): Promise<string | null> {
	const start = Date.now();
	while (Date.now() - start < REFRESH_WAIT_MAX_MS) {
		await sleep(1000);
		const { data } = await supabase
			.from("ghl_locations")
			.select("access_token, token_expires_at, token_refreshing_until")
			.eq("id", id)
			.maybeSingle();
		if (!data) return null;
		const exp = new Date(data.token_expires_at).getTime();
		const stillLocked =
			!!data.token_refreshing_until &&
			new Date(data.token_refreshing_until).getTime() > Date.now();
		if (data.access_token !== old && Date.now() < exp - REFRESH_EXPIRY_BUFFER_MS) {
			return data.access_token;
		}
		// Lease released but token still stale → let the caller refresh.
		if (!stillLocked) return null;
	}
	return null;
}

/**
 * After HighLevel refuses a location's refresh_token, mint a new location token
 * from the parent agency (Company) connection, the way locations/activate does.
 * A refresh_token can die while the location is still installed (both of ours
 * did on 2026-10-20 under a healthy agency connection); minting replaces it.
 * Returns null when there is no usable agency token or HighLevel refuses the
 * mint too — the location really is gone, and the caller deactivates it.
 * `renewLocationToken` mints this way too, for a permission allowed since.
 *
 * Like deactivateRevokedLocation, the write only lands if the row still holds
 * the refused refresh_token.
 */
async function remintFromAgency(
	supabase: ReturnType<typeof getSupabase>,
	id: string,
	connectionId: string | null,
	locationId: string | null,
	refusedRefreshToken: string,
): Promise<string | null> {
	if (!connectionId || !locationId) return null;
	const { data: conn } = await supabase
		.from("ghl_connections")
		.select("company_id, user_type, access_token, token_expires_at, revoked_at")
		.eq("id", connectionId)
		.maybeSingle();
	if (
		!conn ||
		conn.user_type !== "Company" ||
		conn.revoked_at ||
		isPlaceholderToken(conn.access_token) ||
		Date.now() >= new Date(conn.token_expires_at).getTime()
	) {
		return null;
	}

	let minted: GhlTokenResponse;
	try {
		minted = await getLocationTokenFromAgency(conn.access_token, conn.company_id, locationId);
	} catch (err) {
		console.warn(
			`[ghl] could not mint a new token for location ${locationId} from its agency connection:`,
			err instanceof Error ? err.message : err,
		);
		return null;
	}
	if (!minted.access_token || !minted.refresh_token) return null;

	const { data: saved } = await supabase
		.from("ghl_locations")
		.update({
			access_token: minted.access_token,
			refresh_token: minted.refresh_token,
			token_expires_at: new Date(Date.now() + minted.expires_in * 1000).toISOString(),
			token_refreshing_until: null,
			updated_at: new Date().toISOString(),
		})
		.eq("id", id)
		.eq("refresh_token", refusedRefreshToken)
		.select("id")
		.maybeSingle();
	if (!saved) return null;
	console.log(`[ghl] location ${locationId} was given a new token from its agency connection`);
	return minted.access_token;
}

/**
 * A new token for a location from its agency's connection, for a permission the agency allowed when it
 * installed the app again: refreshing a token never adds one. Null when the agency's connection does not
 * hold the permission either, or gave no token.
 */
export async function renewLocationToken(ghlLocationDbId: string, permission: string): Promise<string | null> {
	const supabase = getSupabase();
	const { data: loc } = await supabase
		.from("ghl_locations")
		.select("connection_id, location_id, access_token, refresh_token")
		.eq("id", ghlLocationDbId)
		.eq("is_active", true)
		.maybeSingle();
	if (!loc?.connection_id) return null;
	const { data: conn } = await supabase.from("ghl_connections").select("scopes").eq("id", loc.connection_id).maybeSingle();
	if (!String(conn?.scopes ?? "").split(/\s+/).includes(permission)) return null;
	// Another request is at the same row: what it leaves there is as good.
	if (!(await acquireRefreshLease(supabase, ghlLocationDbId))) return waitForFreshToken(supabase, ghlLocationDbId, loc.access_token);
	const minted = await remintFromAgency(supabase, ghlLocationDbId, loc.connection_id, loc.location_id, loc.refresh_token);
	if (!minted) await releaseRefreshLease(supabase, ghlLocationDbId);
	return minted;
}

/**
 * After HighLevel revokes a location's grant, mark the row inactive — as the
 * uninstall webhook does — so callers stop refreshing a dead token on every
 * request and fall back (uploads go to Supabase). Reconnecting the location
 * sets it active again.
 *
 * The row is only touched if it still holds the refresh_token that was refused:
 * if another request rotated it meanwhile, its fresh access token is returned
 * instead and nothing is deactivated.
 */
async function deactivateRevokedLocation(
	supabase: ReturnType<typeof getSupabase>,
	id: string,
	label: string,
	refusedRefreshToken: string,
	err: GhlGrantRevokedError,
): Promise<string | null> {
	const { data: now } = await supabase
		.from("ghl_locations")
		.select("access_token, refresh_token, token_expires_at")
		.eq("id", id)
		.maybeSingle();
	if (now && now.refresh_token !== refusedRefreshToken) {
		const valid = Date.now() < new Date(now.token_expires_at).getTime() - REFRESH_EXPIRY_BUFFER_MS;
		return valid ? now.access_token : null;
	}
	const { data: deactivated } = await supabase
		.from("ghl_locations")
		.update({ is_active: false, updated_at: new Date().toISOString() })
		.eq("id", id)
		.eq("refresh_token", refusedRefreshToken)
		.select("id")
		.maybeSingle();
	if (deactivated) {
		console.error(
			`[ghl] HighLevel revoked location ${label} ("${err.description}") — marked inactive. Reactivate it in HighLevel and reconnect it to resume GHL storage.`,
		);
	}
	return null;
}

/**
 * The agency's own token for a location's install: the Company connection the location was connected
 * through, while it is valid (token-refresh-sweep.ts keeps it so; nothing is refreshed here). Null when
 * the location was connected on its own, or the agency connection was revoked or ran out.
 */
export async function getAgencyTokenForLocation(ghlLocationDbId: string): Promise<string | null> {
	const supabase = getSupabase();
	const { data: loc } = await supabase
		.from("ghl_locations")
		.select("connection_id")
		.eq("id", ghlLocationDbId)
		.eq("is_active", true)
		.maybeSingle();
	if (!loc?.connection_id) return null;
	const { data: conn } = await supabase
		.from("ghl_connections")
		.select("user_type, access_token, token_expires_at, revoked_at")
		.eq("id", loc.connection_id)
		.maybeSingle();
	if (!conn || conn.user_type !== "Company" || conn.revoked_at || isPlaceholderToken(conn.access_token)) return null;
	return Date.now() < new Date(conn.token_expires_at).getTime() ? conn.access_token : null;
}

/**
 * Returns a valid access token for a ghl_locations row, refreshing if needed.
 *
 * HighLevel OAuth notes:
 *   - access_token  → 24h
 *   - refresh_token → up to 1 year, but **rotates on every refresh**.
 *     The old refresh_token is invalidated immediately (or after a short grace
 *     period). If we ever fail to persist the rotated value, the next call
 *     here sends a stale token and HighLevel returns 401, locking the user
 *     out until they reconnect.
 *
 * To make that lockout impossible we:
 *   1. Refuse to call /oauth/token with a placeholder refresh_token (never
 *      had a real token; user needs to install the GHL app first).
 *   2. Validate the refresh response actually contains both an access_token
 *      AND a refresh_token; if rotation didn't happen, keep the existing one.
 *   3. Throw if the DB write fails — better to surface the error to the caller
 *      than to silently return an access_token whose paired refresh_token was
 *      never persisted.
 */
export async function getValidLocationToken(
	ghlLocationDbId: string,
	/** Refresh when the token expires within this long. The cron passes hours. */
	{ refreshWithinMs = REFRESH_EXPIRY_BUFFER_MS }: { refreshWithinMs?: number } = {},
): Promise<string> {
	const supabase = getSupabase();

	const { data: loc, error } = await supabase
		.from("ghl_locations")
		.select(
			"id, location_id, access_token, refresh_token, token_expires_at, connection_id, is_active",
		)
		.eq("id", ghlLocationDbId)
		.single();

	// A read that failed does not mean that the location is gone (PGRST116 does): callers give it up for that.
	if (error && error.code !== "PGRST116") throw new Error(`The HighLevel location could not be read: ${error.message}`);
	if (!loc) throw new Error("GHL location not found");
	if (!loc.is_active) throw new Error("GHL location is inactive");

	const expiresAt = new Date(loc.token_expires_at).getTime();
	if (Date.now() < expiresAt - refreshWithinMs) {
		return loc.access_token;
	}

	if (isPlaceholderToken(loc.refresh_token)) {
		throw new Error(
			`GHL location ${loc.location_id ?? ghlLocationDbId} has placeholder tokens — the user needs to install / reconnect the GHL app to populate real OAuth credentials.`,
		);
	}

	// Serialize refreshes for this location across devices/requests.
	const acquired = await acquireRefreshLease(supabase, ghlLocationDbId);
	if (!acquired) {
		// Another caller is refreshing — wait for them to publish a fresh token.
		const fresh = await waitForFreshToken(supabase, ghlLocationDbId);
		if (fresh) return fresh;
		// Timed out or the holder gave up; force-acquire (their lease has likely
		// expired) and refresh ourselves below.
		await acquireRefreshLease(supabase, ghlLocationDbId, true);
	}

	// Re-read inside the lease: a holder that released just before us may have
	// already published a valid token, so we avoid an unnecessary rotation.
	const { data: locked } = await supabase
		.from("ghl_locations")
		.select("access_token, refresh_token, token_expires_at")
		.eq("id", ghlLocationDbId)
		.maybeSingle();
	if (locked && Date.now() < new Date(locked.token_expires_at).getTime() - refreshWithinMs) {
		await releaseRefreshLease(supabase, ghlLocationDbId);
		return locked.access_token;
	}
	const currentRefreshToken = locked?.refresh_token || loc.refresh_token;

	console.log(
		`[ghl] refreshing token for location ${loc.location_id ?? ghlLocationDbId} (expired ${Math.round((Date.now() - expiresAt) / 1000)}s ago)`,
	);

	let refreshed: Awaited<ReturnType<typeof refreshAccessToken>>;
	try {
		refreshed = await refreshAccessToken(currentRefreshToken, "Location");
	} catch (err) {
		await releaseRefreshLease(supabase, ghlLocationDbId);
		if (err instanceof GhlGrantRevokedError) {
			const reminted = await remintFromAgency(
				supabase,
				ghlLocationDbId,
				loc.connection_id,
				loc.location_id,
				currentRefreshToken,
			);
			if (reminted) return reminted;
			const fresh = await deactivateRevokedLocation(
				supabase,
				ghlLocationDbId,
				loc.location_id ?? ghlLocationDbId,
				currentRefreshToken,
				err,
			);
			if (fresh) return fresh;
		}
		throw err;
	}

	if (!refreshed.access_token) {
		await releaseRefreshLease(supabase, ghlLocationDbId);
		throw new Error("GHL refresh returned no access_token");
	}

	// HighLevel always rotates, but be defensive: if rotation somehow didn't
	// happen, keep the existing refresh_token rather than persisting `undefined`
	// and locking the user out on the next call.
	const nextRefreshToken = refreshed.refresh_token || currentRefreshToken;
	if (!refreshed.refresh_token) {
		console.warn(
			`[ghl] refresh response did not include a new refresh_token for location ${loc.location_id ?? ghlLocationDbId} — keeping existing one`,
		);
	}

	const newExpiresAt = new Date(
		Date.now() + refreshed.expires_in * 1000,
	).toISOString();

	// Persist the rotated tokens AND release the lease in one write.
	const { error: updateErr } = await supabase
		.from("ghl_locations")
		.update({
			access_token: refreshed.access_token,
			refresh_token: nextRefreshToken,
			token_expires_at: newExpiresAt,
			token_refreshing_until: null,
			updated_at: new Date().toISOString(),
		})
		.eq("id", ghlLocationDbId);

	if (updateErr) {
		// Do NOT return the access_token here — we just used (and therefore
		// invalidated) the previous refresh_token at HighLevel. If we don't
		// persist the new one, the next refresh call will fail with 401 and
		// the user will be locked out. Better to fail loudly now so the
		// caller can surface a "please reconnect" message.
		console.error(
			`[ghl] failed to persist rotated tokens for location ${loc.location_id ?? ghlLocationDbId}:`,
			updateErr,
		);
		throw new Error(
			`Failed to persist refreshed GHL tokens — please reconnect HighLevel: ${updateErr.message}`,
		);
	}

	console.log(
		`[ghl] rotated tokens for location ${loc.location_id ?? ghlLocationDbId} (next expiry ${newExpiresAt})`,
	);

	return refreshed.access_token;
}

/**
 * A valid token for a location the user may use (lib/ghl/location-access.ts),
 * switched on. One they may not use is answered like one that is not there.
 */
export async function getValidTokenForLocation(
	userId: string,
	locationId: string,
): Promise<{ token: string; ghlLocationDbId: string }> {
	const loc = await usableLocation(getSupabase(), userId, sanitizeLocationId(locationId));
	if (!loc) throw new Error("GHL location not found");

	const token = await getValidLocationToken(loc.id);
	return { token, ghlLocationDbId: loc.id };
}

// ---------------------------------------------------------------------------
// Authenticated fetch wrapper
// ---------------------------------------------------------------------------

export async function ghlFetch(
	userId: string,
	locationId: string,
	path: string,
	options?: RequestInit,
): Promise<Response> {
	const { token } = await getValidTokenForLocation(userId, locationId);
	return fetchWithGhlToken(token, path, options);
}

function fetchWithGhlToken(token: string, path: string, options?: RequestInit): Promise<Response> {
	return fetch(`${GHL_API_BASE}${path}`, {
		...options,
		headers: {
			Accept: "application/json",
			Version: API_VERSION,
			Authorization: `Bearer ${token}`,
			...options?.headers,
		},
	});
}

/**
 * This site's shared HighLevel location (null: none): social accounts that
 * paid plans connect through the site live there (app/api/social-connections).
 * It is none of the users' own locations, so ghlFetch refuses them on it.
 */
export { isSharedGhlLocation, requireSharedGhlLocationId, sharedGhlLocationId };

/**
 * Pure: which token a Social Planner posting call uses. The shared location's
 * own token, or that of a location the user may use (their own HighLevel).
 */
export function postingTokenSource(locationId: string): "shared" | "user-link" {
	return sanitizeLocationId(locationId) === sharedGhlLocationId() ? "shared" : "user-link";
}

/** Pure: a Social Planner call that creates a post (POST …/posts), not a read, edit or cancel. */
export function isCreatePostCall(path: string, options?: RequestInit): boolean {
	return (options?.method ?? "GET").toUpperCase() === "POST" && /\/social-media-posting\/[^/]+\/posts\/?(\?.*)?$/.test(path);
}

/**
 * ghlFetch for posting to, rescheduling or cancelling a post on social accounts
 * the caller has ALREADY checked belong to this user (user_social_connections
 * rows of theirs, or ghl_scheduled_posts rows we created for them).
 *
 * On the shared location it uses the location's own token, as connecting does,
 * because it is none of the users' own locations. Everywhere else it is
 * ghlFetch: the user must be one who may use the location.
 *
 * Never call it with an account id or post id taken from a request: the shared
 * token can post to every account on the shared location, not only this user's.
 */
export async function ghlFetchForPosting(
	userId: string,
	locationId: string,
	path: string,
	options?: RequestInit,
): Promise<Response> {
	if (postingTokenSource(locationId) === "user-link") return ghlFetch(userId, locationId, path, options);
	const creating = isCreatePostCall(path, options);
	if (creating) {
		// People post through their own accounts unless this install turns shared posting on.
		// Reads, edits and cancels still pass, so an earlier post can be taken back.
		const { hostedPostingEnabled, HOSTED_POSTING_ENDED_CODE, HOSTED_POSTING_ENDED_MESSAGE } = await import("@/lib/posting/hosted");
		if (!hostedPostingEnabled()) {
			return new Response(JSON.stringify({ error: HOSTED_POSTING_ENDED_MESSAGE, message: HOSTED_POSTING_ENDED_MESSAGE, code: HOSTED_POSTING_ENDED_CODE }), {
				status: 403,
				headers: { "Content-Type": "application/json" },
			});
		}
	}
	const supabase = getSupabase();
	if (creating) {
		// A new post on the shared location needs a plan that posts there, or accounts a paid owner shared.
		const { checkSharedPosting, postBodyAccountIds } = await import("@/lib/posting/shared-posting-plan");
		const access = await checkSharedPosting(supabase, userId, postBodyAccountIds(options?.body));
		if (!access.ok) {
			return new Response(JSON.stringify({ error: access.error, code: "shared_posting_needs_plan" }), {
				status: 402,
				headers: { "Content-Type": "application/json" },
			});
		}
	}
	const { data: loc, error } = await supabase
		.from("ghl_locations")
		.select("id")
		.eq("location_id", requireSharedGhlLocationId())
		.eq("is_active", true)
		.limit(1)
		.maybeSingle();
	if (error || !loc) throw new Error("Shared HighLevel location not found");
	const token = await getValidLocationToken(loc.id as string);
	return fetchWithGhlToken(token, path, options);
}

/**
 * Get a valid access token for the shared GHL location.
 *
 * Deliberately does *not* go through `getValidTokenForLocation`, which asks
 * whose location it is: the shared location is app-owned and every user is
 * allowed to upload into their own folder within it. Core (a token), used by
 * HighLevel's account store (integrations/highlevel/shared-storage.ts) and the
 * CRM contact mirror.
 */
export async function getSharedGhlToken(): Promise<string> {
	const supabase = getSupabase();

	const { data: loc } = await supabase
		.from("ghl_locations")
		.select("id, connection_id")
		.eq("location_id", requireSharedGhlLocationId())
		.eq("is_active", true)
		.limit(1)
		.maybeSingle();

	if (!loc) {
		throw new Error(
			`Shared HighLevel location ${sharedGhlLocationId() ?? "(none set)"} is not connected: connect it to the HighLevel app, or set GHL_SHARED_LOCATION_ID / the site setting.`,
		);
	}

	return getValidLocationToken(loc.id);
}
