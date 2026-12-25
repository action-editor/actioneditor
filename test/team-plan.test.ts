import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decideGrace, GRACE_DAYS } from "../lib/plan/entitlement-grace";
import { FREE_GRANTS, STARTER_GRANTS, TEAM_GRANTS } from "../lib/plan/grants";
import { graceNoticeFromRow } from "../lib/plan/grace-notice";

const NOW = Date.parse("2026-10-27T00:00:00Z");
const DAY = 86_400_000;
const later = (days: number) => new Date(NOW + days * DAY).toISOString();

const teamRow = { features: TEAM_GRANTS.features, pooled: true, graceTier: null, graceUntil: null };
const starterRow = { features: STARTER_GRANTS.features, pooled: false, graceTier: null, graceUntil: null };
const freeNext = { grants: FREE_GRANTS, pooled: false, onTeam: true };

test("the Team plan ending starts a month of Starter", () => {
	const d = decideGrace(teamRow, freeNext, NOW);
	assert.equal(d.inGrace, true);
	assert.equal(d.columns.grace_tier, "starter");
	assert.equal(d.columns.grace_reason, "team_ended");
	assert.equal(d.columns.grace_until, later(GRACE_DAYS));
});

test("a paid plan lapsing to Free starts grace too", () => {
	const d = decideGrace(starterRow, { ...freeNext, onTeam: false }, NOW);
	assert.equal(d.inGrace, true);
	assert.equal(d.columns.grace_reason, "plan_ended");
});

test("no grace when the account still has cloud compute of its own", () => {
	const d = decideGrace(teamRow, { grants: STARTER_GRANTS, pooled: false, onTeam: true }, NOW);
	assert.deepEqual(d, { inGrace: false, columns: {} });
});

test("a seat that left a team gets no grace", () => {
	const d = decideGrace(teamRow, { ...freeNext, onTeam: false }, NOW);
	assert.deepEqual(d, { inGrace: false, columns: {} });
});

test("never-synced and always-free accounts get no grace", () => {
	assert.deepEqual(decideGrace(null, freeNext, NOW), { inGrace: false, columns: {} });
	const free = { features: [], pooled: false, graceTier: null, graceUntil: null };
	assert.deepEqual(decideGrace(free, freeNext, NOW), { inGrace: false, columns: {} });
});

test("grace in progress is kept as stored, not restarted", () => {
	const inGrace = { features: [], pooled: false, graceTier: "starter", graceUntil: later(10) };
	assert.deepEqual(decideGrace(inGrace, freeNext, NOW), { inGrace: true, columns: {} });
});

test("grace ends when the month runs out, and is not restarted", () => {
	const expired = { features: [], pooled: false, graceTier: "starter", graceUntil: later(-1) };
	const d = decideGrace(expired, freeNext, NOW);
	assert.equal(d.inGrace, false);
	assert.deepEqual(d.columns, { grace_tier: null, grace_until: null, grace_reason: null });
});

test("buying Team again clears grace and any upload block", () => {
	const inGrace = { features: [], pooled: false, graceTier: "starter", graceUntil: later(10) };
	const d = decideGrace(inGrace, { grants: TEAM_GRANTS, pooled: true, onTeam: true }, NOW);
	assert.equal(d.inGrace, false);
	assert.equal(d.columns.uploads_blocked, false);
	assert.equal(d.columns.grace_until, null);
});

test("buying any plan with cloud compute ends grace early", () => {
	const inGrace = { features: [], pooled: false, graceTier: "starter", graceUntil: later(10) };
	const d = decideGrace(inGrace, { grants: STARTER_GRANTS, pooled: false, onTeam: false }, NOW);
	assert.equal(d.inGrace, false);
	assert.equal(d.columns.grace_tier, null);
});

const noticeRow = (over: Record<string, unknown> = {}) => ({
	grace_tier: "starter",
	grace_until: later(10),
	grace_reason: "team_ended",
	features: [] as string[],
	permanent_features: [] as string[],
	...over,
});

test("team notice lists what the team loses", () => {
	const n = graceNoticeFromRow(noticeRow(), NOW);
	assert.ok(n);
	assert.equal(n.reason, "team_ended");
	assert.equal(n.upgradeFeature, "team_share");
	// Keys, not wording: the banner names each one in the reader's language (test/plan-grace-notice.test.ts).
	assert.ok(n.losing.some((l) => "feature" in l && l.feature === "comfy"));
	assert.ok(n.losing.some((l) => "limit" in l && l.limit === "teamStorage"));
	assert.ok(n.losing.some((l) => "limit" in l && l.limit === "teamSocialAccounts"));
});

test("no notice outside a grace month", () => {
	assert.equal(graceNoticeFromRow(null, NOW), null);
	assert.equal(graceNoticeFromRow(noticeRow({ grace_until: later(-1) }), NOW), null);
	assert.equal(graceNoticeFromRow(noticeRow({ grace_tier: null }), NOW), null);
});

test("plan notice offers cloud processing", () => {
	const n = graceNoticeFromRow(noticeRow({ grace_reason: "plan_ended" }), NOW);
	assert.equal(n?.upgradeFeature, "cloud_compute");
	assert.ok(n?.losing.some((l) => "feature" in l && l.feature === "cloud_compute"));
});

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("quota and usage both read the team's pool", () => {
	assert.match(src("lib/storage/usage.ts"), /resolveStoragePool\(/);
	assert.match(src("lib/storage/quota.ts"), /resolveStoragePool\(/);
});

test("hand-made pipeline shares are never marked as team shares", () => {
	assert.match(src("app/api/pipeline-configs/shares/route.ts"), /via_team: false/);
	assert.match(src("lib/mcp/tools/pipelines.ts"), /via_team: false/);
	const lib = src("lib/pipeline/team-share.ts");
	assert.match(lib, /ignoreDuplicates: true/);
	for (const m of lib.matchAll(/\.from\("pipeline_shares"\)\s*\.(delete|update)\([^)]*\)([\s\S]{0,120})/g)) {
		assert.match(m[2], /via_team|\.in\("id"/, "team share writes only touch via_team rows");
	}
});

test("joining or leaving a team updates team pipeline shares", () => {
	assert.match(src("app/api/team/invites/accept/route.ts"), /reconcileTeamPipelineShares/);
	assert.match(src("app/api/team/members/[userId]/route.ts"), /reconcileTeamPipelineShares/);
});
