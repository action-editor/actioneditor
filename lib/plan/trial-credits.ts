/**
 * The Free plan's monthly cloud credits
 * (supabase/schema.sql, monthly pool in
 * supabase/schema.sql).
 *
 * Nothing on the backend is free beyond the 500 MB of storage: every cloud
 * task a Free account starts (a transcription, a vision index, a vision ask
 * over MCP, a director video or revision, a generation) takes one of 30
 * credits a month, which reset on the sign-up day of the month. Generation
 * also has its own cap of 5 a month and director revisions 5 per video.
 * Background work (crons, auto-indexing on upload, a transcription released
 * from a closed tab) never spends one, and work in the user's own tab is
 * unmetered.
 *
 * Every account without cloud processing has the credits, a downgraded one
 * too. Paid users never touch this table. At most three accounts per IP start
 * using credits in a day (`trial_claims`); that cap only refuses anyone while
 * TRIAL_IP_CAP_ENFORCE=1.
 */

/** Accounts per IP that may start using credits in 24 hours. */
const TRIAL_ACCOUNTS_PER_IP = 3;

export function trialIpCapEnforced(): boolean {
	return process.env.TRIAL_IP_CAP_ENFORCE === "1";
}

/** The browser's IP as the platform reports it (lib/util/client-ip.ts), or null. */
export function requestIp(request: Request): string | null {
	return clientIp(request.headers);
}

/** Raw IPs are never stored. Web Crypto, so this module stays loadable anywhere. */
async function hashIp(ip: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`trial-ip:${ip}`));
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Record the IP an account first used credits from. Resolves true when the
 * account is over the cap and the cap is enforced; in shadow mode a block is
 * only logged.
 */
export async function claimTrialIp(
	userId: string,
	ip: string,
	supabase: SupabaseClient = getServiceSupabase(),
): Promise<boolean> {
	const { data, error } = await supabase.rpc("claim_trial", {
		p_user_id: userId,
		p_ip_hash: await hashIp(ip),
		p_max_accounts: TRIAL_ACCOUNTS_PER_IP,
	});
	if (error) throw new Error(`trial claim failed: ${error.message}`);
	if (data !== true) return false;
	if (!trialIpCapEnforced()) {
		console.warn("[trial-credits] would block: over the per-IP account cap", { userId });
		return false;
	}
	return true;
}

async function blockedByIpCap(userId: string, supabase: SupabaseClient): Promise<boolean> {
	if (!trialIpCapEnforced()) return false;
	const { data } = await supabase.from("trial_claims").select("blocked").eq("user_id", userId).maybeSingle();
	return data?.blocked === true;
}

import type { SupabaseClient } from "@supabase/supabase-js";
import { entitlementsEnforced, getEntitlements } from "@/lib/plan/entitlements-read";
import {
	TRIAL_BUCKET_FEATURE,
	TRIAL_BUCKETS,
	type TrialBucket,
	type TrialCharge,
	trialBucketForTool,
	trialCreditsForJob,
} from "@/lib/job/requirements";
import { TRIAL_COPY, trialResetLabel, upgradeOffersForFeature } from "@/lib/plan/upgrade-offers";

/** The one pool in `trial_pool_limits`. */
const TRIAL_POOL_NAME = "cloud";
import { boughtCloudCredits } from "@/lib/access/store";
import { getServiceSupabase } from "@/lib/supabase/service";
import { SITE_CLOUD_LANES } from "@/lib/site/site-gpu";
import { backendServesLane, siteSettings } from "@/lib/site/settings";
import { clientIp } from "@/lib/util/client-ip";

export interface TrialGrant {
	granted: boolean;
	/** Credits left in this bucket after this one (per video for revisions). */
	remaining: number;
}

/**
 * Take one credit for `refId`: the month's free one while the account has them, else a bought one
 * (a credit pack, lib/access/types.ts). Idempotent: the same ref never costs twice, and a ref whose
 * job failed gets its credit back. `remaining` counts free and bought credits left.
 */
