import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { schemaTable } from "./helpers/schema-sql";
import { lifetimeOrderStatus } from "../lib/payments";
import {
	bestLifetimeLicense,
	DEFAULT_LIFETIME_PLAN,
	LIFETIME_PLANS,
	type LifetimeLicenseRow,
	lifetimePlanFor,
	planLifetimeActivation,
} from "../lib/plan/lifetime";

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("three lifetime plans, by our names, each including everything in the one below", () => {
	assert.deepEqual(
		LIFETIME_PLANS.map((p) => [p.id, p.name]),
		[
			["lifetime_action_editor", "Action Editor Lifetime"],
			["lifetime_team_5", "Team Lifetime, 5 seats"],
			["lifetime_team_10", "Team Lifetime, 10 seats"],
		],
	);
	for (let i = 1; i < LIFETIME_PLANS.length; i++) {
		const below = LIFETIME_PLANS[i - 1];
		const above = LIFETIME_PLANS[i];
		assert.ok(above.rank > below.rank);
		for (const f of below.grants.features) assert.ok(above.grants.features.includes(f), `${above.name}: ${f}`);
		assert.ok(above.grants.maxStorageBytes >= below.grants.maxStorageBytes);
		assert.ok(above.grants.maxSeats >= below.grants.maxSeats);
	}
	// None includes AI generation; each keeps its media in our shared HighLevel location.
	for (const p of LIFETIME_PLANS) {
		assert.ok(!p.grants.features.includes("comfy"), p.name);
		assert.equal(p.preferredStorage, "ghl");
	}
	assert.equal(lifetimePlanFor("nope"), DEFAULT_LIFETIME_PLAN);
	assert.equal(lifetimePlanFor(null), DEFAULT_LIFETIME_PLAN);
});

test("the table allows exactly the plan ids the code has", () => {
	const sql = schemaTable("lifetime_licenses");
	const allowed = /CONSTRAINT "lifetime_licenses_plan_check" CHECK \(\(\("plan" IS NULL\) OR \("plan" = ANY \(ARRAY\[([^\]]*)\]\)\)\)\)/.exec(sql)?.[1];
	assert.deepEqual(
		allowed?.split(",").map((s) => s.trim().replace(/^'|'::"text"$/g, "")),
		LIFETIME_PLANS.map((p) => p.id),
	);
});

const row = (over: Partial<LifetimeLicenseRow>): LifetimeLicenseRow => ({
	source: "paypal",
	external_key: "k",
	plan: "lifetime_action_editor",
	status: "active",
	user_id: "u1",
	linked_at: null,
	replaces_key: null,
	parent_key: null,
	quantity: null,
	source_details: {},
	last_event: null,
	created_at: "",
	updated_at: "",
	activated_at: null,
	deactivated_at: null,
	...over,
});

test("an account's licence is its highest-ranked active one from any source; an add-on alone grants nothing", () => {
	assert.equal(bestLifetimeLicense([]), null);
	const editor = row({ external_key: "a" });
	const team10 = row({ external_key: "b", plan: "lifetime_team_10", source: "paypal" });
	const team5 = row({ external_key: "c", plan: "lifetime_team_5" });
	assert.equal(bestLifetimeLicense([editor, team10, team5]), team10);
	assert.equal(bestLifetimeLicense([editor, row({ plan: "lifetime_team_10", status: "deactivated" })]), editor);
	assert.equal(bestLifetimeLicense([row({ parent_key: "p" })]), null);
	// A plan we do not map ranks as the first plan.
	assert.equal(bestLifetimeLicense([row({ external_key: "x", plan: null }), team5]), team5);
});

test("a licence on an account stays there; a deactivated one goes nowhere", () => {
	const userId = "u1";
	assert.equal(planLifetimeActivation({ status: "active", boundUserId: null, userId }), "activate");
	assert.equal(planLifetimeActivation({ status: "inactive", boundUserId: null, userId }), "activate");
	assert.equal(planLifetimeActivation({ status: "active", boundUserId: "u1", userId }), "already_active");
	assert.equal(
		planLifetimeActivation({ status: "active", boundUserId: "u2", userId }),
		"already_linked_to_another_account",
	);
	assert.equal(planLifetimeActivation({ status: "deactivated", boundUserId: null, userId }), "license_deactivated");
});

test("an order for a lifetime plan, by any payment method, is active once paid, and deactivated when it is reversed or voided", () => {
	assert.equal(lifetimeOrderStatus({ status: "paid", reversedAt: null }), "active");
	assert.equal(lifetimeOrderStatus({ status: "COMPLETED", reversedAt: null }), "active");
	assert.equal(lifetimeOrderStatus({ status: "paid", reversedAt: "2026-11-29T00:00:00Z" }), "deactivated");
	assert.equal(lifetimeOrderStatus({ status: "voided", reversedAt: null }), "deactivated");
	assert.equal(lifetimeOrderStatus({ status: "pending", reversedAt: null }), "inactive");
	const payments = src("lib/payments/index.ts");
	// Every order report records a lifetime plan's order as a licence, source = the method, keyed by the order id.
	const report = payments.slice(payments.indexOf("export async function reportOrder"));
	assert.ok(report.includes("if (isLifetimePlanId(report.productId))"));
	assert.ok(report.includes("source: report.provider,\n\t\t\texternalKey: report.id,"));
	// The monthly-plan read leaves lifetime orders to the licence.
	assert.match(src("lib/plan/memberships.ts"), /An order for a lifetime plan has no tier here/);
});
