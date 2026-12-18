import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { highLevelLicenseTag, highLevelSignUpTags } from "../integrations/highlevel";
import { announceMarketingEvent, reconcileMarketingForUser, setNewsletterOptIn } from "../lib/marketing";
import { activeMarketingProviders, ALL_MARKETING_PROVIDERS } from "../lib/marketing/providers";
import { mergeMarketingOutcome } from "../lib/marketing/record";
import type { MarketingEvent, MarketingProvider, MarketingSubscription } from "../lib/marketing/types";

const read = (p: string) => readFileSync(p, "utf8");

/** A Supabase stand-in that keeps marketing_subscriptions and users rows in memory. */
function fakeDb(subs: MarketingSubscription[] = []) {
	const writes: { table: string; row: Record<string, unknown> }[] = [];
	const from = (table: string) => {
		const filters: [string, unknown][] = [];
		const chain: Record<string, unknown> = {
			select: () => chain,
			eq: (col: string, value: unknown) => {
				filters.push([col, value]);
				return chain;
			},
			update: (row: Record<string, unknown>) => {
				writes.push({ table, row });
				return chain;
			},
			upsert: async (row: Record<string, unknown>) => {
				writes.push({ table, row });
				const i = subs.findIndex((s) => s.user_id === row.user_id && s.provider === row.provider);
				const { updated_at: _skip, ...kept } = row;
				if (i >= 0) subs[i] = kept as unknown as MarketingSubscription;
				else subs.push(kept as unknown as MarketingSubscription);
				return { error: null };
			},
			then: (resolve: (v: unknown) => unknown) => {
				const rows = table === "marketing_subscriptions" ? subs.filter((s) => filters.every(([c, v]) => (s as never)[c] === v)) : [];
				return Promise.resolve({ data: rows, error: null }).then(resolve);
			},
		};
		return chain;
	};
	return { db: { from } as never, subs, writes };
}

function fakeProvider(id: string, handle: MarketingProvider["handle"], extra: Partial<MarketingProvider> = {}): MarketingProvider {
	return { id, label: id, configured: () => true, recordsSignUps: false, handle, ...extra };
}

test("a provider is on when its env is set; MARKETING_PROVIDERS narrows the list", () => {
	const ids = (env: Record<string, string>) => activeMarketingProviders(env).map((p) => p.id);
	assert.deepEqual(
		ALL_MARKETING_PROVIDERS.map((p) => p.id),
		["beehiiv", "highlevel"],
	);
	// BeeHiiv needs its key; HighLevel's contacts live on the core's shared location.
	assert.deepEqual(ids({}), ["highlevel"]);
	assert.deepEqual(ids({ BEEHIIV_API_KEY: "k" }), ["beehiiv", "highlevel"]);
	assert.deepEqual(ids({ BEEHIIV_API_KEY: "k", MARKETING_PROVIDERS: "beehiiv" }), ["beehiiv"]);
	assert.deepEqual(ids({ BEEHIIV_API_KEY: "k", MARKETING_PROVIDERS: " HighLevel , x" }), ["highlevel"]);
	assert.deepEqual(ids({ BEEHIIV_API_KEY: "k", MARKETING_PROVIDERS: "none" }), []);
	// Listing a provider does not turn on one whose env is missing.
	assert.deepEqual(ids({ MARKETING_PROVIDERS: "beehiiv" }), []);
});

test("an outcome becomes a row: a status always writes, an id alone only when new", () => {
	const now = "2026-11-30T00:00:00.000Z";
	const stored: MarketingSubscription = { user_id: "u", provider: "p", external_id: "s1", status: "active", status_at: "2026-11-01T00:00:00.000Z" };
	assert.equal(mergeMarketingOutcome(stored, "u", "p", null, now), null);
	assert.equal(mergeMarketingOutcome(stored, "u", "p", {}, now), null);
	assert.equal(mergeMarketingOutcome(stored, "u", "p", { externalId: "s1" }, now), null);
	assert.equal(mergeMarketingOutcome(stored, "u", "p", { enrolled: true }, now), null);
	assert.deepEqual(mergeMarketingOutcome(stored, "u", "p", { externalId: "s2" }, now), { ...stored, external_id: "s2" });
	assert.deepEqual(mergeMarketingOutcome(stored, "u", "p", { status: "active" }, now), { ...stored, status_at: now });
	assert.deepEqual(mergeMarketingOutcome(null, "u", "p", { externalId: "c1", status: "newsletter:on" }, now), {
		user_id: "u",
		provider: "p",
		external_id: "c1",
		status: "newsletter:on",
		status_at: now,
	});
	// A read that finds nobody keeps the id on record.
	assert.equal(mergeMarketingOutcome(stored, "u", "p", { externalId: null, status: "unknown" }, now)?.external_id, "s1");
});

