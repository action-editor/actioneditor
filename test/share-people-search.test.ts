/**
 * The share dialog's people search (lib/experience/member-search.ts): our own
 * accounts, however their owner signed in. A complete email finds that
 * account; a few letters search only the people the caller already works with.
 *
 * Run: pnpm exec tsx --test test/share-people-search.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";

import { classifyShareSearch, knownCollaboratorIds, personMatches, searchShareablePeople } from "../lib/experience/member-search";
import { resolveUserIdentifier } from "../lib/share/members";

type Row = Record<string, unknown>;

const ME = "00000000-0000-4000-8000-000000000001";
const TEAMMATE = "00000000-0000-4000-8000-000000000002";
const SHARED_WITH = "00000000-0000-4000-8000-000000000003";
const SHARED_BY = "00000000-0000-4000-8000-000000000004";
const STRANGER = "00000000-0000-4000-8000-000000000005";
const PLACEHOLDER_ONLY = "00000000-0000-4000-8000-000000000006";

const TABLES: Record<string, Row[]> = {
	users: [
		{ id: ME, name: "Me Myself", email: "me@example.test" },
		{ id: TEAMMATE, name: "Tessa Teammate", email: "tessa@example.test" },
		{ id: SHARED_WITH, name: "Sam Shared", email: "sam@example.test" },
		{ id: SHARED_BY, name: null, email: "olive@example.test" },
		{ id: STRANGER, name: "Tessa Stranger", email: "stranger@example.test" },
		{ id: PLACEHOLDER_ONLY, name: "Sam Placeholder", email: "user_abc@no-email.invalid" },
	],
	teams: [{ id: "team-1", owner_user_id: ME }],
	team_members: [
		{ team_id: "team-1", user_id: ME },
		{ team_id: "team-1", user_id: TEAMMATE },
		{ team_id: "team-9", user_id: STRANGER },
	],
	pipeline_shares: [{ user_id: SHARED_WITH, added_by: ME }],
	media_shares: [{ user_id: ME, added_by: SHARED_BY }],
	product_lab_offer_shares: [{ user_id: PLACEHOLDER_ONLY, added_by: ME }],
	inspiration_library_shares: [{ user_id: STRANGER, added_by: STRANGER }],
};

/** The slice of the query builder the search uses. */
function fakeDb(): SupabaseClient {
	const from = (table: string) => {
		let rows = [...(TABLES[table] ?? [])];
		const q = {
			select: () => q,
			eq: (col: string, v: unknown) => {
				rows = rows.filter((r) => r[col] === v);
				return q;
			},
			in: (col: string, vs: unknown[]) => {
				rows = rows.filter((r) => vs.includes(r[col]));
				return q;
			},
			ilike: (col: string, pattern: string) => {
				const want = pattern.replace(/\\([\\%_])/g, "$1").toLowerCase();
				rows = rows.filter((r) => String(r[col] ?? "").toLowerCase() === want);
				return q;
			},
			or: (expr: string) => {
				const conds = expr.split(",").map((c) => c.split(/\.(eq|ilike)\./));
				rows = rows.filter((r) =>
					conds.some(([col, op, v]) =>
						op === "eq" ? r[col] === v : String(r[col] ?? "").toLowerCase() === v.toLowerCase(),
					),
				);
				return q;
			},
			maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
			limit: () => q,
			// biome-ignore lint/suspicious/noThenProperty: mimics the awaitable query builder
			then: (resolve: (v: { data: Row[]; error: null }) => void) => resolve({ data: rows, error: null }),
		};
		return q;
	};
	return { from } as unknown as SupabaseClient;
}

test("a typed value is read as an email, an id, or part of a name", () => {
	assert.deepEqual(classifyShareSearch("  "), { kind: "empty" });
	assert.deepEqual(classifyShareSearch("Sam@Example.Test"), { kind: "email", email: "sam@example.test" });
	assert.deepEqual(classifyShareSearch(ME), { kind: "accountId", id: ME });
	// An old Whop user id is no longer an id: it is part of a name.
	assert.deepEqual(classifyShareSearch("user_abc123"), { kind: "partial", text: "user_abc123" });
	assert.deepEqual(classifyShareSearch("@Tess"), { kind: "partial", text: "tess" });
	// An unfinished address is part of one, not a whole one.
	assert.deepEqual(classifyShareSearch("sam@exa"), { kind: "partial", text: "sam@exa" });
	// One letter lists nobody.
	assert.deepEqual(classifyShareSearch("t"), { kind: "empty" });
});

test("a name or a real address matches; a placeholder address does not", () => {
	assert.ok(personMatches({ name: "Tessa Teammate", email: null }, "tess"));
	assert.ok(personMatches({ name: null, email: "olive@example.test" }, "oliv"));
	assert.ok(!personMatches({ name: null, email: "user_abc@no-email.invalid" }, "user_abc"));
	assert.ok(!personMatches({ name: "Sam", email: "sam@example.test" }, "tess"));
});

