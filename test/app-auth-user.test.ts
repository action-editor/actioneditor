/**
 * Linking a Supabase Auth user to a `users` row: by auth_user_id first, then
 * by email (gaining auth_user_id), else a new row; a lost insert race
 * re-selects; a `@no-email.invalid` placeholder is never linkable.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
	emailLikePattern,
	ensureInternalUserFromAuth,
	isPlaceholderAuthEmail,
	normalizeAuthEmail,
	sameEmail,
} from "../lib/auth/app-user";

type Call = { op: string; args: unknown[] };
type Chain = { table: string; calls: Call[] };
type Answer = { data?: unknown; error?: { code?: string; message?: string } | null };

/**
 * Records every query chain on `users` and answers each with `respond`.
 * A chain is "select by auth_user_id", "select by email", "insert", "update".
 */
function fakeSupabase(respond: (chain: Chain) => Answer) {
	const chains: Chain[] = [];
	const builder = (chain: Chain): unknown =>
		new Proxy(
			{},
			{
				get(_t, prop) {
					if (prop === "then") {
						const answer = { data: null, error: null, ...respond(chain) };
						return (ok: (v: unknown) => void) => ok(answer);
					}
					return (...args: unknown[]) => {
						chain.calls.push({ op: String(prop), args });
						return builder(chain);
					};
				},
			},
		);
	const supabase = {
		from: (table: string) => {
			const chain = { table, calls: [] };
			chains.push(chain);
			return builder(chain);
		},
	};
	return { supabase: supabase as unknown as SupabaseClient, chains };
}

const op = (chain: Chain, name: string) => chain.calls.find((c) => c.op === name);
const kind = (chain: Chain): string => {
	if (op(chain, "insert")) return "insert";
	if (op(chain, "update")) return "update";
	const eq = op(chain, "eq");
	if (eq?.args[0] === "auth_user_id") return "by-auth";
	if (op(chain, "ilike") || eq?.args[0] === "email") return "by-email";
	return "other";
};

test("normalizeAuthEmail trims and lowercases", () => {
	assert.equal(normalizeAuthEmail("  Jane@Example.COM "), "jane@example.com");
	assert.equal(normalizeAuthEmail(null), "");
	assert.equal(isPlaceholderAuthEmail("user_abc@no-email.invalid"), true);
	assert.equal(isPlaceholderAuthEmail("User_ABC@NO-EMAIL.INVALID"), true);
	assert.equal(isPlaceholderAuthEmail("jane@example.com"), false);
});

test("a row already linked by auth_user_id is returned untouched", async () => {
	const { supabase, chains } = fakeSupabase((chain) =>
		kind(chain) === "by-auth" ? { data: { id: "u1", auth_user_id: "auth-1", name: "Jane" } } : {},
	);
	const result = await ensureInternalUserFromAuth(supabase, {
		authUserId: "auth-1",
		email: "jane@example.com",
	});
	assert.deepEqual(result, { internalUserId: "u1", created: false });
	assert.deepEqual(chains.map(kind), ["by-auth"]);
});

test("a row found by email gains auth_user_id (and a name when it had none)", async () => {
	const { supabase, chains } = fakeSupabase((chain) =>
		kind(chain) === "by-email" ? { data: [{ id: "u2", auth_user_id: null, name: null, email: "old.member@example.com" }] } : {},
	);
	const result = await ensureInternalUserFromAuth(supabase, {
		authUserId: "auth-2",
		email: "Old.Member@Example.com",
		name: "Old Member",
	});
	assert.deepEqual(result, { internalUserId: "u2", created: false });
	assert.deepEqual(chains.map(kind), ["by-auth", "by-email", "update"]);
	assert.deepEqual(op(chains[1], "ilike")?.args, ["email", "old.member@example.com"]);
	const patch = op(chains[2], "update")?.args[0] as Record<string, unknown>;
	assert.equal(patch.auth_user_id, "auth-2");
	assert.equal(patch.name, "Old Member");
	assert.deepEqual(op(chains[2], "eq")?.args, ["id", "u2"]);
});

test("a row found by email keeps its own name", async () => {
	const { supabase, chains } = fakeSupabase((chain) =>
		kind(chain) === "by-email" ? { data: [{ id: "u2", auth_user_id: null, name: "Kept", email: "x@example.com" }] } : {},
	);
	await ensureInternalUserFromAuth(supabase, {
		authUserId: "auth-2",
		email: "x@example.com",
		name: "New Name",
	});
	const patch = op(chains[2], "update")?.args[0] as Record<string, unknown>;
	assert.equal("name" in patch, false);
});

