import { createClient } from "@supabase/supabase-js";
import type { AppRequest } from "@/src/web/http";
import { checkOAuthBinding, clearOAuthBindingCookie, redirectWithCookies } from "@/lib/auth/oauth-browser-binding";
import { exchangeCodeForToken, type GhlTokenResponse } from "@/lib/ghl";
import { type AgencyConnection, connectAgencyLocations, listInstalledLocations, notConnectedHere, saveLocation } from "@/lib/ghl/installed-locations";
import { isPlaceholderGhlToken, PLACEHOLDER_TOKENS } from "@/lib/ghl/location-activation";
import { readGhlOAuthState } from "@/lib/ghl/oauth-state";
import { importAfterLink } from "@/lib/ghl/own-accounts";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { agencyAccount, belongsToAgency, keepLocationAccounts, recordInstaller } from "@/lib/ghl/subaccount-links";
import { serviceRoleKey } from "@/lib/supabase/service-role-key";
import { waitUntil } from "@/lib/util/wait-until";

/** The most locations one install from the marketplace connects while the browser waits for the success page. */
const MARKETPLACE_LOCATIONS = 50;
/** The browser waits at most this long for them: what is left goes on after the answer. */
const MARKETPLACE_WAIT_MS = 20_000;

function getSupabase() {
	const url = process.env.PUBLIC_SUPABASE_URL;
	const key = serviceRoleKey();
	if (!url || !key) throw new Error("Supabase not configured");
	return createClient(url, key);
}

/**
 * GET /api/ghl/auth/callback
 *
 * GHL redirects here with ?code=... after the user authorizes.
 * Two scenarios:
 *   1. User-initiated (from "Connect GHL" button): state is the signed account
 *      from /api/ghl/auth/start (lib/ghl/oauth-state.ts). A state that does not
 *      verify is refused before the code is exchanged. So is a state that
 *      verifies in a browser that did not start it: the browser must be signed
 *      in as the account the state names and hold the one-time cookie the start
 *      route set (lib/auth/oauth-browser-binding.ts). Otherwise a chooser address
 *      sent to somebody else would link their HighLevel to the sender's account.
 *   2. GHL app installation: no state param, we exchange tokens and store them,
 *      linked to no account (HighLevel's marketplace starts these; nothing here
 *      can ask for a cookie). An agency's install brings the agency's token only:
 *      its locations that have the app get theirs from it here.
 */
