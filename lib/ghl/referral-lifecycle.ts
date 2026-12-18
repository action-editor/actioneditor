import type { SupabaseClient } from "@supabase/supabase-js";
import { emailLikePattern } from "@/lib/auth/app-user";
import {
	applyEventToSnapshot,
	computeGhlReferralAccess,
	isPlaceholderReferralEmail,
	normalizeReferralEmail,
	shouldApplyReferralUpdate,
	type GhlReferralSnapshot,
	type GhlReferralStatus,
	type GhlReminderKind,
} from "@/lib/ghl/referral-access";
import { ghlSaasLevelFromReferral } from "@/lib/ghl/referral-level";
import { announceMarketingEvent } from "@/lib/marketing";
import { getServiceSupabase } from "@/lib/supabase/service";

type ReferralRow = {
	referral_key: string;
	email: string | null;
	subscription_status: GhlReferralStatus;
	campaign_name: string | null;
	plan_name: string | null;
	customer_since: string | null;
	cancelled_at: string | null;
	last_event_at: string | null;
	user_id: string | null;
	access_started_at: string | null;
	trial_started_at: string | null;
	first_paid_at: string | null;
	unpaid_since: string | null;
	access_until: string | null;
	welcome_sent_at: string | null;
	emails_sent: Record<string, string> | null;
	is_placeholder: boolean | null;
};

function asEmailsSent(value: unknown): Record<string, string> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const out: Record<string, string> = {};
	for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
		if (typeof raw === "string" && raw) out[key] = raw;
	}
	return out;
}

function snapshotFromRow(row: ReferralRow): GhlReferralSnapshot {
	return applyEventToSnapshot(
		{
			subscriptionStatus: row.subscription_status,
			accessStartedAt: row.access_started_at,
			trialStartedAt: row.trial_started_at,
			firstPaidAt: row.first_paid_at ?? row.customer_since,
			cancelledAt: row.cancelled_at,
		},
		{
			subscriptionStatus: row.subscription_status,
			occurredAt: row.last_event_at ?? new Date().toISOString(),
			customerSince: row.customer_since,
			cancelledAt: row.cancelled_at,
		},
	);
}

async function ensureUserByEmail(
	supabase: SupabaseClient,
	email: string,
): Promise<string | null> {
	const { data: existing } = await supabase
		.from("users")
		.select("id")
		.ilike("email", emailLikePattern(email))
		.maybeSingle();
	if (existing?.id) return existing.id as string;

	const { data: created, error } = await supabase
		.from("users")
		.insert({ email, updated_at: new Date().toISOString() })
		.select("id")
		.maybeSingle();
	if (created?.id) return created.id as string;
	if (error?.code === "23505") {
		const { data: again } = await supabase
			.from("users")
			.select("id")
			.ilike("email", emailLikePattern(email))
			.maybeSingle();
		return (again?.id as string | undefined) ?? null;
	}
	if (error) {
		console.warn("[ghl-referral] ensure user failed", error);
	}
	return null;
}

async function userHasPaidUpgrade(
	supabase: SupabaseClient,
	userId: string | null,
): Promise<boolean> {
	if (!userId) return false;
	const { data } = await supabase
		.from("users")
		.select("has_upgraded")
		.eq("id", userId)
		.maybeSingle();
	return !!(data as { has_upgraded?: boolean } | null)?.has_upgraded;
}

