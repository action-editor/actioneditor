import { HOSTED_POSTING_ENDED_MESSAGE, hostedPostingEnabled } from "@/lib/posting/hosted";
import { AppResponse, type AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getValidLocationToken } from "@/lib/ghl";
import { getServiceSupabase } from "@/lib/supabase/service";
import { isSocialConnectPlatform, resolveConnectOwner } from "@/lib/posting/connect-token";
import { OAUTH_POPUP_ERROR_HEADERS, oauthPopupErrorPage as errorPage } from "@/lib/posting/oauth-popup-page";
import { requireSharedGhlLocationId } from "@/lib/ghl/shared-location";

/**
 * The shared HighLevel location all social OAuth accounts are attached to.
 * Every account connects through this single location so we can manage
 * per-user access on our side.
 */

const GHL_API_BASE =
	process.env.GHL_API_BASE || "https://services.leadconnectorhq.com";

/**
 * GET /api/social-connections/oauth-proxy/:platform[?t=<connect token>]
 *
 * Opens the GHL social OAuth page in a popup. This endpoint acts as a
 * server-side proxy because the GHL API requires Authorization headers
 * (which can't be set via window.open()). The flow:
 *
 *   1. Know who it is for: the signed-in session, or a signed connect token
 *      (`?t=`, lib/posting/connect-token.ts) from the shareable /connect/<token>
 *      page. An account id on its own (the old `?for_user=`) is not accepted.
 *   2. Get a valid location token for the shared HighLevel location
 *   3. Fetch GHL's OAuth start endpoint server-side with proper auth
 *   4. If GHL returns a redirect → forward it to the browser
 *   5. If GHL returns HTML → proxy it through to the browser
 *
 * After the user completes OAuth on the social platform, GHL's callback
 * page sends a postMessage({ page: 'social_media_posting', accountId, ... })
 * back to the opener window, which our pages listen for (from this popup only)
 * and save with POST /api/social-connections.
 */
export async function GET(
	_request: AppRequest,
	{ params }: { params: Promise<{ platform: string }> },
) {
	const { platform } = await params;

	const cookieStore = await cookies();
	const owner = resolveConnectOwner({
		sessionUserId: readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value),
		connectToken: _request.nextUrl.searchParams.get("t"),
	});
	if (!owner) {
		return new AppResponse(
			errorPage("Unauthorized", "Please sign in first or use a valid connect link."),
			{ status: 401, headers: OAUTH_POPUP_ERROR_HEADERS },
		);
	}

	// Accounts are connected through people's own Upload-Post key or HighLevel
	// unless this install offers its shared location (lib/posting/hosted.ts).
	if (!hostedPostingEnabled()) {
		return new AppResponse(errorPage("Connect in Settings", HOSTED_POSTING_ENDED_MESSAGE), {
			status: 403,
			headers: OAUTH_POPUP_ERROR_HEADERS,
		});
	}

	// Only the platforms HighLevel's Social Planner connects; nothing else from
	// the address is used, and the page never repeats it.
	if (!isSocialConnectPlatform(platform)) {
		return new AppResponse(
			errorPage("Unsupported Platform", "This is not a supported social platform."),
			{ status: 400, headers: OAUTH_POPUP_ERROR_HEADERS },
		);
	}

	try {
		// Find the ghl_locations DB row for our shared location
		const supabase = getServiceSupabase();
		const { data: loc } = await supabase
			.from("ghl_locations")
			.select("id, connection_id")
			.eq("location_id", requireSharedGhlLocationId())
			.eq("is_active", true)
			.limit(1)
			.maybeSingle();

		if (!loc) {
			return new AppResponse(
				errorPage("Configuration Error", "Shared HighLevel location not found. Please contact support."),
				{ status: 500, headers: OAUTH_POPUP_ERROR_HEADERS },
			);
		}

		// Look up the GHL user ID from the connection (needed for the OAuth start endpoint)
		const { data: conn } = await supabase
			.from("ghl_connections")
			.select("ghl_user_id")
			.eq("id", loc.connection_id)
			.single();

		const ghlUserId = conn?.ghl_user_id;

		// Get a valid access token for the shared location
		const token = await getValidLocationToken(loc.id);

		// Build the GHL OAuth start URL with required query params
		const oauthUrl = new URL(
			`${GHL_API_BASE}/social-media-posting/oauth/${encodeURIComponent(platform)}/start`,
		);
		if (ghlUserId) {
			oauthUrl.searchParams.set("userId", ghlUserId);
		}
		oauthUrl.searchParams.set("locationId", requireSharedGhlLocationId());

		// Make the request server-side with proper auth headers.
		// Use redirect: 'manual' so we can capture 3xx redirects and forward them.
		const ghlRes = await fetch(oauthUrl.toString(), {
			headers: {
				Accept: "text/html,application/json",
				Authorization: `Bearer ${token}`,
				Version: "2021-07-28",
			},
			redirect: "manual",
		});

		// If GHL redirects (e.g., to Facebook/Google OAuth), follow it
		if (ghlRes.status >= 300 && ghlRes.status < 400) {
			const redirectUrl = ghlRes.headers.get("location");
			if (redirectUrl) {
				return AppResponse.redirect(redirectUrl);
			}
		}

		// If GHL returns HTML (the OAuth consent page), proxy it through
		const contentType = ghlRes.headers.get("content-type") || "";
		const body = await ghlRes.text();

		if (!ghlRes.ok) {
			console.error(
				`[social-connections/oauth-proxy] GHL returned ${ghlRes.status}:`,
				body.slice(0, 500),
			);

			// Try to parse JSON error for a friendlier message
			let detail = `GHL returned HTTP ${ghlRes.status}`;
			try {
				const errJson = JSON.parse(body);
				if (errJson.message) {
					const msgs = Array.isArray(errJson.message)
						? errJson.message.join(", ")
						: errJson.message;
					detail = msgs;
				}
			} catch {
				// body wasn't JSON; use the generic message
			}

			return new AppResponse(
				errorPage("OAuth Error", detail),
				{ status: 502, headers: OAUTH_POPUP_ERROR_HEADERS },
			);
		}

		// Return the GHL page as-is
		return new AppResponse(body, {
			status: ghlRes.status,
			headers: {
				"Content-Type": contentType || "text/html",
			},
		});
	} catch (err) {
		console.error("[social-connections/oauth-proxy] Error:", err);
		const msg = err instanceof Error ? err.message : "Unknown error";
		return new AppResponse(
			errorPage("Connection Error", msg),
			{ status: 500, headers: OAUTH_POPUP_ERROR_HEADERS },
		);
	}
}