export async function consumeTrialCredit(
	userId: string,
	bucket: TrialBucket,
	refId: string,
	opts: { jobId?: string | null; scope?: string; supabase?: SupabaseClient } = {},
): Promise<TrialGrant> {
	const supabase = opts.supabase ?? getServiceSupabase();
	if (await freeCreditsUsable(userId, supabase)) {
		const { data, error } = await supabase.rpc("consume_trial_credit", {
			p_user_id: userId,
			p_bucket: bucket,
			p_ref_id: refId,
			p_job_id: opts.jobId ?? null,
			p_scope: opts.scope ?? "",
		});
		if (error) throw new Error(`trial credit failed: ${error.message}`);
		const row = (Array.isArray(data) ? data[0] : data) as { granted?: boolean; remaining?: number } | null;
		if (row?.granted === true) return { granted: true, remaining: Number(row.remaining ?? 0) + (await boughtCreditsLeft(userId, supabase)) };
	}
	return consumeBoughtCredit(userId, bucket, refId, { jobId: opts.jobId, supabase });
}

/** Whether the account has any cloud credits to spend now: the month's free ones or bought ones. */
export async function cloudCreditsUsable(userId: string, supabase: SupabaseClient = getServiceSupabase()): Promise<boolean> {
	return (await freeCreditsUsable(userId, supabase)) || (await boughtCreditsLeft(userId, supabase)) > 0;
}

/** Whether the account spends the month's free credits now: eligible, the site gives them, and its IP is not over the cap. */
async function freeCreditsUsable(userId: string, supabase: SupabaseClient): Promise<boolean> {
	if (!(await getEntitlements(userId, supabase)).trialEligible) return false;
	return !(await blockedByIpCap(userId, supabase));
}

/** Bought credits (credit packs) left: what was bought less what work that did not fail spent. 0 when none or unreadable. */
export async function boughtCreditsLeft(userId: string, supabase: SupabaseClient = getServiceSupabase()): Promise<number> {
	try {
		const total = await boughtCloudCredits(userId);
		if (total <= 0) return 0;
		const { data, error } = await supabase.rpc("bought_credits_used", { p_user_id: userId });
		if (error) return 0;
		return Math.max(total - Number(data ?? 0), 0);
	} catch {
		return 0;
	}
}

/** The bucket a bought credit drawn for search storage is filed under (lib/store-billing): not a trial bucket, so the month's free credits never pay for it. */
export const SEARCH_STORAGE_BUCKET = "search_storage";

/** Take one bought credit for `refId` (no monthly reset and no bucket caps). */
export async function consumeBoughtCredit(
	userId: string,
	bucket: TrialBucket | typeof SEARCH_STORAGE_BUCKET,
	refId: string,
	opts: { jobId?: string | null; supabase: SupabaseClient },
): Promise<TrialGrant> {
	const total = await boughtCloudCredits(userId).catch(() => 0);
	if (total <= 0) return { granted: false, remaining: 0 };
	const { data, error } = await opts.supabase.rpc("consume_bought_credit", {
		p_user_id: userId,
		p_bucket: bucket,
		p_ref_id: refId,
		p_job_id: opts.jobId ?? null,
		p_total: total,
	});
	if (error) throw new Error(`bought credit failed: ${error.message}`);
	const row = (Array.isArray(data) ? data[0] : data) as { granted?: boolean; remaining?: number } | null;
	return { granted: row?.granted === true, remaining: Number(row?.remaining ?? 0) };
}

export interface TrialCredits {
	limit: number;
	remaining: number;
	/** ISO timestamp of the next monthly reset. */
	resetsAt: string | null;
	/** False when what is left was bought (a credit pack), not the month's free credits: it is then not called free. */
	free?: boolean;
}

