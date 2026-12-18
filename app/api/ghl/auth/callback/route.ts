import { createClient } from "@supabase/supabase-js";
import type { AppRequest } from "@/src/web/http";
import { checkOAuthBinding, clearOAuthBindingCookie, redirectWithCookies } from "@/lib/auth/oauth-browser-binding";
import { exchangeCodeForToken } from "@/lib/ghl";
import { readGhlOAuthState } from "@/lib/ghl/oauth-state";
import { importAfterLink } from "@/lib/ghl/own-accounts";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { serviceRoleKey } from "@/lib/supabase/service-role-key";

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
 *      can ask for a cookie).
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

	const now = new Date().toISOString();
	const expiresAt = new Date(
		Date.now() + tokenData.expires_in * 1000,
	).toISOString();

	// Upsert connection (one per company_id). userId may be null for
	// GHL-initiated installs — it gets set later via Connection Key linking.
	const { data: connection, error: connErr } = await supabase
		.from("ghl_connections")
		.upsert(
			{
				...(userId ? { user_id: userId } : {}),
				company_id: tokenData.companyId,
				user_type: userType,
				access_token: tokenData.access_token,
				refresh_token: tokenData.refresh_token,
				token_expires_at: expiresAt,
				scopes: tokenData.scope,
				ghl_user_id: tokenData.userId ?? null,
				revoked_at: null,
				updated_at: now,
			},
			{ onConflict: "company_id", ignoreDuplicates: false },
		)
		.select("id")
		.single();

	if (connErr || !connection) {
		console.error("[ghl-callback] DB error:", connErr);
		return text("Failed to store connection", 500, clear);
	}

	// Grant this user access to the connection (many-to-many).
	if (userId) {
		await supabase.from("ghl_connection_users").upsert(
			{
				connection_id: connection.id,
				user_id: userId,
			},
			{ onConflict: "connection_id,user_id" },
		);
	}

	if (!userId) {
		console.log(
			"[ghl-callback] Stored tokens for companyId:",
			tokenData.companyId,
			"— no userId in state; user will be linked on Custom Page load.",
		);

		if (userType === "Location" && tokenData.locationId) {
			const expiresAt = new Date(
				Date.now() + tokenData.expires_in * 1000,
			).toISOString();
			await supabase.from("ghl_locations").upsert(
				{
					connection_id: connection.id,
					location_id: tokenData.locationId,
					access_token: tokenData.access_token,
					refresh_token: tokenData.refresh_token,
					token_expires_at: expiresAt,
					is_active: true,
					updated_at: new Date().toISOString(),
				},
				{ onConflict: "location_id" },
			);
		}

		const successUrl = new URL("/api/ghl/auth/success", origin);
		successUrl.searchParams.set("pending", "true");
		successUrl.searchParams.set("companyId", tokenData.companyId);
		return Response.redirect(successUrl.toString());
	}

	return handlePostConnection(
		request,
		connection.id,
		userId,
		tokenData,
		userType,
		supabase,
		clear,
	);
}

function text(message: string, status: number, clear: string | null): Response {
	const headers = new Headers({ "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
	if (clear) headers.append("Set-Cookie", clear);
	return new Response(message, { status, headers });
}

async function handlePostConnection(
	request: AppRequest,
	connectionId: string,
	userId: string,
	tokenData: {
		access_token: string;
		refresh_token: string;
		expires_in: number;
		companyId: string;
		locationId?: string;
		scope: string;
	},
	userType: "Company" | "Location",
	supabase: ReturnType<typeof getSupabase>,
	clear: string | null,
) {
	const origin = request.nextUrl.origin;

	if (userType === "Location" && tokenData.locationId) {
		const expiresAt = new Date(
			Date.now() + tokenData.expires_in * 1000,
		).toISOString();

		await supabase.from("ghl_locations").upsert(
			{
				connection_id: connectionId,
				user_id: userId,
				location_id: tokenData.locationId,
				access_token: tokenData.access_token,
				refresh_token: tokenData.refresh_token,
				token_expires_at: expiresAt,
				is_active: true,
				updated_at: new Date().toISOString(),
			},
			{ onConflict: "location_id" },
		);
		// Its Social Planner accounts become postable here (any plan, no limit).
		await importAfterLink(supabase, userId, [tokenData.locationId]);

		const successUrl = new URL("/api/ghl/auth/success", origin);
		successUrl.searchParams.set("locationId", tokenData.locationId);
		return redirectWithCookies(successUrl.toString(), [clear]);
	}

	// Agency install: redirect to location selection
	const selectUrl = new URL("/api/ghl/auth/select-locations", origin);
	selectUrl.searchParams.set("connectionId", connectionId);
	return redirectWithCookies(selectUrl.toString(), [clear]);
}
