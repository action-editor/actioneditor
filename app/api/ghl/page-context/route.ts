import type { AppRequest } from "@/src/web/http";
import {
	ACTIVE_USER_GRANT_HEADER,
	HIGHLEVEL_SSO_HEADER,
	activeUserProof,
	highLevelSubaccount,
} from "@/lib/ghl/active-user";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { linkedToSubaccount, pickableFromSubaccount, recordSubaccountUser } from "@/lib/ghl/subaccount-links";
import { getGhlLocationActivation } from "@/lib/ghl/location-activation";
import { canConnectSocialAccounts } from "@/lib/posting/connect-entitlement";
import { internalUserHasEditorAccess } from "@/lib/plan/entitlements";
import { getServiceSupabase } from "@/lib/supabase/service";
import { visibleTemplateOrFilter } from "@/lib/editor/template-routes";

/**
 * GET /api/ghl/page-context?companyId=...
 * GET /api/ghl/page-context?locationId=...
 * GET /api/ghl/page-context?userId=...
 *
 * Returns all user data for the GHL Custom Page settings view.
 *
 * With only a company or location, it says whether any account is linked there (so the page
 * can offer its sign-in), and nothing about any account. That too needs proof: HighLevel's
 * payload (`x-ghl-sso`, whose subaccount replaces the address's), or a session for an account
 * already linked to the subaccount asked about. A location id alone gets 403.
 *
 * With `userId`, it returns that account's data, so the id alone is never enough: the request
 * must carry proof (lib/ghl/active-user.ts). That is a session for that account, the sign-in
 * popup's grant for it (`x-ae-active-user-grant`), or HighLevel's encrypted payload
 * (`x-ghl-sso`), in which case the subaccount is the one HighLevel names and the account must
 * be one a viewer there may pick: linked, and signed in inside that same location before
 * (`pickableFromSubaccount`), not merely linked somewhere in the agency. Without proof the
 * answer is 403.
 *
 * When the account proved itself (session or grant) and HighLevel's payload came too, the
 * route notes that the account was signed in inside that place (`recordSubaccountUser`),
 * which is what the picker there reads.
 */