export interface TrialBalance {
	/** The month's free credits apply (Free plan, the site gives them, IP not over the cap). */
	eligible: boolean;
	/** Bought credits left (credit packs), counted into every bucket below: they have no monthly reset or bucket cap. */
	bought: number;
	/** The monthly pool every bucket draws from. */
	pool: TrialCredits | null;
	/** Per bucket: its own cap or the pool, whichever is smaller. Revisions are per video, so only their cap is known here. */
	buckets: Record<TrialBucket, TrialCredits>;
}

/** The monthly pool this cycle: its cap, what is left, and when it resets. */
async function poolBalance(userId: string, supabase: SupabaseClient): Promise<TrialCredits | null> {
	const { data, error } = await supabase.rpc("trial_pool_balance", { p_user_id: userId, p_pool: TRIAL_POOL_NAME });
	if (error) throw new Error(`trial pool read failed: ${error.message}`);
	const row = (Array.isArray(data) ? data[0] : data) as
		| { credit_limit?: number; remaining?: number; cycle_end?: string }
		| null;
	if (!row) return null;
	return {
		limit: Number(row.credit_limit ?? 0),
		remaining: Math.max(Number(row.remaining ?? 0), 0),
		resetsAt: typeof row.cycle_end === "string" ? row.cycle_end : null,
	};
}

/** What is left in the pool and each bucket this month. */
export async function getTrialBalance(
	userId: string,
	supabase: SupabaseClient = getServiceSupabase(),
): Promise<TrialBalance> {
	const [entitlements, { data: limits, error }, blocked, pool, bought] = await Promise.all([
		getEntitlements(userId, supabase),
		supabase.from("trial_credit_limits").select("bucket, credit_limit, counted_per"),
		blockedByIpCap(userId, supabase),
		poolBalance(userId, supabase),
		boughtCreditsLeft(userId, supabase),
	]);
	if (error) throw new Error(`trial limits read failed: ${error.message}`);
	const eligible = entitlements.trialEligible && !blocked;
	const resetsAt = pool?.resetsAt ?? null;
	const buckets = {} as TrialBalance["buckets"];
	for (const bucket of TRIAL_BUCKETS) {
		const row = (limits ?? []).find((l) => l.bucket === bucket);
		const limit = Number(row?.credit_limit ?? 0);
		let remaining = limit;
		if (eligible && row?.counted_per === "user") {
			const { data: used } = await supabase.rpc("trial_credits_used", {
				p_user_id: userId,
				p_bucket: bucket,
				p_scope: "",
			});
			remaining = Math.max(limit - Number(used ?? 0), 0);
		}
		if (pool) remaining = Math.min(remaining, pool.remaining);
		buckets[bucket] = { limit: (eligible ? limit : 0) + bought, remaining: (eligible ? remaining : 0) + bought, resetsAt, free: eligible };
	}
	return { eligible, bought, pool: eligible ? pool : pool ? { ...pool, remaining: 0 } : null, buckets };
}

/** When this account's monthly credits next reset (ISO), or null when unknown. */
export async function trialResetsAt(
	userId: string,
	supabase: SupabaseClient = getServiceSupabase(),
): Promise<string | null> {
	return (await poolBalance(userId, supabase))?.resetsAt ?? null;
}

/**
 * For the editor's counts: each bucket's credits, or null where the plan
 * already covers it (or nothing is enforced yet), so no count is shown.
 */
export type TrialMeter = Record<TrialBucket, TrialCredits | null>;

export async function getTrialMeter(
	userId: string,
	supabase: SupabaseClient = getServiceSupabase(),
): Promise<TrialMeter> {
	const meter = Object.fromEntries(TRIAL_BUCKETS.map((b) => [b, null])) as TrialMeter;
	if (!entitlementsEnforced()) return meter;
	const [entitlements, balance] = await Promise.all([
		getEntitlements(userId, supabase),
		getTrialBalance(userId, supabase),
	]);
	for (const bucket of TRIAL_BUCKETS) {
		if (!entitlements.features.includes(TRIAL_BUCKET_FEATURE[bucket])) meter[bucket] = balance.buckets[bucket];
	}
	return meter;
}