test("an event reaches every provider that is on, each sees its own row, and what each reports is recorded", async () => {
	const { db, subs } = fakeDb([{ user_id: "u1", provider: "b", external_id: "sub_1", status: "active", status_at: null }]);
	const seen: { id: string; stored: string | null; event: MarketingEvent }[] = [];
	const a = fakeProvider("a", async (_c, event, { stored }) => {
		seen.push({ id: "a", stored: stored?.external_id ?? null, event });
		return { externalId: "contact_9", status: "newsletter:on" };
	});
	const b = fakeProvider("b", async (_c, event, { stored }) => {
		seen.push({ id: "b", stored: stored?.external_id ?? null, event });
		return null;
	});
	const broken = fakeProvider("c", async () => {
		throw new Error("down");
	});
	const result = await announceMarketingEvent(db, { userId: "u1", email: " jane@example.com " }, { type: "paid", planKey: "TEAM" }, [a, b, broken]);
	assert.deepEqual(result, { providers: ["a", "b", "c"], enrolled: false });
	assert.deepEqual(
		seen.map((s) => [s.id, s.stored]),
		[
			["a", null],
			["b", "sub_1"],
		],
	);
	assert.deepEqual(
		subs.map((s) => [s.provider, s.external_id, s.status]),
		[
			["b", "sub_1", "active"],
			["a", "contact_9", "newsletter:on"],
		],
	);
});

test("a sequence counts as started when any provider started it; nobody is told about a placeholder address", async () => {
	const { db } = fakeDb();
	const yes = fakeProvider("y", async () => ({ enrolled: true }));
	const no = fakeProvider("n", async () => ({ enrolled: false }));
	const event: MarketingEvent = { type: "referral", phase: "trial", level: "297", campaignName: null, enroll: "welcome" };
	assert.equal((await announceMarketingEvent(db, { userId: null, email: "a@b.co" }, event, [no, yes])).enrolled, true);
	assert.equal((await announceMarketingEvent(db, { userId: null, email: "a@b.co" }, event, [no])).enrolled, false);
	let called = false;
	const spy = fakeProvider("s", async () => {
		called = true;
		return null;
	});
	await announceMarketingEvent(db, { userId: "u", email: "x@no-email.invalid" }, event, [spy]);
	await announceMarketingEvent(db, { userId: "u", email: "  " }, event, [spy]);
	assert.equal(called, false);
});

test("consent is the core's: it is written to users, then the providers hear it", async () => {
	const { db, writes } = fakeDb();
	const heard: MarketingEvent[] = [];
	const p = fakeProvider("p", async (_c, event) => {
		heard.push(event);
		return null;
	});
	await setNewsletterOptIn(db, { id: "u1", email: "jane@example.com" }, false, { source: "settings" }, [p]);
	assert.equal(writes[0].table, "users");
	assert.equal(writes[0].row.email_opt_in, false);
	assert.deepEqual(heard, [{ type: "newsletter", optIn: false, source: "settings" }]);
});

test("the re-read asks only providers that keep a status, and keeps nothing for someone on no list", async () => {
	const { db, subs } = fakeDb();
	const lister = fakeProvider("list", async () => null, {
		readStatus: async (c) => (c.email === "on@example.com" ? { externalId: "sub_7", status: "active" } : { externalId: null, status: "unknown" }),
	});
	const crm = fakeProvider("crm", async () => null);
	await reconcileMarketingForUser(db, { id: "u1", email: "off@example.com" }, [lister, crm]);
	assert.equal(subs.length, 0);
	await reconcileMarketingForUser(db, { id: "u2", email: "on@example.com" }, [lister, crm]);
	assert.deepEqual(
		subs.map((s) => [s.user_id, s.provider, s.external_id, s.status]),
		[["u2", "list", "sub_7", "active"]],
	);
});

test("HighLevel tags: how a person arrived, and a lifetime licence by its seller", () => {
	assert.deepEqual(highLevelSignUpTags({ type: "signed_up", via: "app-signup", site: "cra", newsletter: false }), [
		"app-signup",
		"site:cra",
		"newsletter:off",
	]);
	assert.equal(highLevelLicenseTag("paypal"), "paypal-activation");
});

test("callers announce events; none reaches BeeHiiv or the HighLevel contact tags directly", () => {
	for (const p of [
		"lib/auth/app.ts",
		"lib/payments/index.ts",
		"integrations/paypal/events.ts",
		"integrations/agentcash/checkout-routes.ts",
		"lib/ghl/referral-lifecycle.ts",
		"app/api/account/newsletter/route.ts",
	]) {
		const src = read(p);
		assert.ok(!/beehiiv/i.test(src.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, "")), `${p} names BeeHiiv`);
		assert.ok(!/addGhlContactTags|removeGhlContactTag|mirrorUserToSharedLocation/.test(src), `${p} tags HighLevel itself`);
	}
	assert.match(read("lib/payments/index.ts"), /\{ type: "paid", planKey: planKeyForProduct\(productId\) \}/);
	// The referral welcome and reminders count as sent only when a provider started them.
	const lifecycle = read("lib/ghl/referral-lifecycle.ts");
	assert.ok(lifecycle.includes('if ((await tell("welcome")).enrolled) {'));
	assert.ok(lifecycle.includes("if (!(await tell(kind)).enrolled) continue;"));
	// The webhook logs to marketing_events under its provider, and the status comes from a re-read.
	const webhook = read("integrations/beehiiv/routes/webhook.ts");
	assert.ok(webhook.includes('supabase.from("marketing_events").insert({\n\t\tprovider: "beehiiv",'));
	assert.ok(webhook.includes("await reconcileMarketingForUser(supabase, user);"));
	const vercel = JSON.parse(read("lib/cron/schedule.json")) as { crons: { path: string }[] };
	assert.ok(vercel.crons.some((c) => c.path === "/api/cron/marketing-reconcile"));
});
