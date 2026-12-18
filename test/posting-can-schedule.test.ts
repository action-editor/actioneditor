/**
 * `canSchedule` end to end: what the pages read (lib/posting/can-schedule.ts),
 * what the server refuses before a queue row is written
 * (lib/posting/schedule-check.ts), and what the MCP accounts tool returns.
 * Nothing changes for a publisher that schedules.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { highLevelPublisher } from "../integrations/highlevel";
import { uploadPostPublisher } from "../integrations/upload-post";
import { WEBHOOK_PLATFORM, webhookPublisher } from "../integrations/webhook-publisher";
import { accountTools } from "../lib/mcp/tools/accounts";
import { canScheduleFlag, cannotScheduleAmong } from "../lib/posting/can-schedule";
import { accountsThatCannotSchedule, cannotScheduleMessage, scheduleRefusal } from "../lib/posting/schedule-check";
import type { Publisher } from "../lib/posting/types";
import { fakeTables } from "./helpers/fake-tables";

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const LATER = "2026-12-20T12:00:00.000Z";
const env = {};

function account(id: string, publisher: string, platform: string, name: string | null = null) {
	return { connectionId: id, publisher, platform, displayName: name };
}

function row(id: string, publisher: string, platform: string, userId = "u1") {
	return {
		id,
		user_id: userId,
		platform,
		display_name: `${platform} ${id}`,
		origin_id: null,
		ghl_account_id: null,
		ghl_location_id: null,
		publisher,
		external_account_id: `ext-${id}`,
		external_workspace_id: null,
		hosting: "own",
		publisher_connection_id: null,
		status: "ok",
		created_at: "2026-01-01T00:00:00.000Z",
	};
}

test("the flag a page carries: absent reads as true, and only a selected false account blocks", () => {
	assert.equal(canScheduleFlag({}), true);
	assert.equal(canScheduleFlag({ can_schedule: true }), true);
	assert.equal(canScheduleFlag({ can_schedule: null }), true);
	assert.equal(canScheduleFlag({ can_schedule: false }), false);
	const accounts = [
		{ id: "a", canSchedule: true },
		{ id: "b", canSchedule: false },
		{ id: "c" },
		{ id: "d", canSchedule: false },
	];
	assert.deepEqual(cannotScheduleAmong(accounts, ["a", "c"]), []);
	assert.deepEqual(cannotScheduleAmong(accounts, ["a", "b", "c"]), [{ id: "b", canSchedule: false }]);
	assert.deepEqual(cannotScheduleAmong(accounts, []), []);
});

test("the built-in publishers that schedule are never refused, at any time", () => {
	const accounts = [account("h", "highlevel", "facebook"), account("u", "upload-post", "x"), account("old", "", "instagram")];
	for (const at of [LATER, "2026-12-15T12:00:30.000Z", "2020-01-01T00:00:00.000Z", null, undefined]) {
		assert.deepEqual(accountsThatCannotSchedule(accounts, at, { env, now: NOW }), []);
	}
	assert.equal(cannotScheduleMessage([]), null);
});

test("a publisher that only posts now is refused a later time, and not a time that is now", () => {
	const accounts = [account("h", "highlevel", "facebook"), account("w", "webhook-publisher", WEBHOOK_PLATFORM, "hooks.example.com")];
	const refused = accountsThatCannotSchedule(accounts, LATER, { env, now: NOW });
	assert.deepEqual(refused, [{ accountId: "w", name: "hooks.example.com", source: webhookPublisher.label }]);
	const message = cannotScheduleMessage(refused) ?? "";
	assert.match(message, /cannot schedule a post/);
	assert.ok(message.includes("hooks.example.com") && message.includes(webhookPublisher.label));
	// Its lead time is 0: a time that has passed is a post now.
	assert.deepEqual(accountsThatCannotSchedule(accounts, "2026-12-15T11:59:00.000Z", { env, now: NOW }), []);
	assert.deepEqual(accountsThatCannotSchedule(accounts, null, { env, now: NOW }), []);
	// A publisher this install does not have is not this check's to answer.
	assert.deepEqual(accountsThatCannotSchedule(accounts, LATER, { env: { SOCIAL_PUBLISHERS: "highlevel" }, now: NOW }), []);
});

test("the rule is read from what the publisher declares, not from its id", () => {
	const nowOnly: Publisher = { ...uploadPostPublisher, id: "made-up", label: "Made Up", scheduling: { ...uploadPostPublisher.scheduling, supported: false } };
	const refused = accountsThatCannotSchedule([account("m", "made-up", "x", "Mine")], LATER, { env, now: NOW, publishers: [highLevelPublisher, nowOnly] });
	assert.deepEqual(refused, [{ accountId: "m", name: "Mine", source: "Made Up" }]);
	// Inside that publisher's lead time it is a post now.
	const soon = new Date(NOW + nowOnly.scheduling.minLeadMs - 1000).toISOString();
	assert.deepEqual(accountsThatCannotSchedule([account("m", "made-up", "x")], soon, { env, now: NOW, publishers: [nowOnly] }), []);
});

test("scheduleRefusal reads the person's accounts and answers with one sentence", async () => {
	const db = fakeTables({
		user_social_connections: [row("h", "highlevel", "facebook"), row("w", "webhook-publisher", WEBHOOK_PLATFORM), row("x", "webhook-publisher", WEBHOOK_PLATFORM, "someone-else")],
		social_connection_shares: [],
	});
	assert.equal(await scheduleRefusal(db.client, "u1", ["h"], LATER, { env, now: NOW }), null);
	assert.equal(await scheduleRefusal(db.client, "u1", [], LATER, { env, now: NOW }), null);
	assert.equal(await scheduleRefusal(db.client, "u1", ["h", "w"], null, { env, now: NOW }), null);
	const refusal = await scheduleRefusal(db.client, "u1", ["h", "w"], LATER, { env, now: NOW });
	assert.match(refusal ?? "", /cannot schedule a post, so this was not scheduled/);
	assert.match(refusal ?? "", new RegExp(`${WEBHOOK_PLATFORM} w`));
	// An account that is not theirs is not read, so it is not what refuses.
	assert.equal(await scheduleRefusal(db.client, "u1", ["x"], LATER, { env, now: NOW }), null);
});

test("social_accounts_list returns can_schedule per account and lists it in its schema", async () => {
	const tool = accountTools.find((t) => t.name === "social_accounts_list");
	assert.ok(tool?.handler);
	const schema = tool.outputSchema as { properties: { accounts: { items: { properties: Record<string, unknown> } } } };
	assert.ok(schema.properties.accounts.items.properties.can_schedule);
	const db = fakeTables({
		user_social_connections: [row("h", "highlevel", "facebook"), row("u", "upload-post", "x"), row("w", "webhook-publisher", WEBHOOK_PLATFORM)],
		social_connection_shares: [],
	});
	const before = process.env.PUBLIC_APP_URL;
	process.env.PUBLIC_APP_URL = "https://app.example.com";
	try {
		// biome-ignore lint/suspicious/noExplicitAny: a fake context
		const out = (await tool.handler({}, { supabase: db.client, userId: "u1" } as any)) as { accounts: Array<Record<string, unknown>> };
		const byId = Object.fromEntries(out.accounts.map((a) => [a.id, a.can_schedule]));
		assert.deepEqual(byId, { h: true, u: true, w: false });
	} finally {
		if (before === undefined) delete process.env.PUBLIC_APP_URL;
		else process.env.PUBLIC_APP_URL = before;
	}
});

test("the write paths ask before they write, and the pages read the flag", () => {
	const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
	const route = read("app/api/pipeline-queue/route.ts");
	assert.ok(route.includes("scheduleRefusal(") && route.includes('code: "cannot_schedule"'));
	assert.ok(read("lib/mcp/tools/queue.ts").includes("scheduleRefusal("));
	assert.ok(read("app/api/social-connections/route.ts").includes("can_schedule: ability.canSchedule"));
	assert.ok(read("app/(workspace)/workspace/media/components/review-card.tsx").includes("cannotScheduleAmong("));
	assert.ok(read("packages/actioneditor-editor/tour/PublishCard.tsx").includes("canSchedule === false"));
	assert.ok(read("lib/clip/review-actions.ts").includes("canSchedule: canScheduleFlag(a)"));
	// The panel's row type carries what the API sends, so nothing is cast.
	const panel = read("packages/actioneditor-editor/editor/SocialAccountsPanel.tsx");
	assert.ok(panel.includes("own_account?: boolean;") && !panel.includes("as { own_account"));
});