/**
 * Whether the account may still start trial work in `bucket`. Spends nothing.
 * With `ip` (a browser request), it also counts toward that IP's account cap.
 */
export async function trialAvailable(
	userId: string,
	bucket: TrialBucket,
	opts: { ip?: string | null } = {},
): Promise<boolean> {
	return (await trialAdmission(userId, bucket, opts)) !== null;
}

/** Whether this site runs the work a credit in `bucket` pays for on its own machines (/admin → Site): where it does not, no credit is offered or spent. */
function siteRunsBucket(bucket: TrialBucket): boolean {
	const lane = Object.entries(SITE_CLOUD_LANES).find(([, b]) => b === bucket)?.[0];
	return lane ? backendServesLane(lane) : siteSettings().backend;
}

/** {@link trialAvailable}, with what is left before this use; null when nothing is, or the site does not run that work. */
export async function trialAdmission(
	userId: string,
	bucket: TrialBucket,
	opts: { ip?: string | null } = {},
): Promise<TrialCredits | null> {
	if (!siteRunsBucket(bucket)) return null;
	const balance = await getTrialBalance(userId);
	const credits = balance.buckets[bucket];
	if (credits.remaining <= 0) return null;
	// The per-IP account cap is for the free credits; bought ones are the buyer's.
	const spendsFree = balance.eligible && credits.remaining > balance.bought;
	if (spendsFree && opts.ip && (await claimTrialIp(userId, opts.ip))) return balance.bought > 0 ? credits : null;
	return credits;
}

/** Credits left in `bucket`, for telling the user or their agent. */
export async function trialRemaining(userId: string, bucket: TrialBucket): Promise<number> {
	return (await getTrialBalance(userId)).buckets[bucket].remaining;
}

/**
 * Take every credit in `charges`, or report which bucket ran out. A partial
 * take is harmless: those rows count only while the job they cover lives, and
 * a refused job fails.
 */
export async function consumeTrialCharges(
	userId: string,
	charges: readonly TrialCharge[],
	opts: { jobId?: string | null; supabase?: SupabaseClient } = {},
): Promise<
	| { granted: true; last: { bucket: TrialBucket; remaining: number } | null }
	| { granted: false; bucket: TrialBucket }
> {
	let last: { bucket: TrialBucket; remaining: number } | null = null;
	for (const charge of charges) {
		const grant = await consumeTrialCredit(userId, charge.bucket, charge.ref, {
			jobId: opts.jobId,
			scope: charge.scope,
			supabase: opts.supabase,
		});
		if (!grant.granted) return { granted: false, bucket: charge.bucket };
		last = { bucket: charge.bucket, remaining: grant.remaining };
	}
	return { granted: true, last };
}

/** A bucket's credit limit (per video for director revisions). */
export async function trialLimit(
	bucket: TrialBucket,
	supabase: SupabaseClient = getServiceSupabase(),
): Promise<number> {
	const { data } = await supabase
		.from("trial_credit_limits")
		.select("credit_limit")
		.eq("bucket", bucket)
		.maybeSingle();
	return Number(data?.credit_limit ?? 0);
}

/**
 * Cloud questions one director turn may ask on its credit. Every question
 * inside a turn shares the turn's credit, and the turn is named by the
 * browser, so without a cap one (threadId, turn) pair would buy unlimited
 * cloud answers. A real turn asks a handful (up to four tool rounds plus the
 * design and write passes); past the cap the tab's own model answers.
 */
export const DIRECTOR_ASKS_PER_TURN = 24;

/** How far back the per-turn count looks: longer than a credit cycle, so a reused turn stays counted. */
const DIRECTOR_TURN_WINDOW_MS = 32 * 24 * 60 * 60_000;

