import { requireAppOrigin } from "@/lib/site/app-origin";
import { ownConnectLinks } from "@/lib/posting/connect-link";
import { type ExtractedProfile, extractAllProfiles, signInPlatform } from "@/lib/ghl/social-profiles";
import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import {
	assertPipelineAccess,
	PipelineAccessError,
} from "@/lib/pipeline/access";
import { getServiceSupabase } from "@/lib/supabase/service";
import { POSTING_KEYS_PATH } from "@/lib/posting/hosted";
import { postingAbility } from "@/lib/posting/accounts";
import { knownPublisher } from "@/lib/posting/publishers";
import { publisherTrialReels } from "@/lib/posting/trial-reels";
import { publisherIdOf } from "@/lib/posting/types";
import { socialAccountsChanged } from "@/lib/social/accounts-changed";
import { TYPED_LOCATION } from "@/lib/social/typed-accounts-store";
import { checkSocialConnectQuota, socialLimitResponse } from "@/lib/posting/connect-quota";
import { isSharedGhlLocation, requireSharedGhlLocationId } from "@/lib/ghl/shared-location";
import { checkAccountIdClaim, isSocialConnectPlatform, resolveConnectOwner, socialConnectUrl } from "@/lib/posting/connect-token";

const GHL_API_BASE =
	process.env.GHL_API_BASE || "https://services.leadconnectorhq.com";

const CONNECTION_COLUMNS =
	"id, user_id, platform, ghl_account_id, ghl_location_id, display_name, account_type, avatar_url, profile_url, publisher, hosting, status, created_at, updated_at";

type ConnectionRow = {
	id: string;
	user_id: string;
	platform: string | null;
	publisher: string | null;
	hosting: string | null;
	status: string | null;
	[key: string]: unknown;
};

/**
 * One list whatever service holds an account (owner, 2026-12-01): each row says
 * which service (`publisher`, `source`), whether it can be posted to here
 * (`can_post`) and why not (`cannot_post_reason`), and whether it is the
 * person's own (`is_owner`). user_id is not sent, nor, on a row that is not
 * the caller's, the HighLevel account id (with it anyone could save the
 * account under themselves; lib/posting/connect-token.ts checkAccountIdClaim).
 */
function describe(rows: readonly ConnectionRow[], isOwner: (row: ConnectionRow) => boolean) {
	const seen = new Set<string>();
	const out: Array<Record<string, unknown>> = [];
	for (const row of rows) {
		if (seen.has(row.id)) continue;
		seen.add(row.id);
		const { user_id: _owner, ...rest } = row;
		const mine = isOwner(row);
		if (!mine) delete rest.ghl_account_id;
		const publisher = publisherIdOf(row.publisher);
		const onShared = isSharedGhlLocation(typeof row.ghl_location_id === "string" ? row.ghl_location_id : null);
		const ability = postingAbility({
			publisher,
			platform: row.platform ?? "",
			hosting: row.hosting === "own" ? "own" : "hosted",
			needsReconnect: row.status === "needs_reconnect",
		});
		out.push({
			...rest,
			publisher,
			source: ability.source,
			can_post: ability.canPost,
			cannot_post_reason: ability.reason,
			is_owner: mine,
			// Whether it sits on this site's shared HighLevel location (the page cannot know its id).
			on_shared_location: onShared,
			// The person's own account at the service: marked so on the row, or, for a publisher that
			// also has a shared workspace (rows from before `hosting`), one that sits on another workspace.
			own_account: row.hosting === "own" || (!!knownPublisher(publisher)?.hosted && !!row.ghl_location_id && !onShared),
			// From the publisher's `scheduling.supported` (lib/posting/types.ts). False: the review card
			// turns its schedule controls off, and a later time is refused (lib/posting/schedule-check.ts).
			can_schedule: ability.canSchedule,
			// Whether its service can post a trial reel here (Instagram): the pages offer the switch only then.
			trial_reels: publisherTrialReels(knownPublisher(publisher), row.platform),
		});
	}
	return out;
}

const isConnected = (row: ConnectionRow) => row.ghl_location_id !== TYPED_LOCATION;

/** Connections shared with `userId` (social_connection_shares), with their columns. */
async function sharedConnections(supabase: ReturnType<typeof getServiceSupabase>, userId: string): Promise<ConnectionRow[]> {
	const { data: shareRows } = await supabase.from("social_connection_shares").select("connection_id").eq("user_id", userId);
	const ids = (shareRows ?? []).map((s) => s.connection_id as string);
	if (ids.length === 0) return [];
	const { data } = await supabase
		.from("user_social_connections")
		.select(CONNECTION_COLUMNS)
		.in("id", ids)
		.order("created_at", { ascending: false });
	return (data ?? []) as unknown as ConnectionRow[];
}

