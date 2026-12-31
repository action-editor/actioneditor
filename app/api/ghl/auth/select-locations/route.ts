import { createClient } from "@supabase/supabase-js";
import type { AppRequest } from "@/src/web/http";
import { type AgencyConnection, connectAgencyLocations, listInstalledLocations } from "@/lib/ghl/installed-locations";
import { isPlaceholderGhlToken } from "@/lib/ghl/location-activation";
import { importAfterLink } from "@/lib/ghl/own-accounts";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { AGENCY_PICKER_REFUSAL, mayPickAgencyLocations } from "@/lib/ghl/subaccount-links";
import { standaloneCss } from "@/lib/theme/standalone-page";
import { serviceRoleKey } from "@/lib/supabase/service-role-key";

function getSupabase() {
	const url = process.env.PUBLIC_SUPABASE_URL;
	const key = serviceRoleKey();
	if (!url || !key) throw new Error("Supabase not configured");
	return createClient(url, key);
}

function escapeHtml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * The pages here hold a form that connects sub-accounts with the agency token, and the
 * proxy sets no frame header under /api: nobody may show them in a frame (they open as
 * the top-level page the OAuth callback redirects to, never inside HighLevel).
 */
const HTML_HEADERS = {
	"Content-Type": "text/html; charset=utf-8",
	"X-Frame-Options": "DENY",
	"Content-Security-Policy": "frame-ancestors 'none'",
	"Cache-Control": "no-store",
} as const;

/**
 * The signed-in account, if it is linked to this agency connection and may
 * pick from it (`mayPickAgencyLocations`). Both handlers use the connection's
 * agency token, so nobody else may: also not the account on a connection that
 * one location's install or first visitor made.
 */
async function connectionViewer(
	request: AppRequest,
	supabase: ReturnType<typeof getSupabase>,
	connectionId: string,
): Promise<{ userId: string } | { response: Response }> {
	const userId = readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value);
	if (!userId) return { response: new Response("Sign in to Action Editor first, then connect HighLevel again.", { status: 401 }) };
	const { data: conn } = await supabase.from("ghl_connections").select("user_id, company_id, user_type, access_token").eq("id", connectionId).maybeSingle();
	if (!conn) return { response: new Response("Connection not found", { status: 404 }) };
	const { data: link } = await supabase
		.from("ghl_connection_users")
		.select("id")
		.eq("connection_id", connectionId)
		.eq("user_id", userId)
		.limit(1);
	if (link?.length && (await mayPickAgencyLocations(userId, conn))) return { userId };
	return { response: new Response(AGENCY_PICKER_REFUSAL, { status: 403 }) };
}

/**
 * GET /api/ghl/auth/select-locations?connectionId=...
 *
 * Connects every sub-account HighLevel says the app is installed on
 * (lib/ghl/installed-locations.ts), then lists this agency connection's
 * locations, with a box for one more location id. Submits via POST.
 */
