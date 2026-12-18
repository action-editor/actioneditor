import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	normalizeEventType,
	parseFirstPromoterPayload,
	parseIsoDate,
	parseMoneyToCents,
	recommendedPostbackUrls,
	referralKeyFor,
	subscriptionStatusFromEvent,
	verifyPostbackSecret,
} from "../integrations/firstpromoter/postbacks";
import { shouldApplyReferralUpdate } from "../lib/ghl/referral-access";

test("postback query maps HighLevel new-customer to active", () => {
	const event = parseFirstPromoterPayload({
		query: new URLSearchParams({
			event: "new_customer",
			email: "agency@example.com",
			state: "active",
			lead_id: "21381518",
			event_id: "22737431",
			sub_id: "blog",
		}),
	});
	assert.equal(event.source, "postback");
	assert.equal(event.eventType, "new_customer");
	assert.equal(event.subscriptionStatus, "active");
	assert.equal(event.email, "agency@example.com");
	assert.equal(event.referralKey, "email:agency@example.com");
	assert.equal(event.visitorSubId, "blog");
});

test("postback commission amounts from divided_by dollars become cents", () => {
	const event = parseFirstPromoterPayload({
		query: new URLSearchParams({
			event: "new_commission",
			email: "payer@example.com",
			amount: "40.00",
			conversion_amount: "97.00",
			event_id: "99",
		}),
	});
	assert.equal(event.eventType, "new_commission");
	assert.equal(event.subscriptionStatus, "active");
	assert.equal(event.rewardAmountCents, 4000);
	assert.equal(event.conversionAmountCents, 9700);
});

test("ignores unsubstituted FirstPromoter liquid placeholders", () => {
	const event = parseFirstPromoterPayload({
		query: new URLSearchParams({
			event: "new_referral",
			email: "{{lead.email}}",
			uid: "{{lead.uid}}",
			sub_id: "clk-id-12test",
		}),
	});
	assert.equal(event.email, null);
	assert.equal(event.uid, null);
	assert.equal(event.visitorSubId, "clk-id-12test");
	assert.equal(event.referralKey, "sub:clk-id-12test");
	assert.equal(event.subscriptionStatus, "trial");
});

test("JSON webhook lead_cancelled sets cancelled", () => {
	const event = parseFirstPromoterPayload({
		query: new URLSearchParams(),
		body: {
			event: {
				id: 22738000,
				type: "lead_cancelled",
				created_at: "2024-10-04T09:15:42.123Z",
			},
			data: {
				id: 21381518,
				state: "cancelled",
				email: "customer@example.com",
				cancelled_at: "2024-10-04T09:15:41.998Z",
				promotion: { campaign_name: "HighLevel Affiliate Program" },
			},
		},
	});
	assert.equal(event.source, "webhook");
	assert.equal(event.eventType, "lead_cancelled");
	assert.equal(event.subscriptionStatus, "cancelled");
	assert.equal(event.eventId, "22738000");
	assert.equal(event.campaignName, "HighLevel Affiliate Program");
});

test("JSON reward_created reads nested lead email and cent amounts", () => {
	const event = parseFirstPromoterPayload({
		query: new URLSearchParams(),
		body: {
			event: { id: 1, type: "reward_created" },
			data: {
				amount: 200,
				conversion_amount: 10000,
				lead: { id: 99, state: "active", email: "customer@example.com" },
			},
		},
	});
	assert.equal(event.eventType, "reward_created");
	assert.equal(event.email, "customer@example.com");
	assert.equal(event.leadId, "99");
	assert.equal(event.rewardAmountCents, 200);
	assert.equal(event.conversionAmountCents, 10000);
	assert.equal(event.subscriptionStatus, "active");
});

test("HighLevel lead subscribed is lead, not trial", () => {
	assert.equal(normalizeEventType("Lead Subscribed"), "lead_subscribed");
	assert.equal(subscriptionStatusFromEvent("lead_subscribed", "subscribed"), "lead");
	assert.equal(subscriptionStatusFromEvent("new_referral", "signup"), "trial");
});

test("referral key prefers email", () => {
	assert.equal(
		referralKeyFor({
			email: "A@B.com",
			leadId: "1",
			uid: "u",
			visitorSubId: "s",
		}),
		"email:a@b.com",
	);
});

test("newer snapshot wins", () => {
	assert.equal(shouldApplyReferralUpdate("2024-01-01T00:00:00Z", "2024-02-01T00:00:00Z"), true);
	assert.equal(shouldApplyReferralUpdate("2024-02-01T00:00:00Z", "2024-01-01T00:00:00Z"), false);
	assert.equal(shouldApplyReferralUpdate(null, "2024-01-01T00:00:00Z"), true);
});

test("parseIsoDate", () => {
	assert.equal(parseIsoDate("{{lead.created_at}}"), null);
	assert.equal(parseIsoDate("2024-10-04T09:15:42.123Z"), "2024-10-04T09:15:42.123Z");
});

test("parseMoneyToCents", () => {
	assert.equal(parseMoneyToCents("40.00", { unit: "dollars" }), 4000);
	assert.equal(parseMoneyToCents(200, { unit: "cents" }), 200);
	assert.equal(parseMoneyToCents("{{reward.amount}}"), null);
});

test("verifyPostbackSecret", () => {
	const prev = process.env.FIRSTPROMOTER_POSTBACK_SECRET;
	delete process.env.FIRSTPROMOTER_POSTBACK_SECRET;
	try {
		assert.equal(
			verifyPostbackSecret(new URLSearchParams("token=x"), null, null),
			"missing_config",
		);
		process.env.FIRSTPROMOTER_POSTBACK_SECRET = "super-secret";
		assert.equal(
			verifyPostbackSecret(new URLSearchParams("token=super-secret"), null, null),
			"ok",
		);
		assert.equal(
			verifyPostbackSecret(new URLSearchParams("token=nope"), null, null),
			"unauthorized",
		);
		assert.equal(
			verifyPostbackSecret(new URLSearchParams(), "Bearer super-secret", null),
			"ok",
		);
	} finally {
		if (prev == null) delete process.env.FIRSTPROMOTER_POSTBACK_SECRET;
		else process.env.FIRSTPROMOTER_POSTBACK_SECRET = prev;
	}
});

test("recommended postback URLs include token and the three FirstPromoter events", () => {
	const urls = recommendedPostbackUrls("https://www.contentrewardsai.com", "abc");
	assert.ok(urls.some((u) => u.event === "new_referral" && u.url.includes("token=abc")));
	assert.ok(urls.some((u) => u.event === "new_customer"));
	assert.ok(
		urls.some(
			(u) =>
				u.event === "new_commission" &&
				u.url.includes("reward.amount"),
		),
	);
});

test("dunning cron is registered daily", () => {
	const vercel = JSON.parse(readFileSync(join(process.cwd(), "lib/cron/schedule.json"), "utf8")) as {
		crons: Array<{ path: string; schedule: string }>;
	};
	const entry = vercel.crons.find((c) => c.path === "/api/cron/ghl-referral-dunning");
	assert.ok(entry);
	assert.equal(entry?.schedule, "0 14 * * *");
});