test("several case-variant rows prefer the exact spelling", async () => {
	const { supabase, chains } = fakeSupabase((chain) =>
		kind(chain) === "by-email"
			? {
					data: [
						{ id: "upper", auth_user_id: null, name: null, email: "Dup@Example.com" },
						{ id: "lower", auth_user_id: null, name: null, email: "dup@example.com" },
					],
				}
			: {},
	);
	const result = await ensureInternalUserFromAuth(supabase, {
		authUserId: "auth-3",
		email: "dup@example.com",
	});
	assert.equal(result.internalUserId, "lower");
	assert.deepEqual(chains.map(kind), ["by-auth", "by-email", "update"]);
});

test("the email lookup escapes LIKE wildcards and ignores a row that only matched through one", async () => {
	assert.equal(emailLikePattern(" Jo_n%Doe\\@Example.com "), "jo\\_n\\%doe\\\\@example.com");
	assert.equal(sameEmail("A@B.com", " a@b.com"), true);
	assert.equal(sameEmail("", ""), false);
	const { supabase, chains } = fakeSupabase((chain) => {
		const k = kind(chain);
		// A database that ignored the escape would hand back the neighbour.
		if (k === "by-email") return { data: [{ id: "john", auth_user_id: null, name: null, email: "john@example.com" }] };
		if (k === "insert") return { data: { id: "fresh" } };
		return {};
	});
	const result = await ensureInternalUserFromAuth(supabase, { authUserId: "auth-7", email: "jo_n@example.com" });
	assert.deepEqual(result, { internalUserId: "fresh", created: true });
	assert.deepEqual(op(chains[1], "ilike")?.args, ["email", "jo\\_n@example.com"]);
	assert.deepEqual(chains.map(kind), ["by-auth", "by-email", "insert"]);
});

test("a new address inserts a lowercase row", async () => {
	const { supabase, chains } = fakeSupabase((chain) =>
		kind(chain) === "insert" ? { data: { id: "u3" } } : {},
	);
	const result = await ensureInternalUserFromAuth(supabase, {
		authUserId: "auth-3",
		email: "New@Example.com",
		name: "  New Person ",
	});
	assert.deepEqual(result, { internalUserId: "u3", created: true });
	assert.deepEqual(chains.map(kind), ["by-auth", "by-email", "insert"]);
	const row = op(chains[2], "insert")?.args[0] as Record<string, unknown>;
	assert.equal(row.email, "new@example.com");
	assert.equal(row.name, "New Person");
	assert.equal(row.auth_user_id, "auth-3");
	assert.equal(typeof row.updated_at, "string");
});

test("a 23505 on insert re-selects the row that won the race", async () => {
	let inserted = false;
	const { supabase, chains } = fakeSupabase((chain) => {
		const k = kind(chain);
		if (k === "insert") {
			inserted = true;
			return { data: null, error: { code: "23505", message: "duplicate key" } };
		}
		if (k === "by-email" && inserted)
			return { data: [{ id: "u4", auth_user_id: "auth-4", name: null, email: "race@example.com" }] };
		return {};
	});
	const result = await ensureInternalUserFromAuth(supabase, {
		authUserId: "auth-4",
		email: "race@example.com",
	});
	assert.deepEqual(result, { internalUserId: "u4", created: false });
	assert.deepEqual(chains.map(kind), ["by-auth", "by-email", "insert", "by-auth", "by-email"]);
});

test("a 23505 whose winner has no auth_user_id gets linked", async () => {
	let inserted = false;
	const { supabase, chains } = fakeSupabase((chain) => {
		const k = kind(chain);
		if (k === "insert") {
			inserted = true;
			return { error: { code: "23505" } };
		}
		if (k === "by-email" && inserted) return { data: [{ id: "u5", auth_user_id: null, name: null, email: "race2@example.com" }] };
		return {};
	});
	const result = await ensureInternalUserFromAuth(supabase, {
		authUserId: "auth-5",
		email: "race2@example.com",
	});
	assert.deepEqual(result, { internalUserId: "u5", created: false });
	assert.equal(kind(chains.at(-1) as Chain), "update");
});

test("any other insert error throws", async () => {
	const { supabase } = fakeSupabase((chain) =>
		kind(chain) === "insert" ? { error: { code: "42501", message: "denied" } } : {},
	);
	await assert.rejects(
		ensureInternalUserFromAuth(supabase, { authUserId: "auth-6", email: "x@example.com" }),
		/insert failed: denied/,
	);
});

test("a placeholder email is refused before any query", async () => {
	const { supabase, chains } = fakeSupabase(() => ({
		data: { id: "whop-row", auth_user_id: null, name: null },
	}));
	await assert.rejects(
		ensureInternalUserFromAuth(supabase, {
			authUserId: "auth-7",
			email: "user_abc@no-email.invalid",
		}),
		/placeholder/,
	);
	assert.equal(chains.length, 0);
});
