/**
 * HighLevel's Social Planner as a publisher. Core decides what is posted and records it; this file only speaks
 * to HighLevel: create a post (now, or with a scheduleDate HighLevel fires
 * itself), move it, delete it.
 *
 * An account is held two ways. Hosted: on this install's shared location,
 * which only paid plans connect to. Own: on a location the person linked,
 * which posts on any plan. Tokens for both stay in core (lib/ghl): a HighLevel
 * link is also storage and sign-in.
 *
 * HighLevel reports nothing after it accepts a post, so a scheduled post is
 * read as posted once its time has passed. It honours no idempotency key.
 *
 * Server only.
 */

import { ghlFetchForPosting, sanitizeLocationId, sharedGhlLocationId } from "@/lib/ghl";
import { getServiceSupabase } from "@/lib/supabase/service";
import { ghlDeleteCountsAsCancelled } from "@/lib/ghl/schedule-decisions";
import { HOSTED_POSTING_ENDED_CODE, HOSTED_POSTING_ENDED_MESSAGE, hostedPostingEnabled } from "@/lib/posting/hosted";
import { sharedGhlUserId } from "@/lib/site/settings";
import type { Publisher, PublisherContext, PublishErrorCode, PublishOutcome } from "@/lib/posting/types";
import { highLevelConnect } from "./connect";
import { readHighLevelPosts } from "./posts";
import { HIGHLEVEL_SCHEDULE_LEAD_MS, highLevelPostsNow, toHighLevelPayload } from "./map";

type Supabase = ReturnType<typeof getServiceSupabase>;

export function resolveStoredGhlAccountId(
	live: Map<string, string>,
	originId: string | null | undefined,
	storedId: string,
): string {
	return (originId && live.get(originId)) || live.get(storedId) || storedId;
}

/**
 * Whose HighLevel link a call goes through. On the shared location it is the
 * poster: lib/ghl checks their plan and the accounts shared with them. On a
 * person's own location it is the account's owner, whose link it is, so an
 * account shared with someone posts through the owner's HighLevel (owner's
 * decision, 2026-12-01).
 */
export function actingUserFor(locationId: string, posterId: string, ownerId: string | null | undefined): string {
	return locationId === sharedGhlLocationId() ? posterId : ownerId || posterId;
}

/** The owner of an account named on a receipt (a move or cancel later on), looked up once per batch. */
async function receiptActingUser(ctx: PublisherContext, locationId: string, posterId: string, connectionId: string | null): Promise<string> {
	if (locationId === sharedGhlLocationId() || !connectionId) return posterId;
	const owner = await once(ctx, `highlevel:owner:${connectionId}`, async () => {
		const { data } = await getServiceSupabase().from("user_social_connections").select("user_id").eq("id", connectionId).maybeSingle();
		return (data?.user_id as string | undefined) ?? null;
	});
	return actingUserFor(locationId, posterId, owner);
}

/** The HighLevel user a post on this location is made as. Missing means the post would be saved as a draft. */
export async function resolveGhlNativeUserId(supabase: Supabase, locationId: string): Promise<string | null> {
	// Without a user id v3 saves a draft.
	if (locationId === sharedGhlLocationId()) return sharedGhlUserId();
	const { data: locRow } = await supabase
		.from("ghl_locations")
		.select("connection_id")
		.eq("location_id", locationId)
		.eq("is_active", true)
		.maybeSingle();
	if (!locRow?.connection_id) return null;
	const { data: connRow } = await supabase
		.from("ghl_connections")
		.select("ghl_user_id")
		.eq("id", locRow.connection_id)
		.maybeSingle();
	return (connRow?.ghl_user_id as string | null) || null;
}

/**
 * Live HighLevel account ids for a location. Keys include origin id, the full
 * composite id, and the short prefix our database sometimes stores.
 * An empty map means the lookup failed and callers should keep the stored id.
 */