export async function GET(request: AppRequest) {
	const { searchParams } = request.nextUrl;
	const code = searchParams.get("code");
	const stateParam = searchParams.get("state");
	const error = searchParams.get("error");

	if (error) {
		return new Response(`GHL OAuth error: ${error}`, { status: 400 });
	}
	if (!code) {
		return new Response("Missing authorization code", { status: 400 });
	}

	// The account that started the flow (user-initiated), or none (a marketplace install).
	const state = readGhlOAuthState(stateParam);
	if (state.kind === "invalid") {
		return new Response(
			"This HighLevel connection link has expired or is not valid. Start connecting again from Action Editor.",
			{ status: 400 },
		);
	}
	const userId = state.kind === "user" ? state.userId : null;
	// Dropped on every answer from here on: the cookie is for one sign-in.
	const clear = state.kind === "user" ? clearOAuthBindingCookie("ghl", state.binding) : null;
	if (state.kind === "user") {
		const bound = checkOAuthBinding({
			flow: "ghl",
			stateUserId: state.userId,
			stateValue: state.binding,
			sessionUserId: readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value),
			cookieOf: (name) => request.cookies.get(name)?.value,
		});
		if (!bound.ok) {
			console.warn("[ghl-callback] refused:", bound.reason);
			return text(
				bound.reason === "signed_out"
					? "Sign in to Action Editor in this browser, then start connecting HighLevel again."
					: "This HighLevel connection was started in another browser or from another account. Start connecting again from Action Editor.",
				403,
				clear,
			);
		}
	}

	// Exchange code for tokens
	let tokenData;
	let userType: "Company" | "Location" = "Location";
	try {
		tokenData = await exchangeCodeForToken(code, "Location");
	} catch {
		try {
			userType = "Company";
			tokenData = await exchangeCodeForToken(code, "Company");
		} catch (err) {
			console.error("[ghl-callback] Token exchange failed:", err);
			return text("Token exchange failed", 502, clear);
		}
	}

	userType = tokenData.userType;
	const supabase = getSupabase();
	const origin = request.nextUrl.origin;

	const locationId = userType === "Location" ? tokenData.locationId : undefined;
	let connection: StoredConnection;
	try {
		connection = await storeConnection(supabase, tokenData, userId);
		if (userId) {
			// Grant this user access to the connection (many-to-many), and to what they connected of it.
			const { error: linkErr } = await supabase.from("ghl_connection_users").upsert(
				{
					connection_id: connection.id,
					user_id: userId,
				},
				{ onConflict: "connection_id,user_id" },
			);
			if (linkErr) throw new Error(linkErr.message);
			if (locationId) await recordInstaller(supabase, userId, locationId);
		}
		if (locationId) {
			await saveLocation(
				supabase,
				{
					connection_id: connection.id,
					location_id: locationId,
					access_token: tokenData.access_token,
					refresh_token: tokenData.refresh_token,
					token_expires_at: expiresAt(tokenData),
					is_active: true,
					updated_at: new Date().toISOString(),
				},
				userId,
				{ agencys: agencyAccount(connection) },
			);
		}
	} catch (err) {
		console.error("[ghl-callback] DB error:", err);
		return text("Failed to store connection", 500, clear);
	}

	if (!userId) {
		console.log(
			"[ghl-callback] Stored tokens for companyId:",
			tokenData.companyId,
			"— no userId in state; user will be linked on Custom Page load.",
		);

		if (userType === "Company") {
			const connecting = connectInstalled(supabase, connection);
			waitUntil(connecting);
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([connecting, new Promise((resolve) => { timer = setTimeout(resolve, MARKETPLACE_WAIT_MS); })]);
			clearTimeout(timer);
		}

		const successUrl = new URL("/api/ghl/auth/success", origin);
		successUrl.searchParams.set("pending", "true");
		successUrl.searchParams.set("companyId", tokenData.companyId);
		return Response.redirect(successUrl.toString());
	}

	if (locationId) {
		// Its Social Planner accounts become postable here (any plan, no limit).
		await importAfterLink(supabase, userId, [locationId]);

		const successUrl = new URL("/api/ghl/auth/success", origin);
		successUrl.searchParams.set("locationId", locationId);
		return redirectWithCookies(successUrl.toString(), [clear]);
	}

	// Agency install: redirect to location selection
	const selectUrl = new URL("/api/ghl/auth/select-locations", origin);
	selectUrl.searchParams.set("connectionId", connection.id);
	return redirectWithCookies(selectUrl.toString(), [clear]);
}

const expiresAt = (token: GhlTokenResponse) => new Date(Date.now() + token.expires_in * 1000).toISOString();

type StoredConnection = AgencyConnection & { user_type: string };

/** A row that another install writes at every try is given up. */
const TRIES = 5;

/**
 * Store an install's tokens in the company's one connection, and say how it stands then. The row is written only as it
 * was read: of two installs at the same moment, the later one decides on what the first left. Throws when it cannot.
 * `userId` is null for an install from HighLevel's marketplace.
 */