/**
 * GET /api/social-connections
 * GET /api/social-connections?pipelineId=...
 *
 * Without pipelineId: list the caller's own connected accounts plus accounts
 * explicitly shared with them.
 *
 * Accounts the person typed in (./typed) cannot be posted to, so a list to pick from never has
 * them: only ?typed=1, for the page that manages accounts, does.
 *
 * With pipelineId: the caller is acting inside a (possibly shared) pipeline.
 * Posts for that pipeline are published through the pipeline OWNER's accounts
 * (syncScheduleToGhl scopes connections to the queue row's user_id = owner), so
 * we return the OWNER's accounts here. This lets a shared editor target the
 * accounts that will actually post, closing the gap where they'd otherwise pick
 * their own (unusable) accounts. Authorized via pipeline access (viewer+).
 */
export async function GET(request: AppRequest) {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	const userId = readSessionCookie(raw);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const supabase = getServiceSupabase();
	const pipelineId = request.nextUrl.searchParams.get("pipelineId");
	const withTyped = request.nextUrl.searchParams.get("typed") === "1";

	// ── Pipeline-scoped: return the pipeline owner's accounts ──────────────
	if (pipelineId) {
		let ownerId: string;
		try {
			const membership = await assertPipelineAccess(
				supabase,
				pipelineId,
				userId,
				"viewer",
			);
			ownerId = membership.ownerId;
		} catch (e) {
			if (e instanceof PipelineAccessError) {
				return Response.json({ error: e.message }, { status: e.status });
			}
			throw e;
		}

		const { data: ownerConns, error: ownerErr } = await supabase
			.from("user_social_connections")
			.select(CONNECTION_COLUMNS)
			.eq("user_id", ownerId)
			.order("created_at", { ascending: false });

		if (ownerErr) {
			return Response.json({ error: ownerErr.message }, { status: 500 });
		}

		// The owner's own accounts and those shared with the owner: posts go out as
		// the owner. The caller manages an account only when it is theirs.
		const connections = describe(
			[...((ownerConns ?? []) as unknown as ConnectionRow[]).filter(isConnected), ...(await sharedConnections(supabase, ownerId))],
			(row) => row.user_id === userId,
		);
		return Response.json({ connections });
	}

	// ── Default: caller's own + shared-with-caller accounts ────────────────
	const { data: owned, error: ownedErr } = await supabase
		.from("user_social_connections")
		.select(CONNECTION_COLUMNS)
		.eq("user_id", userId)
		.order("created_at", { ascending: false });

	if (ownedErr) {
		return Response.json({ error: ownedErr.message }, { status: 500 });
	}

	const connections = describe(
		[...((owned ?? []) as unknown as ConnectionRow[]).filter((row) => withTyped || isConnected(row)), ...(await sharedConnections(supabase, userId))],
		(row) => row.user_id === userId,
	);

	const [quota, ownLinks] = await Promise.all([
		checkSocialConnectQuota(supabase, userId, { where: "social-connections:list" }),
		// Connect links into the person's own Upload-Post or HighLevel: any plan.
		ownConnectLinks(supabase, userId, request.nextUrl.origin).catch(() => []),
	]);
	const canConnect = quota.allowed;
	// A signed link that expires (lib/posting/connect-token.ts): an account id is not a permission.
	let connectUrl = "";
	if (canConnect) {
		try {
			connectUrl = socialConnectUrl(userId, requireAppOrigin({ request }));
		} catch {
			connectUrl = "";
		}
	}

	return Response.json({
		connections,
		userId,
		connectUrl,
		canConnect,
		ownConnectLinks: ownLinks,
		// Set when accounts are connected with the person's own key or HighLevel, in Settings.
		...(quota.ended ? { connectIn: POSTING_KEYS_PATH } : {}),
		// Profiles connected through our HighLevel, and the plan's limit (null = none).
		socialQuota: { used: quota.used, limit: quota.limit },
	});
}

/**
 * Whether one of `ids` (HighLevel's reconnect list, from the browser) names a
 * connection `userId` already has on this platform, by its HighLevel account
 * id or its profile's origin id. Two `.in()` reads, so no id reaches a filter
 * string.
 */
async function ownsReconnectAccount(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
	platform: string,
	ids: string[] | undefined,
): Promise<boolean> {
	const wanted = [...new Set((ids ?? []).map((id) => id.trim()).filter((id) => id && id.length <= 200))].slice(0, 20);
	if (wanted.length === 0) return false;
	for (const column of ["ghl_account_id", "origin_id"] as const) {
		const { data, error } = await supabase
			.from("user_social_connections")
			.select("id")
			.eq("user_id", userId)
			.eq("platform", platform)
			.in(column, wanted)
			.limit(1);
		if (error) return false;
		if ((data ?? []).length > 0) return true;
	}
	return false;
}