export async function fetchLiveGhlAccountMap(userId: string, locationId: string): Promise<Map<string, string>> {
	const liveAccountMap = new Map<string, string>();
	try {
		const accountsRes = await ghlFetchForPosting(
			userId,
			locationId,
			`/social-media-posting/${encodeURIComponent(locationId)}/accounts`,
			{ method: "GET" },
		);
		if (!accountsRes.ok) {
			const errBody = await accountsRes.text().catch(() => "");
			console.warn(`[highlevel-posting] Could not fetch live accounts (${accountsRes.status}): ${errBody.slice(0, 300)}, using stored ids`);
			return liveAccountMap;
		}
		const accountsData = (await accountsRes.json()) as Record<string, unknown>;
		const dataRoot =
			accountsData.results && typeof accountsData.results === "object" && !Array.isArray(accountsData.results)
				? (accountsData.results as Record<string, unknown>)
				: accountsData;
		const rootKeys = Object.keys(dataRoot);
		const extractAccounts = (items: unknown[]) => {
			for (const acctItem of items) {
				if (!acctItem || typeof acctItem !== "object") continue;
				const a = acctItem as Record<string, unknown>;
				const originId = String(a.originId || a.origin_id || a.profileId || "");
				const id = String(a.id || a._id || "");
				if (originId && id) liveAccountMap.set(originId, id);
				if (id) {
					liveAccountMap.set(id, id);
					const prefixEnd = id.indexOf(`_${locationId}`);
					if (prefixEnd > 0) liveAccountMap.set(id.slice(0, prefixEnd), id);
				}
			}
		};
		if (Array.isArray(dataRoot.accounts)) extractAccounts(dataRoot.accounts);
		for (const key of ["facebook", "instagram", "youtube", "linkedin", "tiktok", "google", "pinterest", "threads", "twitter"]) {
			if (Array.isArray(dataRoot[key])) extractAccounts(dataRoot[key] as unknown[]);
		}
		if (liveAccountMap.size === 0) {
			for (const key of rootKeys) {
				const val = dataRoot[key];
				if (Array.isArray(val) && val.length > 0 && typeof val[0] === "object") extractAccounts(val);
			}
		}
	} catch (err) {
		console.warn("[highlevel-posting] Failed to fetch live accounts:", err);
	}
	return liveAccountMap;
}

/** Pure: the post id in a v3 answer ({ results: { post: { _id } } }, with older shapes as fallbacks). */
export function highLevelPostId(response: unknown): string | undefined {
	if (!response || typeof response !== "object") return undefined;
	const r = response as Record<string, unknown>;
	const post = (r.results as Record<string, unknown> | undefined)?.post as Record<string, unknown> | undefined;
	const id = post?._id ?? post?.id ?? r.id ?? r.postId;
	return typeof id === "string" && id ? id : undefined;
}

/** Pure: what a refused create means to core. */
export function highLevelErrorCode(status: number): PublishErrorCode {
	if (status === 402) return "plan";
	if (status === 401) return "needs_reconnect";
	if (status === 429) return "rate_limited";
	return "provider";
}

function isTimeout(err: unknown): boolean {
	const name = (err as { name?: string } | null)?.name;
	return name === "AbortError" || name === "TimeoutError";
}

async function once<T>(ctx: PublisherContext, key: string, make: () => Promise<T>): Promise<T> {
	const cache = ctx.cache;
	if (!cache) return make();
	if (!cache.has(key)) cache.set(key, make());
	return cache.get(key) as Promise<T>;
}