async function storeConnection(supabase: ReturnType<typeof getSupabase>, token: GhlTokenResponse, userId: string | null): Promise<StoredConnection> {
	const COLUMNS = "id, user_id, company_id, user_type, access_token";
	const byAgency = token.userType === "Company";
	for (let attempt = 0; attempt < TRIES; attempt++) {
		const { data: standing, error } = await supabase
			.from("ghl_connections")
			.select(`${COLUMNS}, revoked_at`)
			.eq("company_id", token.companyId)
			.maybeSingle();
		if (error) throw new Error(error.message);
		// The agency's own install holds the agency's token, which gives each of its locations a new one when theirs is
		// refused (lib/ghl/index.ts). An install on one location leaves it as it is, unless HighLevel has revoked it: only
		// the location's row is written. A row with placeholder tokens (lib/ghl/link.ts) is no install.
		const pending = isPlaceholderGhlToken(standing?.access_token);
		const agencys = standing?.user_type === "Company" && !pending;
		if (standing && agencys && !byAgency && !standing.revoked_at) return standing;
		// The account on a row that one location's install or first visitor made is that location's. An agency's install
		// that names nobody does not make it the agency's, unless it belongs to the agency.
		let account = userId ?? standing?.user_id ?? null;
		if (standing && account && !userId && byAgency && !(await belongsToAgency(account, standing))) account = null;
		const row = {
			user_id: account,
			company_id: token.companyId,
			user_type: token.userType,
			access_token: token.access_token,
			refresh_token: token.refresh_token,
			token_expires_at: expiresAt(token),
			scopes: token.scope,
			ghl_user_id: token.userId ?? null,
			revoked_at: null,
			updated_at: new Date().toISOString(),
		};
		if (!standing) {
			const { data: added, error: notAdded } = await supabase.from("ghl_connections").upsert(row, { onConflict: "company_id", ignoreDuplicates: true }).select(COLUMNS);
			if (notAdded) throw new Error(notAdded.message);
			if (added.length) return added[0];
			continue;
		}
		if (standing.user_id && (account !== standing.user_id || (agencys && !byAgency))) {
			// The connection gets another account, or is no longer the agency's. Locations that ran as the former account keep
			// it as their own, and somebody who installed the app for the agency stays one of its people.
			await keepLocationAccounts(supabase, standing);
			if (agencys) await recordInstaller(supabase, standing.user_id, token.companyId);
		}
		let write = supabase.from("ghl_connections").update(row).eq("id", standing.id).eq("user_type", standing.user_type);
		write = standing.user_id ? write.eq("user_id", standing.user_id) : write.is("user_id", null);
		write = standing.revoked_at ? write.not("revoked_at", "is", null) : write.is("revoked_at", null);
		// Whether it held a token, and never which: a filter is part of the address, and addresses are logged.
		write = pending ? write.in("access_token", [...PLACEHOLDER_TOKENS]) : [...PLACEHOLDER_TOKENS].reduce((q, placeholder) => q.neq("access_token", placeholder), write);
		const { data: written, error: notWritten } = await write.select(COLUMNS);
		if (notWritten) throw new Error(notWritten.message);
		if (written.length) return written[0];
	}
	throw new Error("the connection changed at every try");
}

/**
 * Give the agency's locations that have the app, and are not connected here, their tokens. Never throws: the
 * install itself is done, and HighLevel's INSTALL event for a location (app/api/ghl/webhooks) connects it too.
 */
async function connectInstalled(supabase: ReturnType<typeof getSupabase>, conn: AgencyConnection): Promise<void> {
	try {
		const missing = await notConnectedHere(supabase, await listInstalledLocations(conn.access_token, conn.company_id));
		const results = await connectAgencyLocations(supabase, conn, missing.slice(0, MARKETPLACE_LOCATIONS), { keep: "all" });
		for (const r of results) if (!r.ok) console.warn(`[ghl-callback] location ${r.locationId} not connected: ${r.error}`);
		if (missing.length > MARKETPLACE_LOCATIONS) console.warn(`[ghl-callback] ${missing.length - MARKETPLACE_LOCATIONS} more locations of company ${conn.company_id} are not connected`);
	} catch (err) {
		console.error("[ghl-callback] the agency's locations were not connected:", err);
	}
}

function text(message: string, status: number, clear: string | null): Response {
	const headers = new Headers({ "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
	if (clear) headers.append("Set-Cookie", clear);
	return new Response(message, { status, headers });
}