/**
 * POST /api/social-connections
 *
 * Two-phase flow after the GHL OAuth popup sends postMessage:
 *
 * Phase 1 — Discovery (no selectedOriginId in body):
 *   Fetch the available profiles/pages from GHL and return them.
 *   If only one is available, auto-attach it (skip to phase 2).
 *
 * Phase 2 — Attach (selectedOriginId provided in body):
 *   Attach the chosen profile to the GHL location and save it in our DB.
 */
export async function POST(request: AppRequest) {
	let body: {
		platform?: string;
		accountId?: string;
		reconnectAccounts?: string[];
		/** The /connect/<token> page's token: who the account is for, without a sign-in. */
		connectToken?: string;
		/** Set in phase 2 to pick a specific profile */
		selectedOriginId?: string;
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	if (!body || typeof body !== "object") {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	// Who the account is for: a signed connect token (the shareable page), else
	// the session. An account id in the body (the old forUser field) is ignored.
	const cookieStore = await cookies();
	const owner = resolveConnectOwner({
		sessionUserId: readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value),
		connectToken: body.connectToken,
	});
	if (!owner) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	const userId = owner.ownerId;

	const { accountId, selectedOriginId } = body;
	const { platform, signedInAs } = signInPlatform(typeof body.platform === "string" ? body.platform : "");
	if (!platform || !accountId || typeof accountId !== "string") {
		return Response.json(
			{ error: "platform and accountId are required" },
			{ status: 400 },
		);
	}
	if (!isSocialConnectPlatform(platform)) {
		return Response.json({ error: "Unsupported platform" }, { status: 400 });
	}
	const reconnectAccounts = Array.isArray(body.reconnectAccounts)
		? body.reconnectAccounts.filter((a): a is string => typeof a === "string")
		: undefined;

	const supabase = getServiceSupabase();

	// HighLevel hands the accountId to the browser only, so the server cannot
	// tie it to this person's OAuth: an id someone else already saved is theirs
	// unless they shared it (lib/posting/connect-token.ts).
	const claim = await checkAccountIdClaim(supabase, { ownerId: userId, accountId }).catch(() => null);
	if (!claim) {
		return Response.json({ error: "Could not check this account. Try again." }, { status: 500 });
	}
	if (!claim.ok) {
		return Response.json({ error: claim.error, code: "account_claimed" }, { status: 409 });
	}

	try {
		// Get valid location token
		const { data: loc } = await supabase
			.from("ghl_locations")
			.select("id")
			.eq("location_id", requireSharedGhlLocationId())
			.eq("is_active", true)
			.limit(1)
			.maybeSingle();

		if (!loc) {
			return Response.json(
				{ error: "Shared location not found" },
				{ status: 500 },
			);
		}

		const { getValidLocationToken } = await import("@/lib/ghl");
		const token = await getValidLocationToken(loc.id);

		// ── Step 1: Fetch all available profiles from GHL ────────────
		let allProfiles: ExtractedProfile[] = [];
		let meta: Record<string, unknown> = {};

		try {
			const detailsRes = await fetch(
				`${GHL_API_BASE}/social-media-posting/oauth/${requireSharedGhlLocationId()}/${encodeURIComponent(signedInAs)}/accounts/${encodeURIComponent(accountId)}`,
				{
					headers: {
						Accept: "application/json",
						Authorization: `Bearer ${token}`,
						Version: "2021-07-28",
					},
				},
			);

			if (detailsRes.ok) {
				const details = (await detailsRes.json()) as Record<string, unknown>;
				meta = details;
				allProfiles = extractAllProfiles(platform, details);
				console.log(
					`[social-connections] Found ${allProfiles.length} profiles for ${platform}:`,
					allProfiles.map((p) => `${p.name} (${p.attachType}:${p.originId})`),
				);
				if (allProfiles.length === 0) {
					console.log(
						`[social-connections] DEBUG: Full GHL response (0 profiles):`,
						JSON.stringify(details).slice(0, 2000),
					);
				}
			} else {
				const errText = await detailsRes.text();
				console.error(
					`[social-connections] Get-accounts failed (${detailsRes.status}):`,
					errText.slice(0, 500),
				);
			}
		} catch (detailErr) {
			console.error("[social-connections] Failed to fetch details:", detailErr);
		}

		// ── Phase 1: If multiple profiles and no selection, return the list ──
		if (allProfiles.length > 1 && !selectedOriginId) {
			return Response.json({
				ok: false,
				needsSelection: true,
				profiles: allProfiles.map((p) => ({
					originId: p.originId,
					attachType: p.attachType,
					name: p.name,
					avatar: p.avatar,
					type: p.type,
					profileUrl: p.profileUrl,
					isConnected: p.isConnected,
				})),
			});
		}

		// ── Phase 2: Pick the profile to attach ─────────────────────
		let chosen: ExtractedProfile | undefined;
		if (selectedOriginId) {
			chosen = allProfiles.find((p) => p.originId === selectedOriginId);
		}
		if (!chosen && allProfiles.length > 0) {
			chosen = allProfiles[0];
		}

		if (!chosen) {
			return Response.json(
				{ error: "No profiles found for this account" },
				{ status: 422 },
			);
		}

		// Each profile on our shared location counts toward the plan's limit.
		// Checked here, once the profile is known: reconnecting one the account
		// already has is always allowed, even past the limit after a downgrade.
		// `reconnectAccounts` comes from the browser, so it is a reconnect only for
		// an account this person already has a row for; otherwise any caller could
		// send one id and skip the limit. The quota check also finds the chosen
		// profile among their rows on its own.
		const quota = await checkSocialConnectQuota(supabase, userId, {
			reconnect: await ownsReconnectAccount(supabase, userId, platform, reconnectAccounts),
			account: { platform, originId: chosen.originId, accountId },
			where: "social-connections",
		});
		if (!quota.allowed) return socialLimitResponse(quota);

		// ── Step 2: Attach the chosen profile to the GHL location ───
		try {
			const attachRes = await fetch(
				`${GHL_API_BASE}/social-media-posting/oauth/${requireSharedGhlLocationId()}/${encodeURIComponent(platform)}/accounts/${encodeURIComponent(accountId)}`,
				{
					method: "POST",
					headers: {
						Accept: "application/json",
						Authorization: `Bearer ${token}`,
						Version: "2021-07-28",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						type: chosen.attachType,
						originId: chosen.originId,
						name: chosen.name,
						avatar: chosen.avatar,
						...(reconnectAccounts?.length ? { reconnectAccounts } : {}),
					}),
				},
			);

			if (!attachRes.ok) {
				const errBody = await attachRes.text();
				console.error(
					`[social-connections] Attach failed (${attachRes.status}):`,
					errBody.slice(0, 500),
				);
			} else {
				console.log(
					`[social-connections] Account attached: ${platform}/${accountId}/${chosen.originId}`,
				);
			}
		} catch (attachErr) {
			console.error("[social-connections] Attach error:", attachErr);
		}

		// ── Step 3: Upsert the connection in our database ───────────
		// NOTE: We intentionally allow duplicate rows in the DB for the
		// same social profile (e.g. from re-connections with different
		// origin_ids). Deduplication happens at display time in the
		// integrations page, grouping by origin_id / display_name.
		const { data: connection, error: upsertErr } = await supabase
			.from("user_social_connections")
			.upsert(
				{
					user_id: userId,
					platform,
					ghl_account_id: accountId,
					origin_id: chosen.originId,
					display_name: chosen.name || `${platform} account`,
					account_type: chosen.type,
					avatar_url: chosen.avatar,
					profile_url: chosen.profileUrl,
					meta,
					ghl_location_id: requireSharedGhlLocationId(),
					updated_at: new Date().toISOString(),
				},
				{
					onConflict: "user_id,platform,ghl_account_id,origin_id",
				},
			)
			.select(
				"id, platform, ghl_account_id, display_name, account_type, avatar_url, profile_url, created_at",
			)
			.single();

		if (upsertErr) {
			console.error("[social-connections] Upsert failed:", upsertErr);
			return Response.json({ error: upsertErr.message }, { status: 500 });
		}

		await socialAccountsChanged(supabase, userId);
		return Response.json({ ok: true, connection });
	} catch (err) {
		const msg = err instanceof Error ? err.message : "Unknown error";
		console.error("[social-connections] Error:", err);
		return Response.json({ error: msg }, { status: 500 });
	}
}

/**
 * DELETE /api/social-connections?id=...
 *
 * Disconnect a social media account.
 */
export async function DELETE(request: AppRequest) {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	const userId = readSessionCookie(raw);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const connectionId = request.nextUrl.searchParams.get("id");
	if (!connectionId) {
		return Response.json({ error: "Missing connection id" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	const { error } = await supabase
		.from("user_social_connections")
		.delete()
		.eq("id", connectionId)
		.eq("user_id", userId);

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	await socialAccountsChanged(supabase, userId);
	return Response.json({ ok: true });
}
