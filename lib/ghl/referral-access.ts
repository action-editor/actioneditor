/**
 * Access + dunning math for HighLevel affiliate referrals.
 *
 * HighLevel trial is 14 days. During that window (and as soon as we see a
 * real lead email) they get Content Rewards AI. After the trial, access
 * continues only if they pay HighLevel or the $39/mo HighLevel Access
 * plan. A referral who paid HighLevel for at least one month then fails
 * billing keeps access for HighLevel's one-month grace plus one more month
 * of failed billing, then loses it.
 *
 * FirstPromoter test postbacks (test-email@postback.com) are not customers.
 */

/**
 * Where a HighLevel referral stands, as the affiliate feed reports it (today FirstPromoter,
 * integrations/firstpromoter). The access rules below decide what each one grants.
 */
export type GhlReferralStatus = "lead" | "trial" | "active" | "cancelled" | "unknown";

export const GHL_TRIAL_DAYS = 14;
export const GHL_PAID_MONTH_DAYS = 30;
export const GHL_GRACE_DAYS = 30;
export const GHL_FAILED_BILLING_DAYS = 30;
export const GHL_PAID_FAIL_ACCESS_DAYS = GHL_GRACE_DAYS + GHL_FAILED_BILLING_DAYS;

export const UNPAID_REMINDER_OFFSETS_DAYS = [1, 3, 7, 14, 30] as const;

export const FIRSTPROMOTER_TEST_EMAIL = "test-email@postback.com";

export type GhlReferralPhase =
	| "lead"
	| "trial"
	| "active"
	| "unpaid_after_trial"
	| "grace"
	| "failed_billing"
	| "expired";

export type GhlReminderKind =
	| `unpaid_${(typeof UNPAID_REMINDER_OFFSETS_DAYS)[number]}d`
	| `grace_${(typeof UNPAID_REMINDER_OFFSETS_DAYS)[number]}d`
	| `failed_billing_${(typeof UNPAID_REMINDER_OFFSETS_DAYS)[number]}d`;

export type GhlReferralSnapshot = {
	subscriptionStatus: GhlReferralStatus;
	/** First lead / trial / active event — starts the 14-day window when unpaid. */
	accessStartedAt: string | null;
	/** First HighLevel trial event (`new_referral` / trial state). */
	trialStartedAt: string | null;
	/** First HighLevel paid-customer timestamp (`customer_since` / new_customer). */
	firstPaidAt: string | null;
	cancelledAt: string | null;
};

export type GhlReferralAccess = {
	hasAccess: boolean;
	phase: GhlReferralPhase;
	accessUntil: string | null;
	unpaidSince: string | null;
	paidHighLevelAtLeastOneMonth: boolean;
	dueReminders: GhlReminderKind[];
};

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function shouldApplyReferralUpdate(
	existingOccurredAt: string | null | undefined,
	incomingOccurredAt: string | null,
): boolean {
	if (!existingOccurredAt || !incomingOccurredAt) return true;
	return incomingOccurredAt >= existingOccurredAt;
}

export function addDays(iso: string, days: number): string {
	return new Date(Date.parse(iso) + days * MS_PER_DAY).toISOString();
}

export function daysBetween(fromIso: string, toIso: string): number {
	return (Date.parse(toIso) - Date.parse(fromIso)) / MS_PER_DAY;
}

export function isPlaceholderReferralEmail(email: string | null | undefined): boolean {
	if (!email) return true;
	const value = email.trim().toLowerCase();
	if (!value || !value.includes("@")) return true;
	if (value === FIRSTPROMOTER_TEST_EMAIL) return true;
	if (value.endsWith("@postback.com")) return true;
	return false;
}

export function normalizeReferralEmail(email: string | null | undefined): string | null {
	if (!email) return null;
	const value = email.trim().toLowerCase();
	if (!value || !value.includes("@") || isPlaceholderReferralEmail(value)) return null;
	return value;
}

export function paidHighLevelAtLeastOneMonth(snapshot: {
	firstPaidAt: string | null;
	cancelledAt: string | null;
	now: string;
}): boolean {
	if (!snapshot.firstPaidAt) return false;
	const end = snapshot.cancelledAt ?? snapshot.now;
	return daysBetween(snapshot.firstPaidAt, end) >= GHL_PAID_MONTH_DAYS;
}

function dueOffsets(
	prefix: "unpaid" | "grace" | "failed_billing",
	sinceIso: string,
	nowIso: string,
	alreadySent: ReadonlySet<string>,
): GhlReminderKind[] {
	const elapsed = daysBetween(sinceIso, nowIso);
	const due: GhlReminderKind[] = [];
	for (const offset of UNPAID_REMINDER_OFFSETS_DAYS) {
		const key = `${prefix}_${offset}d` as GhlReminderKind;
		if (elapsed + 1e-9 >= offset && !alreadySent.has(key)) due.push(key);
	}
	return due;
}

/**
 * Compute editor access and which dunning emails are due.
 *
 * `alreadySent` is the set of reminder keys already recorded (welcome is
 * separate). Reminders never fire while HighLevel is `active`.
 */