export const highLevelPublisher: Publisher = {
	id: "highlevel",
	label: "HighLevel",
	signupUrl: (env = process.env) => env.HIGHLEVEL_SIGNUP_URL?.trim() || "https://www.gohighlevel.com/?fp_ref=actioneditor",
	// Hosted is this install's shared location (off unless HIGHLEVEL_HOSTED_POSTING=1); own is a location the person linked.
	levels: (env = process.env) => ({ hosted: hostedPostingEnabled(env), own: true }),
	platforms: [
		{ platform: "facebook", kinds: ["video", "image", "text", "story"] },
		{ platform: "instagram", kinds: ["video", "image", "story"], trialReels: true },
		{ platform: "youtube", kinds: ["video"], titleMax: 100 },
		{ platform: "tiktok", kinds: ["video"] },
		{ platform: "linkedin", kinds: ["video", "image", "text"] },
		{ platform: "pinterest", kinds: ["video", "image"], titleMax: 100 },
		{ platform: "google_business", kinds: ["image", "text"] },
		{ platform: "threads", kinds: ["video", "image", "text"] },
	],
	// Whatever a location lists can be posted to; HighLevel has no X connection.
	supportsPlatform: (platform) => platform !== "x",
	scheduling: { native: true, minLeadMs: HIGHLEVEL_SCHEDULE_LEAD_MS, edit: true, cancel: true },
	reportsStatus: false,
	idempotent: false,
	mediaFetchedAt: "accept",
	// The shared location: core refuses a post to an account on it while this is off.
	hosted: { enabled: (env = process.env) => hostedPostingEnabled(env), endedMessage: HOSTED_POSTING_ENDED_MESSAGE },
	// HighLevel reissues account ids; its rows keep the id in ghl_account_id too.
	legacyAccountIdColumn: true,
	connect: highLevelConnect,
	guide: {
		body: "No charge per connected account, so you can connect as many as you need. It reaches most platforms, but not X. HighLevel has a free trial: sign up, connect your social accounts in its Social Planner, then connect your HighLevel here and import them.",
		linkLabel: "Start a HighLevel trial",
		messageKeys: { body: "highlevelBody", linkLabel: "highlevelLink" },
	},
	// The payload sent to HighLevel carries the post's text as `summary`.
	summarizePost: (payload) => {
		const said = (payload as { summary?: unknown } | null)?.summary;
		return typeof said === "string" ? said : "";
	},

	async connectMethods() {
		return [
			{ id: "hosted", available: hostedPostingEnabled() },
			{ id: "own-account", available: true },
		];
	},

	async publish(req, ctx): Promise<PublishOutcome> {
		const workspace = req.account.externalWorkspaceId;
		if (!workspace) return { state: "failed", code: "not_configured", message: "No GHL location found for this account" };
		const locationId = sanitizeLocationId(workspace);
		const ghlUserId = await once(ctx, `highlevel:user:${locationId}`, () => resolveGhlNativeUserId(getServiceSupabase(), locationId));
		if (!ghlUserId) {
			return { state: "failed", code: "not_configured", message: "HighLevel user id is missing for this location" };
		}
		const actAs = actingUserFor(locationId, ctx.userId, req.account.ownerUserId);
		const live = await once(ctx, `highlevel:accounts:${locationId}`, () => fetchLiveGhlAccountMap(actAs, locationId));
		const accountId = resolveStoredGhlAccountId(live, req.account.originId, req.account.externalAccountId);

		const payload = toHighLevelPayload(req.post, accountId, req.scheduledFor);
		payload.userId = ghlUserId;

		let res: Response;
		try {
			res = await ghlFetchForPosting(actAs, locationId, `/social-media-posting/${encodeURIComponent(locationId)}/posts`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
			});
		} catch (err) {
			// No answer: HighLevel may or may not have the post.
			if (isTimeout(err)) return { state: "unknown", message: "HighLevel did not answer in time.", payload };
			return { state: "failed", code: "provider", message: err instanceof Error ? err.message : "GHL API call failed", payload };
		}
		const response = (await res.json().catch(() => null)) as unknown;
		if (!res.ok) {
			// Our own refusals (the plan gate, shared posting ended) carry a sentence for the person.
			const ours = (response as { code?: unknown; error?: unknown } | null) ?? {};
			const said = typeof ours.code === "string" && typeof ours.error === "string" ? ours.error : null;
			return {
				state: "failed",
				code: ours.code === HOSTED_POSTING_ENDED_CODE ? "not_configured" : highLevelErrorCode(res.status),
				message: said ?? `GHL API ${res.status}: ${JSON.stringify(response)}`,
				payload,
				response,
			};
		}
		return {
			state: payload.scheduleDate ? "accepted" : "published",
			externalPostId: highLevelPostId(response),
			accountId: accountId !== req.account.externalAccountId ? accountId : undefined,
			payload,
			response,
		};
	},

	/** PUT keeps the post id. v3 wants accountIds, type and userId again, so the stored payload is sent back with the new time. */
	async reschedule(receipt, scheduledFor, ctx): Promise<PublishOutcome> {
		if (!receipt.externalPostId || !receipt.externalWorkspaceId) {
			return { state: "failed", code: "provider", message: "This post has no HighLevel id to move." };
		}
		// A time inside the lead cannot be a scheduleDate: core cancels and posts now instead.
		if (highLevelPostsNow(scheduledFor)) {
			return { state: "failed", code: "unsupported", message: "That time is too near for HighLevel to schedule." };
		}
		const locationId = receipt.externalWorkspaceId;
		const stored = receipt.payload && typeof receipt.payload === "object" ? (receipt.payload as Record<string, unknown>) : {};
		const payload = { ...stored, scheduleDate: scheduledFor, status: "scheduled", scheduleTimeUpdated: true };
		try {
			const res = await ghlFetchForPosting(
				await receiptActingUser(ctx, locationId, receipt.userId || ctx.userId, receipt.connectionId),
				locationId,
				`/social-media-posting/${encodeURIComponent(locationId)}/posts/${encodeURIComponent(receipt.externalPostId)}`,
				{ method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) },
			);
			if (res.ok) return { state: "accepted", externalPostId: receipt.externalPostId, payload: { ...stored, scheduleDate: scheduledFor, status: "scheduled" } };
			const response = await res.json().catch(() => null);
			console.error(`[highlevel-posting] edit failed for ${receipt.externalPostId}: ${res.status}`, response);
			return { state: "failed", code: highLevelErrorCode(res.status), message: `GHL API ${res.status}`, response };
		} catch (err) {
			console.error(`[highlevel-posting] reschedule exception for ${receipt.externalPostId}:`, err);
			return { state: "failed", code: "provider", message: err instanceof Error ? err.message : "GHL API call failed" };
		}
	},

	/** Cancelled only when HighLevel confirms the post is gone (2xx) or was already gone (404). */
	async cancel(receipt, ctx) {
		if (!receipt.externalPostId || !receipt.externalWorkspaceId) return "failed";
		const locationId = receipt.externalWorkspaceId;
		try {
			const res = await ghlFetchForPosting(
				await receiptActingUser(ctx, locationId, receipt.userId || ctx.userId, receipt.connectionId),
				locationId,
				`/social-media-posting/${encodeURIComponent(locationId)}/posts/${encodeURIComponent(receipt.externalPostId)}`,
				{ method: "DELETE" },
			);
			if (res.status === 404) return "already_gone";
			if (ghlDeleteCountsAsCancelled(res.status)) return "cancelled";
			console.warn(`[highlevel-posting] delete returned ${res.status} for post ${receipt.externalPostId}`);
			return "failed";
		} catch (err) {
			console.error(`[highlevel-posting] delete failed for post ${receipt.externalPostId}:`, err);
			return "failed";
		}
	},
	async posts(account, limit, ctx) {
		if (!account.externalWorkspaceId) throw new Error("no HighLevel location");
		const locationId = sanitizeLocationId(account.externalWorkspaceId);
		const actAs = actingUserFor(locationId, ctx.userId, account.ownerUserId);
		const live = await once(ctx, `highlevel:accounts:${locationId}`, () => fetchLiveGhlAccountMap(actAs, locationId));
		return readHighLevelPosts(actAs, locationId, resolveStoredGhlAccountId(live, account.originId, account.externalAccountId), limit);
	},
};