async function processReferralRow(
	supabase: SupabaseClient,
	row: ReferralRow,
	now: Date,
): Promise<{ welcome: boolean; reminders: number }> {
	const nowIso = now.toISOString();
	if (isPlaceholderReferralEmail(row.email)) {
		if (!row.is_placeholder) {
			await supabase
				.from("ghl_referrals")
				.update({ is_placeholder: true, updated_at: nowIso })
				.eq("referral_key", row.referral_key);
		}
		return { welcome: false, reminders: 0 };
	}

	const email = normalizeReferralEmail(row.email);
	if (!email) return { welcome: false, reminders: 0 };

	const snapshot = snapshotFromRow(row);
	const emailsSent = asEmailsSent(row.emails_sent);
	const access = computeGhlReferralAccess(snapshot, nowIso, Object.keys(emailsSent));
	const userId = row.user_id ?? (await ensureUserByEmail(supabase, email));
	const paidElsewhere = await userHasPaidUpgrade(supabase, userId);

	await supabase
		.from("ghl_referrals")
		.update({
			email,
			user_id: userId,
			access_started_at: snapshot.accessStartedAt,
			trial_started_at: snapshot.trialStartedAt,
			first_paid_at: snapshot.firstPaidAt,
			unpaid_since: access.unpaidSince,
			access_until: access.accessUntil,
			is_placeholder: false,
			updated_at: nowIso,
		})
		.eq("referral_key", row.referral_key);

	// A referral in its window gets the Social Media plan; resync so the grant
	// starts and ends with the window. Lazy import: plan-entitlements imports us.
	if (userId) {
		try {
			const { syncUserEntitlementsById } = await import("@/lib/plan/entitlements");
			await syncUserEntitlementsById(supabase, userId);
		} catch (err) {
			console.warn("[ghl-referral] entitlement sync failed", userId, err);
		}
	}

	let welcome = false;
	let reminders = 0;
	// The marketing providers that are on hear of each phase; the welcome and
	// each reminder count as sent once one of them started its sequence.
	const contact = { userId, email };
	const tell = (enroll?: "welcome" | GhlReminderKind) =>
		announceMarketingEvent(supabase, contact, {
			type: "referral",
			phase: access.phase,
			level: ghlSaasLevelFromReferral({ planName: row.plan_name, campaignName: row.campaign_name }),
			campaignName: row.campaign_name,
			enroll,
		});

	if (!row.welcome_sent_at) {
		if ((await tell("welcome")).enrolled) {
			welcome = true;
			emailsSent.welcome = nowIso;
			await supabase
				.from("ghl_referrals")
				.update({ welcome_sent_at: nowIso, emails_sent: emailsSent, updated_at: nowIso })
				.eq("referral_key", row.referral_key);
		}
	} else {
		await tell();
	}

	if (paidElsewhere) return { welcome, reminders };

	for (const kind of access.dueReminders) {
		if (!(await tell(kind)).enrolled) continue;
		emailsSent[kind] = nowIso;
		reminders += 1;
	}

	if (reminders > 0) {
		await supabase
			.from("ghl_referrals")
			.update({ emails_sent: emailsSent, updated_at: nowIso })
			.eq("referral_key", row.referral_key);
	}

	return { welcome, reminders };
}

const REFERRAL_SELECT =
	"referral_key, email, subscription_status, campaign_name, plan_name, customer_since, cancelled_at, last_event_at, user_id, access_started_at, trial_started_at, first_paid_at, unpaid_since, access_until, welcome_sent_at, emails_sent, is_placeholder";

/**
 * After a FirstPromoter snapshot write: create the user, tell the marketing providers,
 * send welcome, and record access dates. Swallows errors so postbacks stay 200.
 */
/** One update to a referral from the affiliate feed (integrations/firstpromoter). */
export type GhlReferralUpdate = {
	referralKey: string;
	email: string | null;
	uid: string | null;
	leadId: string | null;
	state: string | null;
	subscriptionStatus: GhlReferralStatus;
	campaignName: string | null;
	planName: string | null;
	visitorSubId: string | null;
	customerSince: string | null;
	cancelledAt: string | null;
	eventType: string;
	occurredAt: string;
	rewardAmountCents: number | null;
	payload: unknown;
};

/**
 * Records the latest state of a referral in ghl_referrals. An update older than the one already
 * kept is ignored (feeds can arrive out of order); missing fields keep their saved values. Run
 * applyGhlReferralLifecycle(referralKey) after it to recompute access.
 */
export async function recordGhlReferralUpdate(update: GhlReferralUpdate): Promise<void> {
	const supabase = getServiceSupabase();
	const { data: current } = await supabase
		.from("ghl_referrals")
		.select(
			"last_event_at, email, uid, lead_id, campaign_name, plan_name, visitor_sub_id, customer_since, cancelled_at",
		)
		.eq("referral_key", update.referralKey)
		.maybeSingle();

	if (current && !shouldApplyReferralUpdate(current.last_event_at, update.occurredAt)) return;

	const { error } = await supabase.from("ghl_referrals").upsert(
		{
			referral_key: update.referralKey,
			email: update.email ?? current?.email ?? null,
			uid: update.uid ?? current?.uid ?? null,
			lead_id: update.leadId ?? current?.lead_id ?? null,
			state: update.state ?? null,
			subscription_status: update.subscriptionStatus,
			campaign_name: update.campaignName ?? current?.campaign_name ?? null,
			plan_name: update.planName ?? current?.plan_name ?? null,
			visitor_sub_id: update.visitorSubId ?? current?.visitor_sub_id ?? null,
			customer_since: update.customerSince ?? current?.customer_since ?? null,
			cancelled_at: update.cancelledAt ?? current?.cancelled_at ?? null,
			last_event_type: update.eventType,
			last_event_at: update.occurredAt,
			last_reward_amount_cents: update.rewardAmountCents,
			payload: update.payload,
			updated_at: new Date().toISOString(),
		},
		{ onConflict: "referral_key" },
	);
	if (error) throw error;
}

