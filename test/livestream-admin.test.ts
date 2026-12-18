/**
 * Livestream admin gate + tools/list filter.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	isLivestreamAdminEmail,
	livestreamAdminEmail,
	requireLivestreamAdmin,
	requireSupportAdmin,
	supportAdminEmails,
} from "../lib/livestream/admin";
import { listToolDescriptors, ALL_TOOLS } from "../lib/mcp/registry";
import { McpToolError } from "../lib/mcp/types";

/** Run with these env values (undefined: unset), then put them back. */
function withEnv<T>(values: Record<string, string | undefined>, fn: () => T): T {
	const saved: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(values)) {
		saved[key] = process.env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return fn();
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

/** The made-up support admin the async tests below sign in as. */
const ADMIN = "ops-admin@example.test";
process.env.LIVESTREAM_ADMIN_EMAIL = ADMIN;

test("no built-in admin: with neither variable set nobody is the support admin", () => {
	withEnv({ LIVESTREAM_ADMIN_EMAIL: undefined, ADMIN_EMAILS: undefined }, () => {
		assert.equal(livestreamAdminEmail(), "");
		assert.equal(supportAdminEmails().size, 0);
		assert.equal(isLivestreamAdminEmail("support@actioneditor.com"), false);
		assert.equal(isLivestreamAdminEmail(""), false);
	});
	withEnv({ LIVESTREAM_ADMIN_EMAIL: "  ", ADMIN_EMAILS: "" }, () => {
		assert.equal(isLivestreamAdminEmail("support@actioneditor.com"), false);
	});
	const src = readFileSync("lib/livestream/admin.ts", "utf8");
	assert.doesNotMatch(src, /contentrewardsai\.com/, "no address is written into the gate");
});

test("LIVESTREAM_ADMIN_EMAIL names the support admin, case-insensitively", () => {
	withEnv({ LIVESTREAM_ADMIN_EMAIL: "Ops-Admin@Example.test", ADMIN_EMAILS: "owner@example.test" }, () => {
		assert.equal(livestreamAdminEmail(), ADMIN);
		assert.equal(isLivestreamAdminEmail(ADMIN), true);
		assert.equal(isLivestreamAdminEmail("OPS-ADMIN@example.TEST"), true);
		assert.equal(isLivestreamAdminEmail("owner@example.test"), false, "ADMIN_EMAILS is only the fallback");
		assert.equal(isLivestreamAdminEmail("someone@example.com"), false);
		assert.equal(isLivestreamAdminEmail(null), false);
	});
});

test("without LIVESTREAM_ADMIN_EMAIL any ADMIN_EMAILS address is the support admin", () => {
	withEnv({ LIVESTREAM_ADMIN_EMAIL: undefined, ADMIN_EMAILS: "owner@example.test, Second@Example.test" }, () => {
		assert.equal(isLivestreamAdminEmail("owner@example.test"), true);
		assert.equal(isLivestreamAdminEmail("second@example.test"), true);
		assert.equal(isLivestreamAdminEmail("someone@example.com"), false);
	});
});

test("nobody configured: the gate refuses without reading the user", async () => {
	let reads = 0;
	const supabase = {
		from() {
			reads += 1;
			return {
				select() {
					return this;
				},
				eq() {
					return this;
				},
				async maybeSingle() {
					return { data: { email: "" } };
				},
			};
		},
	};
	const saved = { a: process.env.LIVESTREAM_ADMIN_EMAIL, b: process.env.ADMIN_EMAILS };
	delete process.env.LIVESTREAM_ADMIN_EMAIL;
	delete process.env.ADMIN_EMAILS;
	try {
		await assert.rejects(
			() => requireSupportAdmin({ userId: "u1", supabase: supabase as never }),
			(err: unknown) => err instanceof McpToolError && err.status === 403,
		);
		assert.equal(reads, 0);
	} finally {
		process.env.LIVESTREAM_ADMIN_EMAIL = saved.a ?? ADMIN;
		if (saved.b === undefined) delete process.env.ADMIN_EMAILS;
		else process.env.ADMIN_EMAILS = saved.b;
	}
});

test("requireLivestreamAdmin 403s other users", async () => {
	const supabase = {
		from() {
			return {
				select() {
					return this;
				},
				eq() {
					return this;
				},
				async maybeSingle() {
					return { data: { email: "other@example.com" } };
				},
			};
		},
	};
	await assert.rejects(
		() =>
			requireLivestreamAdmin({
				userId: "u1",
				supabase: supabase as never,
			}),
		(err: unknown) =>
			err instanceof McpToolError && err.status === 403,
	);
});

test("requireSupportAdmin 403s other users with fleet copy", async () => {
	const supabase = {
		from() {
			return {
				select() {
					return this;
				},
				eq() {
					return this;
				},
				async maybeSingle() {
					return { data: { email: "other@example.com" } };
				},
			};
		},
	};
	await assert.rejects(
		() =>
			requireSupportAdmin({
				userId: "u1",
				supabase: supabase as never,
			}),
		(err: unknown) =>
			err instanceof McpToolError &&
			err.status === 403 &&
			/Fleet ops/.test(err.message),
	);
});

test("requireLivestreamAdmin allows the configured admin", async () => {
	const supabase = {
		from() {
			return {
				select() {
					return this;
				},
				eq() {
					return this;
				},
				async maybeSingle() {
					return { data: { email: ADMIN } };
				},
			};
		},
	};
	await requireLivestreamAdmin({
		userId: "admin",
		supabase: supabase as never,
	});
});

test("tools/list hides support RTMP tools but keeps OBS playlist tools", () => {
	const hidden = listToolDescriptors({ includeLivestream: false });
	assert.equal(
		hidden.some((t) => t.name === "livestream_start"),
		false,
	);
	assert.equal(
		hidden.some((t) => t.name === "livestream_stop"),
		false,
	);
	assert.equal(
		hidden.some((t) => t.name === "livestream_speak"),
		false,
	);
	assert.equal(
		hidden.some((t) => t.name === "worker_fleet"),
		false,
	);
	assert.ok(hidden.some((t) => t.name === "livestream_playlist_add"));
	assert.ok(hidden.some((t) => t.name === "livestream_playlist_reorder"));
	assert.ok(hidden.some((t) => t.name === "livestream_obs_link"));
	assert.ok(hidden.some((t) => t.name === "livestream_skip"));
	const all = listToolDescriptors({ includeLivestream: true });
	assert.ok(all.some((t) => t.name === "livestream_status"));
	assert.ok(all.some((t) => t.name === "livestream_start"));
	assert.ok(all.some((t) => t.name === "worker_fleet"));
	assert.ok(ALL_TOOLS.some((t) => t.name === "livestream_speak"));
	assert.equal(
		ALL_TOOLS.filter((t) => t.name.startsWith("livestream_")).length,
		22,
	);
});

test("livestream worker client does not occupy a fleet slot", () => {
	const src = readFileSync("lib/livestream/worker.ts", "utf8");
	assert.doesNotMatch(src, /from ["']@\/lib\/mcp\/salad-trigger["']/);
	assert.doesNotMatch(src, /ensureCloudWorker\(/);
	assert.doesNotMatch(src, /\.from\(["']worker_user_assignments["']\)/);
	assert.doesNotMatch(src, /\.from\(["']mcp_jobs["']\)/);
});
