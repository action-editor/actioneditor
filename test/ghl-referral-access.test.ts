import assert from "node:assert/strict";
import { test } from "node:test";
import {
	applyEventToSnapshot,
	computeGhlReferralAccess,
	FIRSTPROMOTER_TEST_EMAIL,
	isPlaceholderReferralEmail,
	normalizeReferralEmail,
	paidHighLevelAtLeastOneMonth,
} from "../lib/ghl/referral-access";

const day = (n: number) => `2026-01-${String(n).padStart(2, "0")}T12:00:00.000Z`;

test("FirstPromoter test emails are placeholders", () => {
	assert.equal(isPlaceholderReferralEmail(FIRSTPROMOTER_TEST_EMAIL), true);
	assert.equal(isPlaceholderReferralEmail("other@postback.com"), true);
	assert.equal(isPlaceholderReferralEmail("agency@example.com"), false);
	assert.equal(normalizeReferralEmail("Agency@Example.com"), "agency@example.com");
	assert.equal(normalizeReferralEmail(FIRSTPROMOTER_TEST_EMAIL), null);
});

test("lead and trial get 14 days of access from the window start", () => {
	const access = computeGhlReferralAccess(
		{
			subscriptionStatus: "trial",
			accessStartedAt: day(1),
			trialStartedAt: day(1),
			firstPaidAt: null,
			cancelledAt: null,
		},
		day(10),
	);
	assert.equal(access.hasAccess, true);
	assert.equal(access.phase, "trial");
	assert.equal(access.accessUntil, "2026-01-15T12:00:00.000Z");
	assert.deepEqual(access.dueReminders, []);
});

test("new lead gets the same 14-day window before a HighLevel trial event", () => {
	const access = computeGhlReferralAccess(
		{
			subscriptionStatus: "lead",
			accessStartedAt: day(1),
			trialStartedAt: null,
			firstPaidAt: null,
			cancelledAt: null,
		},
		day(2),
	);
	assert.equal(access.hasAccess, true);
	assert.equal(access.phase, "lead");
});

test("unpaid after trial: no access, reminders at 1/3/7/14/30 days", () => {
	const access = computeGhlReferralAccess(
		{
			subscriptionStatus: "trial",
			accessStartedAt: day(1),
			trialStartedAt: day(1),
			firstPaidAt: null,
			cancelledAt: null,
		},
		"2026-02-15T12:00:00.000Z",
	);
	assert.equal(access.hasAccess, false);
	assert.equal(access.phase, "unpaid_after_trial");
	assert.deepEqual(access.dueReminders, [
		"unpaid_1d",
		"unpaid_3d",
		"unpaid_7d",
		"unpaid_14d",
		"unpaid_30d",
	]);
});

test("unpaid reminders skip keys already sent", () => {
	const access = computeGhlReferralAccess(
		{
			subscriptionStatus: "cancelled",
			accessStartedAt: day(1),
			trialStartedAt: day(1),
			firstPaidAt: null,
			cancelledAt: "2026-01-16T12:00:00.000Z",
		},
		"2026-01-24T12:00:00.000Z",
		["unpaid_1d", "unpaid_3d"],
	);
	assert.equal(access.hasAccess, false);
	assert.deepEqual(access.dueReminders, ["unpaid_7d"]);
});

test("active HighLevel keeps access with no dunning", () => {
	const access = computeGhlReferralAccess(
		{
			subscriptionStatus: "active",
			accessStartedAt: day(1),
			trialStartedAt: day(1),
			firstPaidAt: day(15),
			cancelledAt: null,
		},
		"2026-03-01T12:00:00.000Z",
	);
	assert.equal(access.hasAccess, true);
	assert.equal(access.phase, "active");
	assert.equal(access.accessUntil, null);
	assert.deepEqual(access.dueReminders, []);
});

test("paid HighLevel for a month then cancel: grace then failed-billing then expired", () => {
	const firstPaidAt = "2025-12-01T12:00:00.000Z";
	const cancelledAt = "2026-01-15T12:00:00.000Z";
	assert.equal(
		paidHighLevelAtLeastOneMonth({
			firstPaidAt,
			cancelledAt,
			now: "2026-01-16T12:00:00.000Z",
		}),
		true,
	);

	const grace = computeGhlReferralAccess(
		{
			subscriptionStatus: "cancelled",
			accessStartedAt: firstPaidAt,
			trialStartedAt: firstPaidAt,
			firstPaidAt,
			cancelledAt,
		},
		"2026-01-20T12:00:00.000Z",
	);
	assert.equal(grace.hasAccess, true);
	assert.equal(grace.phase, "grace");
	assert.deepEqual(grace.dueReminders, ["grace_1d", "grace_3d"]);

	const failed = computeGhlReferralAccess(
		{
			subscriptionStatus: "cancelled",
			accessStartedAt: firstPaidAt,
			trialStartedAt: firstPaidAt,
			firstPaidAt,
			cancelledAt,
		},
		"2026-02-20T12:00:00.000Z",
	);
	assert.equal(failed.hasAccess, true);
	assert.equal(failed.phase, "failed_billing");
	assert.ok(failed.dueReminders.includes("failed_billing_1d"));
	assert.ok(failed.dueReminders.includes("grace_30d"));

	const expired = computeGhlReferralAccess(
		{
			subscriptionStatus: "cancelled",
			accessStartedAt: firstPaidAt,
			trialStartedAt: firstPaidAt,
			firstPaidAt,
			cancelledAt,
		},
		"2026-03-20T12:00:00.000Z",
	);
	assert.equal(expired.hasAccess, false);
	assert.equal(expired.phase, "expired");
});

test("cancel during trial without a paid month has no grace", () => {
	const access = computeGhlReferralAccess(
		{
			subscriptionStatus: "cancelled",
			accessStartedAt: day(1),
			trialStartedAt: day(1),
			firstPaidAt: null,
			cancelledAt: day(8),
		},
		day(10),
	);
	assert.equal(access.hasAccess, false);
	assert.equal(access.phase, "unpaid_after_trial");
	assert.ok(access.dueReminders.includes("unpaid_1d"));
});

test("applyEventToSnapshot starts the trial clock on new_referral and paid on active", () => {
	const lead = applyEventToSnapshot(
		{
			subscriptionStatus: "unknown",
			accessStartedAt: null,
			trialStartedAt: null,
			firstPaidAt: null,
			cancelledAt: null,
		},
		{
			subscriptionStatus: "lead",
			occurredAt: day(1),
			customerSince: null,
			cancelledAt: null,
		},
	);
	assert.equal(lead.accessStartedAt, day(1));
	assert.equal(lead.trialStartedAt, null);

	const trial = applyEventToSnapshot(lead, {
		subscriptionStatus: "trial",
		occurredAt: day(3),
		customerSince: null,
		cancelledAt: null,
	});
	assert.equal(trial.accessStartedAt, day(1));
	assert.equal(trial.trialStartedAt, day(3));

	const paid = applyEventToSnapshot(trial, {
		subscriptionStatus: "active",
		occurredAt: day(16),
		customerSince: day(16),
		cancelledAt: null,
	});
	assert.equal(paid.firstPaidAt, day(16));
	assert.equal(paid.cancelledAt, null);
});