/** Cloud questions already asked in this director turn. Throws when it cannot be read. */
export async function directorTurnAsks(
	userId: string,
	turn: { threadId: string; turn: number },
	opts: { supabase?: SupabaseClient; now?: number } = {},
): Promise<number> {
	const supabase = opts.supabase ?? getServiceSupabase();
	const since = new Date((opts.now ?? Date.now()) - DIRECTOR_TURN_WINDOW_MS).toISOString();
	const { count, error } = await supabase
		.from("mcp_jobs")
		.select("id", { count: "exact", head: true })
		.eq("user_id", userId)
		.eq("tool", "director_ask")
		.gte("created_at", since)
		.eq("args->__directorTrial->>threadId", turn.threadId)
		.eq("args->__directorTrial->>turn", String(turn.turn));
	if (error) throw new Error(`director turn count failed: ${error.message}`);
	return count ?? 0;
}

/** For the fleet gate: spend the credits a refused job needs, if the account still has them. */
export async function trialCoversJob(
	job: {
		id?: string;
		userId: string;
		tool: string;
		args: Record<string, unknown>;
	},
	opts: {
		/**
		 * Rekeys the charges once the account is known to be spending a credit:
		 * the fleet gate passes chargesKeyedOnContent (lib/fleet/trial-credit-ref.ts),
		 * which reads the file and is server only, so this module stays loadable
		 * where entitlements are.
		 */
		keyCharges?: (job: { id?: string; tool: string; args: Record<string, unknown> }, charges: TrialCharge[]) => Promise<TrialCharge[]>;
	} = {},
): Promise<boolean> {
	if (!job.id) return false;
	let charges = trialCreditsForJob(job.tool, job.args, job.id);
	if (!charges) return false;
	const supabase = getServiceSupabase();
	// The month's free credits (consumeTrialCredit checks them per spend), or bought ones.
	if (!(await freeCreditsUsable(job.userId, supabase)) && (await boughtCreditsLeft(job.userId, supabase)) <= 0) return false;
	if (opts.keyCharges) charges = await opts.keyCharges(job, charges);
	return (await consumeTrialCharges(job.userId, charges, { jobId: job.id, supabase })).granted;
}


/** What an agent is told after a tool that may spend a free credit. */
export interface TrialToolNotice {
	bucket: TrialBucket;
	trialRemaining: number;
	trialLimit: number;
	upgradeUrl: string | null;
	text: string;
}

/**
 * For MCP results: the credits left for a tool the account runs on free
 * credits, so the agent can tell the user. Null for paid plans, tools no
 * credit covers, or when it cannot be read.
 */
export async function trialNoticeForTool(
	userId: string,
	tool: string,
	args: Record<string, unknown>,
): Promise<TrialToolNotice | null> {
	const bucket = trialBucketForTool(tool, args);
	if (!bucket) return null;
	try {
		const credits = (await getTrialMeter(userId))[bucket];
		if (!credits) return null;
		const offer = upgradeOffersForFeature(TRIAL_BUCKET_FEATURE[bucket])[0] ?? null;
		const upgrade = offer ? ` ${offer.name} (${offer.priceLabel}) removes the limit: ${offer.url}` : "";
		const reset = trialResetLabel(credits.resetsAt);
		const resets = reset ? ` They reset on ${reset}.` : "";
		return {
			bucket,
			trialRemaining: credits.remaining,
			trialLimit: credits.limit,
			upgradeUrl: offer?.url ?? null,
			text:
				// Bought credits (a credit pack) are not called free and have no month.
				credits.free === false
					? credits.remaining > 0
						? `${credits.remaining} bought ${TRIAL_COPY[bucket].replace(/^free /, "")} left (every cloud task uses one; a retry of the same one uses none).${upgrade}`
						: `The bought ${TRIAL_COPY[bucket].replace(/^free /, "")} are used up.${upgrade}`
					: credits.remaining > 0
						? `Free plan: ${credits.remaining} of ${credits.limit} ${TRIAL_COPY[bucket]} left this month (every cloud task uses one; a retry of the same one is free).${resets}${upgrade}`
						: `Free plan: the ${TRIAL_COPY[bucket]} for this month are used up.${resets}${upgrade}`,
		};
	} catch {
		return null;
	}
}