export async function GET(request: AppRequest) {
	let companyId = request.nextUrl.searchParams.get("companyId");
	let locationId = request.nextUrl.searchParams.get("locationId");
	const directUserId = request.nextUrl.searchParams.get("userId");

	if (!companyId && !locationId && !directUserId) {
		return Response.json(
			{ error: "companyId, locationId, or userId is required" },
			{ status: 400 },
		);
	}

	// An account's data goes only to someone who can show they may see it.
	const proof = directUserId
		? activeUserProof({
				userId: directUserId,
				grant: request.headers.get(ACTIVE_USER_GRANT_HEADER),
				sso: request.headers.get(HIGHLEVEL_SSO_HEADER),
				cookieValue: request.cookies.get(SESSION_COOKIE)?.value,
				headers: request.headers,
			})
		: null;
	if (directUserId && !proof) {
		return Response.json({ error: "proof_required" }, { status: 403 });
	}
	// HighLevel vouches for a subaccount, not for an account: the subaccount is the one it
	// names, and the account must be linked to it (checked below, strictly).
	const viaHighLevel = proof?.kind === "highlevel";
	if (proof?.kind === "highlevel") {
		companyId = proof.companyId;
		locationId = proof.locationId;
	}

	// Without an account, a subaccount's name and link state still go only to a viewer
	// HighLevel vouches for, or to an account already linked there: ids are not secrets.
	if (!directUserId) {
		const vouched = highLevelSubaccount(request.headers.get(HIGHLEVEL_SSO_HEADER), request.headers);
		if (vouched) {
			companyId = vouched.companyId;
			locationId = vouched.locationId;
		} else {
			const sessionUserId = readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value);
			if (!sessionUserId || !(await linkedToSubaccount(sessionUserId, companyId, locationId))) {
				return Response.json({ error: "proof_required" }, { status: 403 });
			}
		}
	}

	const supabase = getServiceSupabase();
	let locationName: string | null = null;

	// Reauthorization status: when we know a locationId we look up its
	// tokens and surface a per-location HighLevel reauth URL if NO row
	// holds real (non-placeholder) credentials.
	//
	// We deliberately list ALL rows for this location_id rather than using
	// `.maybeSingle()` because earlier flows could produce two rows for the
	// same location_id: a synthetic placeholder created by `auto-link` and
	// a real one created later by the OAuth callback (they live under
	// different `connection_id`s, so the per-connection unique constraint
	// doesn't dedupe them). If even one real row exists, the location has
	// usable credentials and we don't show the banner.
	const activation = locationId
		? await getGhlLocationActivation(locationId)
		: null;
	if (locationId) {
		const { data: locRows } = await supabase
			.from("ghl_locations")
			.select("location_name")
			.eq("location_id", locationId);
		const named = locRows?.find((r) => r.location_name);
		if (named?.location_name && !locationName) {
			locationName = named.location_name;
		}
	}

	// In the many-to-many model, a GHL company / location may have multiple
	// linked accounts, so we can't pick one from companyId alone. The caller
	// must provide directUserId (typically stored in a cookie or passed via
	// postMessage after sign-in). If only companyId/locationId is provided,
	// we simply report whether ANY link exists so the UI can show the
	// sign-in button if needed.
	if (!directUserId) {
		let anyLink = false;
		if (companyId) {
			const { data: conn } = await supabase
				.from("ghl_connections")
				.select("id")
				.eq("company_id", companyId)
				.maybeSingle();
			if (conn) {
				const { count } = await supabase
					.from("ghl_connection_users")
					.select("*", { count: "exact", head: true })
					.eq("connection_id", conn.id);
				anyLink = (count ?? 0) > 0;
			}
		} else if (locationId) {
			const { data: loc } = await supabase
				.from("ghl_locations")
				.select("connection_id, location_name")
				.eq("location_id", locationId)
				.maybeSingle();
			if (loc) {
				locationName = loc.location_name;
				const { count } = await supabase
					.from("ghl_connection_users")
					.select("*", { count: "exact", head: true })
					.eq("connection_id", loc.connection_id);
				anyLink = (count ?? 0) > 0;
			}
		}

		return Response.json({
			accountLinked: false,
			hasAnyLink: anyLink,
			companyId: companyId ?? null,
			locationId: locationId ?? null,
			locationName,
			activation,
		});
	}

	const userId = directUserId;

	// If companyId or locationId was also provided, verify this user actually
	// has access via the join table. Collect every connection_id that matches
	// the given GHL context (historical data may have split teammates across
	// multiple rows) and check for access against any of them.
	if (companyId || locationId) {
		const connectionIds = new Set<string>();

		if (companyId) {
			const { data: byCompany } = await supabase
				.from("ghl_connections")
				.select("id")
				.eq("company_id", companyId);
			for (const c of byCompany ?? []) connectionIds.add(c.id);
		}

		if (locationId) {
			const { data: byLocation } = await supabase
				.from("ghl_locations")
				.select("connection_id, location_name")
				.eq("location_id", locationId);
			for (const l of byLocation ?? []) {
				if (l.connection_id) connectionIds.add(l.connection_id);
				if (l.location_name) locationName = l.location_name;
			}
			const { data: bySynthetic } = await supabase
				.from("ghl_connections")
				.select("id")
				.eq("company_id", `loc:${locationId}`);
			for (const c of bySynthetic ?? []) connectionIds.add(c.id);
		}

		if (connectionIds.size > 0 || viaHighLevel) {
			const { data: access } = connectionIds.size === 0 ? { data: null } : await supabase
				.from("ghl_connection_users")
				.select("id")
				.in("connection_id", Array.from(connectionIds))
				.eq("user_id", userId)
				.limit(1);

			// HighLevel's word alone opens only an account that was signed in inside this very
			// location (or agency view), not every account linked to the agency.
			const strangerHere =
				viaHighLevel && !!access && access.length > 0 && !(await pickableFromSubaccount(userId, companyId, locationId));

			if (!access || access.length === 0 || strangerHere) {
				// The subaccount's name and reauth state are not this account's to read,
				// unless HighLevel says the viewer is in it.
				return Response.json({
					accountLinked: false,
					hasAnyLink: true,
					companyId: companyId ?? null,
					locationId: locationId ?? null,
					locationName: viaHighLevel ? locationName : null,
					activation: viaHighLevel ? activation : null,
				});
			}
		}
	}

	// The account proved itself and HighLevel says where the frame is: note that it was signed
	// in there, so a viewer of that same place may pick it later. Not for a worker box's session.
	if (proof && proof.kind !== "highlevel" && !proof.fromBox) {
		const here = highLevelSubaccount(request.headers.get(HIGHLEVEL_SSO_HEADER), request.headers);
		if (here && (await linkedToSubaccount(userId, here.companyId, here.locationId))) {
			await recordSubaccountUser({ userId, ...here });
		}
	}

	// Load all data in parallel
	const [userRes, templatesRes] =
		await Promise.all([
			supabase
				.from("users")
				.select(
					"id, name, email, has_upgraded, max_storage_bytes, shotstack_api_key_encrypted",
				)
				.eq("id", userId)
				.single(),
			(async () => {
				const orFilter = await visibleTemplateOrFilter(userId);
				return supabase
					.from("shotstack_templates")
					.select(
						"id, name, default_env, is_builtin, source_path, thumbnail_url, thumbnail_updated_at, created_at, updated_at",
					)
					.or(orFilter)
					.order("is_builtin", { ascending: true })
					.order("updated_at", { ascending: false });
			})(),
		]);

	const user = userRes.data;
	if (!user) {
		return Response.json({
			accountLinked: false,
			locationId: locationId ?? null,
			locationName,
			activation,
		});
	}

	const [canConnectSocial, hasEditorAccess] = await Promise.all([
		canConnectSocialAccounts(supabase, userId),
		internalUserHasEditorAccess(userId),
	]);

	return Response.json({
		accountLinked: true,
		locationId: locationId ?? null,
		locationName,
		activation,
		user: {
			name: user.name,
			email: user.email,
			hasUpgraded: !!user.has_upgraded,
			canConnectSocial,
			hasEditorAccess,
			maxStorageBytes: user.max_storage_bytes ?? 0,
			hasByok: !!user.shotstack_api_key_encrypted?.trim(),
		},
		templates: templatesRes.data ?? [],
		shotstack: {
			hasByok: !!user.shotstack_api_key_encrypted?.trim(),
		},
	});
}
