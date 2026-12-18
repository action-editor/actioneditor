/**
 * guest-checkout.test.ts: paying for an email with no session
 * (lib/payments/guest-checkout.ts): the address checks, the rate limit, and the
 * account an email is bought for.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
	ensureUserForGuestCheckout,
	guestCheckoutCaller,
	guestCheckoutEmail,
	guestCheckoutRateLimited,
	resetGuestCheckoutRateLimits,
} from "../lib/payments/guest-checkout";

test("the address is stored trimmed and lowercased, and junk is refused", () => {
	assert.equal(guestCheckoutEmail("  Jo.Smith@Example.COM "), "jo.smith@example.com");
	for (const bad of ["", "jo", "jo@", "jo@example", "jo smith@example.com", "@example.com", 12, null, undefined]) {
		assert.equal(guestCheckoutEmail(bad), null, String(bad));
	}
	// A Whop-only account's synthetic address can never be bought for, or claimed.
	assert.equal(guestCheckoutEmail("user_123@no-email.invalid"), null);
	assert.equal(guestCheckoutEmail(`${"a".repeat(250)}@example.com`), null);
});

test("a caller is slowed after twelve orders in ten minutes", () => {
	resetGuestCheckoutRateLimits();
	const t0 = 1_000_000;
	for (let i = 0; i < 12; i++) assert.equal(guestCheckoutRateLimited("1.2.3.4", t0 + i), false);
	assert.equal(guestCheckoutRateLimited("1.2.3.4", t0 + 20), true);
	assert.equal(guestCheckoutRateLimited("5.6.7.8", t0 + 20), false);
	assert.equal(guestCheckoutRateLimited("1.2.3.4", t0 + 10 * 60_000 + 30), false);
	// Off Vercel and Workers the first entry is the client's own claim: the hop the nearest
	// proxy appended counts (lib/util/client-ip.ts; test/client-ip.test.ts has the rest).
	if (!process.env.VERCEL && !process.env.CLIENT_IP_HEADER) {
		assert.equal(guestCheckoutCaller(new Headers({ "x-forwarded-for": "9.9.9.9, 10.0.0.1" })), "10.0.0.1");
	}
	assert.equal(guestCheckoutCaller(new Headers()), "unknown");
	resetGuestCheckoutRateLimits();
});

/** A `users` table in memory, with the few calls the helper makes. */
function fakeUsers(rows: { id: string; email: string }[], opts: { raceOn?: string } = {}) {
	const inserted: string[] = [];
	const client = {
		from(table: string) {
			assert.equal(table, "users");
			return {
				select() {
					return {
						ilike(_col: string, pattern: string) {
							const want = pattern.replace(/\\([\\%_])/g, "$1");
							return {
								limit: async () => ({ data: rows.filter((r) => r.email.toLowerCase() === want), error: null }),
							};
						},
					};
				},
				insert(row: { email: string }) {
					return {
						select() {
							return {
								maybeSingle: async () => {
									if (opts.raceOn === row.email) {
										rows.push({ id: "raced", email: row.email });
										return { data: null, error: { code: "23505", message: "duplicate" } };
									}
									const made = { id: `new-${rows.length}`, email: row.email };
									rows.push(made);
									inserted.push(row.email);
									return { data: { id: made.id }, error: null };
								},
							};
						},
					};
				},
			};
		},
	} as unknown as SupabaseClient;
	return { client, inserted };
}

test("an email with an account buys for that account; a new one gets an account", async () => {
	const { client, inserted } = fakeUsers([{ id: "u1", email: "Jo@Example.com" }]);
	// Stored with capitals from the Whop era: still the same account.
	assert.deepEqual(await ensureUserForGuestCheckout(client, "jo@example.com"), { userId: "u1", created: false });
	assert.deepEqual(inserted, []);
	const made = await ensureUserForGuestCheckout(client, "new@example.com");
	assert.equal(made.created, true);
	assert.deepEqual(inserted, ["new@example.com"]);
	// The second order for the new address finds the row the first one made.
	assert.deepEqual(await ensureUserForGuestCheckout(client, "new@example.com"), { userId: made.userId, created: false });
	assert.deepEqual(inserted, ["new@example.com"]);
});

test("a sign-up that lands between the lookup and the insert wins", async () => {
	const { client } = fakeUsers([], { raceOn: "race@example.com" });
	assert.deepEqual(await ensureUserForGuestCheckout(client, "race@example.com"), { userId: "raced", created: false });
});