export async function applyGhlReferralLifecycle(referralKey: string | null): Promise<void> {
	if (!referralKey) return;
	try {
		const supabase = getServiceSupabase();
		const { data, error } = await supabase
			.from("ghl_referrals")
			.select(REFERRAL_SELECT)
			.eq("referral_key", referralKey)
			.maybeSingle();
		if (error) throw error;
		if (!data) return;
		await processReferralRow(supabase, data as ReferralRow, new Date());
	} catch (err) {
		console.warn("[ghl-referral] lifecycle failed", referralKey, err);
	}
}

export async function emailHasGhlReferralAccess(
	supabase: SupabaseClient,
	email: string | null | undefined,
	now: Date | string = new Date(),
): Promise<boolean> {
	const normalized = normalizeReferralEmail(email);
	if (!normalized) return false;
	const { data, error } = await supabase
		.from("ghl_referrals")
		.select(
			"subscription_status, access_started_at, trial_started_at, first_paid_at, customer_since, cancelled_at, is_placeholder",
		)
		.eq("email", normalized)
		.eq("is_placeholder", false)
		.maybeSingle();
	if (error) {
		console.warn("[ghl-referral] access lookup failed", error);
		return false;
	}
	if (!data) return false;
	const access = computeGhlReferralAccess(
		{
			subscriptionStatus: data.subscription_status as GhlReferralStatus,
			accessStartedAt: data.access_started_at,
			trialStartedAt: data.trial_started_at,
			firstPaidAt: data.first_paid_at ?? data.customer_since,
			cancelledAt: data.cancelled_at,
		},
		now,
	);
	return access.hasAccess;
}

export async function emailHasExpiredGhlReferral(
	supabase: SupabaseClient,
	email: string | null | undefined,
	now: Date | string = new Date(),
): Promise<boolean> {
	const normalized = normalizeReferralEmail(email);
	if (!normalized) return false;
	const { data, error } = await supabase
		.from("ghl_referrals")
		.select(
			"subscription_status, access_started_at, trial_started_at, first_paid_at, customer_since, cancelled_at, is_placeholder",
		)
		.eq("email", normalized)
		.eq("is_placeholder", false)
		.maybeSingle();
	if (error || !data) return false;
	const access = computeGhlReferralAccess(
		{
			subscriptionStatus: data.subscription_status as GhlReferralStatus,
			accessStartedAt: data.access_started_at,
			trialStartedAt: data.trial_started_at,
			firstPaidAt: data.first_paid_at ?? data.customer_since,
			cancelledAt: data.cancelled_at,
		},
		now,
	);
	return (
		!access.hasAccess &&
		(access.phase === "unpaid_after_trial" || access.phase === "expired")
	);
}

export async function userHasGhlReferralAccess(
	supabase: SupabaseClient,
	userId: string,
	now: Date | string = new Date(),
): Promise<boolean> {
	if (!userId) return false;
	const { data, error } = await supabase
		.from("users")
		.select("email")
		.eq("id", userId)
		.maybeSingle();
	if (error) {
		console.warn("[ghl-referral] user email lookup failed", error);
		return false;
	}
	return emailHasGhlReferralAccess(
		supabase,
		(data as { email?: string | null } | null)?.email,
		now,
	);
}

/**
 * Daily: retry welcome + send due unpaid / grace / failed-billing emails. From
 * the upkeep pass (lib/fleet/scheduled-upkeep.ts) and /api/cron/ghl-referral-dunning.
 * The referrals looked at longest ago go first (each look moves `updated_at`),
 * and none is started after `deadline`: `left` counts those, for the next run.
 */
export async function processGhlReferralDunning(
	now: Date = new Date(),
	opts: { deadline?: number } = {},
): Promise<{
	scanned: number;
	welcomes: number;
	reminders: number;
	left: number;
}> {
	const supabase = getServiceSupabase();
	const { data, error } = await supabase
		.from("ghl_referrals")
		.select(REFERRAL_SELECT)
		.eq("is_placeholder", false)
		.not("email", "is", null)
		.order("updated_at", { ascending: true, nullsFirst: true });
	if (error) throw error;

	let welcomes = 0;
	let reminders = 0;
	let scanned = 0;
	const rows = (data ?? []) as ReferralRow[];
	for (const row of rows) {
		if (opts.deadline != null && Date.now() >= opts.deadline) break;
		const result = await processReferralRow(supabase, row, now);
		scanned += 1;
		if (result.welcome) welcomes += 1;
		reminders += result.reminders;
	}
	return { scanned, welcomes, reminders, left: rows.length - scanned };
}

export type { GhlReminderKind };