export async function GET(request: AppRequest) {
	const connectionId = request.nextUrl.searchParams.get("connectionId");
	if (!connectionId) {
		return new Response("Missing connectionId", { status: 400 });
	}

	const supabase = getSupabase();
	const viewer = await connectionViewer(request, supabase, connectionId);
	if ("response" in viewer) return viewer.response;
	const { data: conn } = await supabase
		.from("ghl_connections")
		.select("id, user_id, company_id, user_type, access_token")
		.eq("id", connectionId)
		.single();

	if (!conn) {
		return new Response("Connection not found", { status: 404 });
	}

	const listed = (
		await supabase.from("ghl_locations").select("location_id, is_active, access_token").eq("connection_id", connectionId)
	).data;

	// The sub-accounts ticked on HighLevel's install screen are connected here,
	// with no typing: HighLevel lists them for the agency token.
	let autoNote = "";
	try {
		const installed = await listInstalledLocations(conn.access_token as string, conn.company_id as string);
		// A row that somebody's visit made before any install is on, but has no token.
		const active = new Set((listed ?? []).filter((l) => l.is_active && !isPlaceholderGhlToken(l.access_token)).map((l) => l.location_id as string));
		const todo = installed.filter((l) => !active.has(l.id));
		if (todo.length) {
			const results = await connectAgencyLocations(supabase, conn as AgencyConnection, todo);
			const ok = results.filter((r) => r.ok);
			await importAfterLink(
				supabase,
				conn.user_id as string | null,
				ok.map((r) => r.locationId),
			);
			const failed = results.filter((r) => !r.ok);
			autoNote = `${ok.length ? `<p class="ok">Connected ${ok.length} sub-account(s) this app is installed on.</p>` : ""}${
				failed.length
					? `<p class="err">Could not connect:</p><ul>${failed.map((f) => `<li>${escapeHtml(f.locationId)}: ${escapeHtml(f.error ?? "")}</li>`).join("")}</ul>`
					: ""
			}`;
		} else if (installed.length) {
			autoNote = `<p class="ok">Every sub-account this app is installed on is connected.</p>`;
		}
	} catch (err) {
		console.error("[ghl-select-locations] Installed locations lookup failed:", err);
		autoNote = `<p class="err">HighLevel did not say which sub-accounts the app is installed on. Tick or enter them below.</p>`;
	}

	const { data: existing } = await supabase
		.from("ghl_locations")
		.select("location_id, location_name, is_active")
		.eq("connection_id", connectionId);

	const locations = existing ?? [];
	const locationListHtml = `${locations
		.map(
			(l) =>
				`<label style="display:block;margin:8px 0">
							<input type="checkbox" name="locationIds" value="${escapeHtml(l.location_id)}" ${l.is_active ? "checked" : ""}>
							${escapeHtml(l.location_name || l.location_id)}
						</label>`,
		)
		.join("")}
		<p>${locations.length ? "Another sub-account? Enter its location ID:" : "No sub-accounts found. Enter a location ID:"}</p>
		<input type="text" name="manualLocationId" placeholder="Location ID">`;

	const html = `<!DOCTYPE html>
<html>
<head><title>Select GHL Sub-Accounts</title>
<style>${standaloneCss("light")}</style></head>
<body>
<h1>Sub-Accounts</h1>
${autoNote}
${locations.length ? "<p>Ticked sub-accounts are connected. You can close this window and return to the app.</p>" : ""}
<form method="POST" action="/api/ghl/auth/select-locations">
<input type="hidden" name="connectionId" value="${escapeHtml(connectionId)}">
${locationListHtml}
<button type="submit">Save</button>
</form>
</body></html>`;

	return new Response(html, { headers: HTML_HEADERS });
}

/**
 * POST /api/ghl/auth/select-locations
 *
 * Receives selected locationIds, mints location tokens from the agency token,
 * stores them in ghl_locations.
 */
export async function POST(request: AppRequest) {
	const formData = await request.formData();
	const connectionId = formData.get("connectionId") as string;
	const locationIds = formData.getAll("locationIds") as string[];
	const manualLocationId = formData.get("manualLocationId") as string | null;

	if (manualLocationId?.trim()) {
		locationIds.push(manualLocationId.trim());
	}

	if (!connectionId || locationIds.length === 0) {
		return new Response("No locations selected", { status: 400 });
	}

	const supabase = getSupabase();
	const viewer = await connectionViewer(request, supabase, connectionId);
	if ("response" in viewer) return viewer.response;
	const { data: conn } = await supabase
		.from("ghl_connections")
		.select("id, user_id, company_id, access_token")
		.eq("id", connectionId)
		.single();

	if (!conn) {
		return new Response("Connection not found", { status: 404 });
	}

	const results = await connectAgencyLocations(
		supabase,
		conn as AgencyConnection,
		[...new Set(locationIds.map((id) => id.trim()).filter(Boolean))].map((id) => ({ id })),
	);

	await importAfterLink(
		supabase,
		conn.user_id as string | null,
		results.filter((r) => r.ok).map((r) => r.locationId),
	);
	const succeeded = results.filter((r) => r.ok).length;
	const failed = results.filter((r) => !r.ok);

	const html = `<!DOCTYPE html>
<html><head><title>GHL Connection Complete</title>
<style>${standaloneCss("light")}</style></head>
<body>
<h1>Connection Complete</h1>
<p class="ok">${succeeded} sub-account(s) connected successfully.</p>
${failed.length ? `<p class="err">${failed.length} failed:</p><ul>${failed.map((f) => `<li>${escapeHtml(f.locationId)}: ${escapeHtml(f.error ?? "")}</li>`).join("")}</ul>` : ""}
<p>You can close this window and return to the app.</p>
</body></html>`;

	return new Response(html, { headers: HTML_HEADERS });
}
