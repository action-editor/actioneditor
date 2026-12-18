import assert from "node:assert/strict";
import { test } from "node:test";
import { entitlementsFromRow, UpgradeRequiredError } from "../lib/plan/entitlements-read";

const GB = 1024 * 1024 * 1024;
const NOW = Date.parse("2026-10-25T00:00:00Z");

const row = (over: Record<string, unknown> = {}) => ({
	features: [] as string[],
	permanent_features: [] as string[],
	max_storage_bytes: 500 * 1024 * 1024,
	max_hosted_social_accounts: 0,
	storage_pool_owner_id: null,
	grace_tier: null,
	grace_until: null,
	uploads_blocked: false,
	trial_eligible: true,
	...over,
});

test("an unsynced paid user reads as a legacy Action Editor holder, an unsynced free user as Free", () => {
	// The legacy paid bit predates the $20 plan: its limits are the ones sold then.
	const paid = entitlementsFromRow("u", null, true, NOW);
	assert.deepEqual(paid.features, ["cloud_compute", "comfy"]);
	assert.equal(paid.maxHostedSocialAccounts, null);
	assert.equal(paid.maxStorageBytes, 100 * GB);
	assert.equal(paid.trialEligible, false);
	const free = entitlementsFromRow("u", null, false, NOW);
	assert.deepEqual(free.features, []);
	assert.equal(free.trialEligible, true);
});

test("stored features, caps and unlimited social are kept", () => {
	const e = entitlementsFromRow(
		"u",
		row({
			features: ["cloud_compute", "comfy", "bogus"],
			max_storage_bytes: String(250 * GB),
			max_hosted_social_accounts: null,
		}),
		true,
		NOW,
	);
	assert.deepEqual(e.features, ["cloud_compute", "comfy"]);
	assert.equal(e.maxStorageBytes, 250 * GB);
	assert.equal(e.maxHostedSocialAccounts, null);
});

test("a stored feature no longer sold (Monetize With Ads' content_rewards) grants nothing", () => {
	const e = entitlementsFromRow("u", row({ permanent_features: ["content_rewards"] }), false, NOW);
	assert.deepEqual(e.features, []);
});

test("a live grace window grants Action Editor; an expired one does not", () => {
	const live = entitlementsFromRow(
		"u",
		row({ grace_tier: "starter", grace_until: "2026-11-20T00:00:00Z", uploads_blocked: true }),
		false,
		NOW,
	);
	assert.deepEqual(live.features, ["cloud_compute", "comfy"]);
	assert.equal(live.maxHostedSocialAccounts, 3);
	assert.equal(live.maxStorageBytes, 20 * GB);
	assert.equal(live.graceUntil, "2026-11-20T00:00:00Z");
	assert.equal(live.uploadsBlocked, true);
	const over = entitlementsFromRow(
		"u",
		row({ grace_tier: "starter", grace_until: "2026-10-01T00:00:00Z" }),
		false,
		NOW,
	);
	assert.deepEqual(over.features, []);
	assert.equal(over.graceUntil, null);
});

test("UpgradeRequiredError is a 402 naming products that unlock the feature", async () => {
	const err = new UpgradeRequiredError("comfy");
	const res = err.toResponse();
	assert.equal(res.status, 402);
	const body = (await res.json()) as { upgrade: { feature: string; productIds: string[] } };
	assert.equal(body.upgrade.feature, "comfy");
	assert.deepEqual(body.upgrade.productIds, ["prod_GQm6ACiglnNoq", "prod_lrJQLyejTjhLl"]);
});

test("a request's pipeline comes from its body or query, a project id is not read, and the body stays readable", async () => {
	const { workScopeOf } = await import("../lib/plan/entitlements-read");
	const req = new Request("https://x.test/api/a?projectId=proj-1", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ pipelineId: "pipe-1", other: true }),
	});
	assert.deepEqual(await workScopeOf(req), { pipelineId: "pipe-1" });
	assert.deepEqual(await req.json(), { pipelineId: "pipe-1", other: true });
	const bare = new Request("https://x.test/api/a", { method: "POST", body: "not json" });
	assert.deepEqual(await workScopeOf(bare), { pipelineId: null });
});