export function computeGhlReferralAccess(
	snapshot: GhlReferralSnapshot,
	now: Date | string = new Date(),
	alreadySent: Iterable<string> = [],
): GhlReferralAccess {
	const nowIso = typeof now === "string" ? now : now.toISOString();
	const sent = new Set(alreadySent);
	const windowStart = snapshot.trialStartedAt ?? snapshot.accessStartedAt;
	const trialEndsAt = windowStart ? addDays(windowStart, GHL_TRIAL_DAYS) : null;
	const paidMonth = paidHighLevelAtLeastOneMonth({
		firstPaidAt: snapshot.firstPaidAt,
		cancelledAt: snapshot.cancelledAt,
		now: nowIso,
	});

	if (snapshot.subscriptionStatus === "active") {
		return {
			hasAccess: true,
			phase: "active",
			accessUntil: null,
			unpaidSince: null,
			paidHighLevelAtLeastOneMonth: paidMonth,
			dueReminders: [],
		};
	}

	if (
		snapshot.subscriptionStatus === "cancelled" &&
		paidMonth &&
		snapshot.cancelledAt
	) {
		const graceEndsAt = addDays(snapshot.cancelledAt, GHL_GRACE_DAYS);
		const accessUntil = addDays(snapshot.cancelledAt, GHL_PAID_FAIL_ACCESS_DAYS);
		if (nowIso < graceEndsAt) {
			return {
				hasAccess: true,
				phase: "grace",
				accessUntil,
				unpaidSince: snapshot.cancelledAt,
				paidHighLevelAtLeastOneMonth: true,
				dueReminders: dueOffsets("grace", snapshot.cancelledAt, nowIso, sent),
			};
		}
		if (nowIso < accessUntil) {
			return {
				hasAccess: true,
				phase: "failed_billing",
				accessUntil,
				unpaidSince: snapshot.cancelledAt,
				paidHighLevelAtLeastOneMonth: true,
				dueReminders: [
					...dueOffsets("grace", snapshot.cancelledAt, nowIso, sent),
					...dueOffsets("failed_billing", graceEndsAt, nowIso, sent),
				],
			};
		}
		return {
			hasAccess: false,
			phase: "expired",
			accessUntil,
			unpaidSince: snapshot.cancelledAt,
			paidHighLevelAtLeastOneMonth: true,
			dueReminders: [
				...dueOffsets("grace", snapshot.cancelledAt, nowIso, sent),
				...dueOffsets("failed_billing", graceEndsAt, nowIso, sent),
			],
		};
	}

	if (
		snapshot.subscriptionStatus === "lead" ||
		snapshot.subscriptionStatus === "trial" ||
		snapshot.subscriptionStatus === "unknown"
	) {
		if (trialEndsAt && nowIso < trialEndsAt) {
			return {
				hasAccess: true,
				phase: snapshot.subscriptionStatus === "lead" ? "lead" : "trial",
				accessUntil: trialEndsAt,
				unpaidSince: null,
				paidHighLevelAtLeastOneMonth: paidMonth,
				dueReminders: [],
			};
		}
		const unpaidSince = trialEndsAt ?? nowIso;
		return {
			hasAccess: false,
			phase: "unpaid_after_trial",
			accessUntil: unpaidSince,
			unpaidSince,
			paidHighLevelAtLeastOneMonth: paidMonth,
			dueReminders: dueOffsets("unpaid", unpaidSince, nowIso, sent),
		};
	}

	// Cancelled without a completed paid HighLevel month (trial churn).
	const unpaidSince = snapshot.cancelledAt ?? trialEndsAt ?? nowIso;
	return {
		hasAccess: false,
		phase: nowIso < unpaidSince ? "trial" : "unpaid_after_trial",
		accessUntil: unpaidSince,
		unpaidSince,
		paidHighLevelAtLeastOneMonth: false,
		dueReminders:
			nowIso < unpaidSince ? [] : dueOffsets("unpaid", unpaidSince, nowIso, sent),
	};
}

export function applyEventToSnapshot(
	current: GhlReferralSnapshot,
	event: {
		subscriptionStatus: GhlReferralStatus;
		occurredAt: string;
		customerSince: string | null;
		cancelledAt: string | null;
	},
): GhlReferralSnapshot {
	const next: GhlReferralSnapshot = {
		subscriptionStatus: event.subscriptionStatus,
		accessStartedAt: current.accessStartedAt,
		trialStartedAt: current.trialStartedAt,
		firstPaidAt: current.firstPaidAt ?? event.customerSince,
		cancelledAt: event.cancelledAt ?? current.cancelledAt,
	};

	if (
		!next.accessStartedAt &&
		(event.subscriptionStatus === "lead" ||
			event.subscriptionStatus === "trial" ||
			event.subscriptionStatus === "active")
	) {
		next.accessStartedAt = event.occurredAt;
	}

	if (
		!next.trialStartedAt &&
		(event.subscriptionStatus === "trial" || event.subscriptionStatus === "active")
	) {
		next.trialStartedAt = event.occurredAt;
	}

	if (event.subscriptionStatus === "active" && !next.firstPaidAt) {
		next.firstPaidAt = event.customerSince ?? event.occurredAt;
	}

	if (event.subscriptionStatus === "active") {
		next.cancelledAt = event.cancelledAt;
	}

	return next;
}

export function reminderAutomationKey(
	kind: GhlReminderKind,
): "unpaid" | "grace" | "failed_billing" {
	if (kind.startsWith("grace_")) return "grace";
	if (kind.startsWith("failed_billing_")) return "failed_billing";
	return "unpaid";
}