test("the people someone works with are their team and both sides of their shares", async () => {
	const ids = await knownCollaboratorIds(fakeDb(), ME);
	assert.deepEqual([...ids].sort(), [TEAMMATE, SHARED_WITH, SHARED_BY, PLACEHOLDER_ONLY].sort());
	assert.ok(!ids.has(ME));
	assert.ok(!ids.has(STRANGER));
});

test("a complete email finds that account, whoever it is and however they signed in", async () => {
	const hits = await searchShareablePeople(fakeDb(), ME, "Stranger@Example.test");
	assert.deepEqual(hits, [{ id: STRANGER, name: "Tessa Stranger", username: null, email: "stranger@example.test" }]);
	assert.equal((await searchShareablePeople(fakeDb(), ME, "tessa@example.test"))[0]?.id, TEAMMATE);
	assert.deepEqual(await searchShareablePeople(fakeDb(), ME, "nobody@example.test"), []);
	// A placeholder address is not an address anyone can be found by.
	assert.deepEqual(await searchShareablePeople(fakeDb(), ME, "user_abc@no-email.invalid"), []);
	// Never the caller.
	assert.deepEqual(await searchShareablePeople(fakeDb(), ME, "me@example.test"), []);
});

test("a few letters search only the people the caller works with", async () => {
	const tess = await searchShareablePeople(fakeDb(), ME, "tess");
	assert.deepEqual(tess.map((h) => h.id), [TEAMMATE]);
	const sam = await searchShareablePeople(fakeDb(), ME, "sam");
	assert.deepEqual(sam.map((h) => h.id).sort(), [SHARED_WITH, PLACEHOLDER_ONLY].sort());
	// The placeholder account is offered by name, with no address shown.
	assert.equal(sam.find((h) => h.id === PLACEHOLDER_ONLY)?.email, null);
	// Someone with no name is shown by their address.
	const olive = await searchShareablePeople(fakeDb(), ME, "olive");
	assert.deepEqual(olive, [{ id: SHARED_BY, name: "olive@example.test", username: null, email: "olive@example.test" }]);
	// Part of a stranger's address finds nobody.
	assert.deepEqual(await searchShareablePeople(fakeDb(), ME, "stranger@exa"), []);
});

test("an account id finds that account; an old Whop user id finds nobody", async () => {
	assert.equal((await searchShareablePeople(fakeDb(), ME, STRANGER))[0]?.id, STRANGER);
	assert.deepEqual(await searchShareablePeople(fakeDb(), ME, "user_sam"), []);
	assert.deepEqual(await searchShareablePeople(fakeDb(), ME, "user_unknown"), []);
});

test("the search does not depend on Whop, and the dialog adds by account id", () => {
	const lib = readFileSync(join(import.meta.dirname, "../lib/experience/member-search.ts"), "utf8");
	assert.doesNotMatch(lib, /whop/i);
	const route = readFileSync(join(import.meta.dirname, "../app/api/user/experience-members/route.ts"), "utf8");
	assert.doesNotMatch(route, /experienceId is required|pipelineId or offerId is required/);
	const dialog = readFileSync(join(import.meta.dirname, "../packages/actioneditor-editor/editor/EntityShareDialog.tsx"), "utf8");
	assert.match(dialog, /addShare\(hit\.id\)/);
	assert.doesNotMatch(dialog, /whopUserId/);
});

test("Add resolves what was typed from our own accounts", async () => {
	const ok = async (typed: string) => {
		const r = await resolveUserIdentifier(fakeDb(), typed);
		return r.ok ? r.userId : `${r.status}: ${r.error}`;
	};
	// The account id a search hit carries, an email in any case, a name.
	assert.equal(await ok(STRANGER), STRANGER);
	assert.equal(await ok("TESSA@example.test"), TEAMMATE);
	assert.equal(await ok("@Sam Shared"), SHARED_WITH);
	// An old Whop id or a name nobody has: a plain answer.
	assert.equal(await ok("user_sam"), "404: No account found. Type the email they sign in with.");
	assert.equal(await ok("nobody at all"), "404: No account found. Type the email they sign in with.");
	// A wildcard is not a name.
	assert.equal(await ok("%"), "404: No account found. Type the email they sign in with.");
	const lib = readFileSync(join(import.meta.dirname, "../lib/share/members.ts"), "utf8");
	assert.doesNotMatch(lib, /whop/i);
});

test("no share box asks for a Whop user id", () => {
	for (const f of [
		"AvatarShareModal.tsx",
		"ObjectShareModal.tsx",
		"SetShareModal.tsx",
		"StorylineShareModal.tsx",
		"SocialAccountsPanel.tsx",
		"ai-director/ChatShareDialog.tsx",
		"EntityShareDialog.tsx",
	]) {
		const src = readFileSync(join(import.meta.dirname, "../packages/actioneditor-editor/editor", f), "utf8");
		assert.doesNotMatch(src, /placeholder="[^"]*(Whop|user_…)|email or Whop/, f);
	}
});
