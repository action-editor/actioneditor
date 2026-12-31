import assert from "node:assert/strict";
import test from "node:test";
import {
	buildPrepaidReminderEmail,
	planCoveredAfter,
	type PrepaidReminderRow,
	prepaidReminderDue,
	reminderForPeriodEnd,
	sendPrepaidReminders,
} from "../lib/payments/prepaid-reminder";
import type { PaymentSubscriptionRow } from "../lib/payments/status";
import { STARTER_PRODUCT_ID, TEAM_PRODUCT_ID } from "../lib/plan/grants";
import { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } from "../lib/site/settings";

// Links are built on this install's own address (lib/site/app-origin.ts).
process.env.PUBLIC_APP_URL ||= "https://app.example.com";

const now = new Date("2026-12-01T12:00:00Z");
const inDays = (days: number) => new Date(now.getTime() + days * 86_400_000).toISOString();

const row = (over: Partial<PrepaidReminderRow> = {}): PrepaidReminderRow => ({
	id: "sub-1",
	provider: "agentcash",
	user_id: "user-1",
	product_id: STARTER_PRODUCT_ID,
	provider_plan_id: null,
	status: "active",
	current_period_end: inDays(7),
	started_at: inDays(-23),
	cancelled_at: null,
	auto_renews: false,
	reminder_period_end: null,
	reminder_days: null,
	...over,
});

test("which reminder fits the time left", () => {
	assert.equal(reminderForPeriodEnd(inDays(8), now), null);
	assert.equal(reminderForPeriodEnd(inDays(7), now), 7);
	assert.equal(reminderForPeriodEnd(inDays(3.5), now), 7);
	assert.equal(reminderForPeriodEnd(inDays(3), now), 3);
	assert.equal(reminderForPeriodEnd(inDays(1.5), now), 3);
	assert.equal(reminderForPeriodEnd(inDays(1), now), 0);
	assert.equal(reminderForPeriodEnd(inDays(0.01), now), 0);
	assert.equal(reminderForPeriodEnd(inDays(0), now), null);
	assert.equal(reminderForPeriodEnd(inDays(-1), now), null);
	assert.equal(reminderForPeriodEnd(null, now), null);
	assert.equal(reminderForPeriodEnd("not a date", now), null);
});

test("each reminder goes out once per period, in order", () => {
	const end = inDays(6);
	assert.equal(prepaidReminderDue(row({ current_period_end: end }), now), 7);
	// Sent for this period: not again.
	assert.equal(prepaidReminderDue(row({ current_period_end: end, reminder_period_end: end, reminder_days: 7 }), now), null);
	// The same instant written another way is the same period.
	assert.equal(
		prepaidReminderDue(
			row({ current_period_end: end, reminder_period_end: end.replace("Z", "+00:00"), reminder_days: 7 }),
			now,
		),
		null,
	);
	// Three days out, the 7-day one having gone: the 3-day one is due.
	const soon = inDays(2.5);
	assert.equal(prepaidReminderDue(row({ current_period_end: soon, reminder_period_end: soon, reminder_days: 7 }), now), 3);
	assert.equal(prepaidReminderDue(row({ current_period_end: soon, reminder_period_end: soon, reminder_days: 3 }), now), null);
	// The last day.
	const last = inDays(0.5);
	assert.equal(prepaidReminderDue(row({ current_period_end: last, reminder_period_end: last, reminder_days: 3 }), now), 0);
	assert.equal(prepaidReminderDue(row({ current_period_end: last, reminder_period_end: last, reminder_days: 0 }), now), null);
	// First seen with two days left: only the reminder that fits now.
	assert.equal(prepaidReminderDue(row({ current_period_end: soon }), now), 3);
});

test("paying again ends the reminders for the old period and starts the new one clean", () => {
	const oldEnd = inDays(2);
	// A month added to the end: outside the window.
	assert.equal(prepaidReminderDue(row({ current_period_end: inDays(32), reminder_period_end: oldEnd, reminder_days: 7 }), now), null);
	// A reminder recorded for an earlier period does not count for this one.
	assert.equal(prepaidReminderDue(row({ current_period_end: inDays(6), reminder_period_end: inDays(-25), reminder_days: 0 }), now), 7);
});

test("no reminder for a plan that renews itself, is not active, or has ended", () => {
	assert.equal(prepaidReminderDue(row({ auto_renews: true }), now), null);
	assert.equal(prepaidReminderDue(row({ status: "cancelled" }), now), null);
	assert.equal(prepaidReminderDue(row({ status: "pending" }), now), null);
	assert.equal(prepaidReminderDue(row({ current_period_end: inDays(-0.1) }), now), null);
	assert.equal(prepaidReminderDue(row({ current_period_end: null }), now), null);
});

test("another payment that covers the plan past the end", () => {
	const mine = row({ current_period_end: inDays(3) });
	const other = (over: Partial<PaymentSubscriptionRow>): PaymentSubscriptionRow => ({
		...row({ id: "sub-2", provider: "paypal", auto_renews: true, current_period_end: inDays(20) }),
		...over,
	});
	assert.equal(planCoveredAfter(mine, [mine]), false);
	assert.equal(planCoveredAfter(mine, [mine, other({})]), true);
	// Team holds what the solo plan does; the solo plan does not hold Team.
	assert.equal(planCoveredAfter(mine, [other({ product_id: TEAM_PRODUCT_ID })]), true);
	assert.equal(planCoveredAfter(row({ product_id: TEAM_PRODUCT_ID, current_period_end: inDays(3) }), [other({})]), false);
	// Another prepaid month that ends first, or a cancelled plan that has run out, covers nothing.
	assert.equal(planCoveredAfter(mine, [other({ auto_renews: false, current_period_end: inDays(1) })]), false);
	assert.equal(planCoveredAfter(mine, [other({ status: "cancelled", current_period_end: inDays(2) })]), false);
	assert.equal(planCoveredAfter(mine, [other({ status: "cancelled", current_period_end: inDays(10) })]), true);
	assert.equal(planCoveredAfter(mine, [other({ status: "pending" })]), false);
});

test("the email says when, why, how much and where to pay", () => {
	const base = {
		planName: "Action Editor",
		amount: "20.00",
		methodLabel: "USDC",
		renewUrl: "https://www.actioneditor.com/upgrade?plan=prod_x",
		now,
	};
	const seven = buildPrepaidReminderEmail({ ...base, days: 7, periodEnd: new Date(inDays(7)) });
	assert.equal(seven.subject, "Your Action Editor plan ends in 7 days");
	assert.match(seven.text, /paid through December 8, 2026 at 12:00 UTC/);
	assert.match(seven.text, /You paid with USDC/);
	assert.match(seven.text, /\$20\.00/);
	assert.match(seven.text, /lose no days/);
	assert.ok(seven.text.includes(base.renewUrl));
	assert.ok(seven.html.includes(`href="${base.renewUrl}"`));

	const three = buildPrepaidReminderEmail({ ...base, days: 3, planName: "Team", amount: "97.00", periodEnd: new Date(inDays(3)) });
	assert.equal(three.subject, "Your Action Editor Team plan ends in 3 days");

	// A 7-day reminder that goes out late counts the days really left.
	const late = buildPrepaidReminderEmail({ ...base, days: 7, periodEnd: new Date(inDays(4.2)) });
	assert.equal(late.subject, "Your Action Editor plan ends in 5 days");

	const last = buildPrepaidReminderEmail({ ...base, days: 0, periodEnd: new Date(inDays(0.4)) });
	assert.equal(last.subject, "Your Action Editor plan ends today");
	assert.doesNotMatch(last.text, /lose no days/);

	// A site with a name of its own (/admin → Site) sells its own plan.
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, name: "Brand Videos" });
	try {
		const own = buildPrepaidReminderEmail({ ...base, days: 7, periodEnd: new Date(inDays(7)) });
		assert.equal(own.subject, "Your Brand Videos plan ends in 7 days");
		assert.equal(buildPrepaidReminderEmail({ ...base, days: 3, planName: "Team", periodEnd: new Date(inDays(3)) }).subject, "Your Brand Videos Team plan ends in 3 days");
		assert.doesNotMatch(`${own.text}${own.html}`, /Action Editor/);
	} finally {
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
	}

	// A plan whose monthly billing was stopped (a won dispute): no "pays a month at a time".
	const stopped = buildPrepaidReminderEmail({ ...base, days: 7, methodLabel: "Card", why: "stopped", periodEnd: new Date(inDays(7)) });
	assert.equal(stopped.subject, seven.subject);
	assert.match(stopped.text, /Automatic billing for this plan is off/);
	assert.match(stopped.text, /set up billing again \(\$20\.00 a month\)/);
	assert.doesNotMatch(stopped.text, /You paid with|lose no days/);
	assert.match(stopped.html, />Set up billing again</);
	assert.match(seven.html, />Pay for another month</);

	const escaped = buildPrepaidReminderEmail({ ...base, days: 3, methodLabel: "<b>&", periodEnd: new Date(inDays(3)) });
	assert.ok(escaped.html.includes("&lt;b&gt;&amp;"));
	assert.ok(!escaped.html.includes("<b>&"));
});

// ── The run, against a stand-in for Supabase and Resend ───────────────────────

interface Filter {
	op: "eq" | "gt" | "lte" | "is";
	column: string;
	value: unknown;
}

function fakeSupabase(tables: Record<string, Record<string, unknown>[]>) {
	const updates: { table: string; values: Record<string, unknown>; id: unknown }[] = [];
	const matches = (record: Record<string, unknown>, filters: Filter[]) =>
		filters.every((f) => {
			const v = record[f.column];
			if (f.op === "eq") return v === f.value;
			if (f.op === "is") return (v ?? null) === f.value;
			if (v === null || v === undefined) return false;
			const a = new Date(v as string).getTime();
			const b = new Date(f.value as string).getTime();
			return f.op === "gt" ? a > b : a <= b;
		});
	const from = (table: string) => {
		const filters: Filter[] = [];
		let pending: Record<string, unknown> | null = null;
		const rows = () => (tables[table] ?? []).filter((r) => matches(r, filters));
		const where = (op: Filter["op"], column: string, value: unknown) => {
			filters.push({ op, column, value });
			return query;
		};
		const query = {
			select: () => query,
			order: () => query,
			limit: () => query,
			eq: (column: string, value: unknown) => where("eq", column, value),
			gt: (column: string, value: unknown) => where("gt", column, value),
			lte: (column: string, value: unknown) => where("lte", column, value),
			is: (column: string, value: unknown) => where("is", column, value),
			update: (values: Record<string, unknown>) => {
				pending = values;
				return query;
			},
			maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
			// biome-ignore lint/suspicious/noThenProperty: stands in for Supabase's awaitable query builder.
			then: (resolve: (value: { data: unknown; error: null }) => void) => {
				if (pending) {
					for (const r of rows()) {
						Object.assign(r, pending);
						updates.push({ table, values: pending, id: r.id });
					}
					resolve({ data: null, error: null });
				} else resolve({ data: rows(), error: null });
			},
		};
		return query;
	};
	return { client: { from } as never, updates };
}

// Action Editor and Team are no longer sold (2026-12-11, lib/payments/catalog.ts CATALOG is empty), so a
// prepaid month of either is never asked to be paid again: it simply ends. The two runs below check that.
test("the run asks nobody to pay again for a plan no longer on sale, and records nothing", async () => {
	const saved = { fetch: globalThis.fetch, key: process.env.RESEND_API_KEY, from: process.env.AUTH_EMAIL_FROM };
	process.env.RESEND_API_KEY = "test-key";
	process.env.AUTH_EMAIL_FROM = "hello@example.com";
	const sent: { to: string[]; subject: string; key: string | undefined }[] = [];
	globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body)) as { to: string[]; subject: string };
		sent.push({ to: body.to, subject: body.subject, key: (init?.headers as Record<string, string>)["Idempotency-Key"] });
		return new Response("{}", { status: 200 });
	}) as typeof fetch;

	try {
		const due = row({ id: "due", user_id: "u-due", current_period_end: inDays(6.5) });
		const lastDay = row({ id: "last", user_id: "u-last", current_period_end: inDays(0.5), reminder_period_end: inDays(0.5), reminder_days: 3 });
		const done = row({ id: "done", user_id: "u-done", current_period_end: inDays(5), reminder_period_end: inDays(5), reminder_days: 7 });
		const covered = row({ id: "covered", user_id: "u-covered", current_period_end: inDays(2) });
		const coveredBy = row({ id: "paypal", user_id: "u-covered", provider: "paypal", auto_renews: true, current_period_end: inDays(25) });
		const noEmail = row({ id: "noemail", user_id: "u-noemail", current_period_end: inDays(2) });
		const later = row({ id: "later", user_id: "u-later", current_period_end: inDays(20) });
		const { client, updates } = fakeSupabase({
			payment_subscriptions: [due, lastDay, done, covered, coveredBy, noEmail, later] as never,
			users: [
				{ id: "u-due", email: "Due@Example.com" },
				{ id: "u-last", email: "last@example.com" },
				{ id: "u-done", email: "done@example.com" },
				{ id: "u-covered", email: "covered@example.com" },
				{ id: "u-noemail", email: "u-noemail@no-email.invalid" },
			],
			lifetime_licenses: [],
		});

		const first = await sendPrepaidReminders(client, { now });
		assert.deepEqual(first, { emailOff: false, ending: 5, sent: 0, skipped: 5, failed: 0 });
		assert.deepEqual(sent, []);
		assert.deepEqual(updates, []);

		const second = await sendPrepaidReminders(client, { now });
		assert.deepEqual(second, { emailOff: false, ending: 5, sent: 0, skipped: 5, failed: 0 });
		assert.equal(sent.length, 0);
	} finally {
		globalThis.fetch = saved.fetch;
		if (saved.key === undefined) delete process.env.RESEND_API_KEY;
		else process.env.RESEND_API_KEY = saved.key;
		if (saved.from === undefined) delete process.env.AUTH_EMAIL_FROM;
		else process.env.AUTH_EMAIL_FROM = saved.from;
	}
});

test("a plan no longer on sale is skipped before any send, so nothing fails or is recorded", async () => {
	const saved = { fetch: globalThis.fetch, key: process.env.RESEND_API_KEY, from: process.env.AUTH_EMAIL_FROM };
	process.env.RESEND_API_KEY = "test-key";
	process.env.AUTH_EMAIL_FROM = "hello@example.com";
	globalThis.fetch = (async () => new Response("{}", { status: 500 })) as typeof fetch;
	try {
		const { client, updates } = fakeSupabase({
			payment_subscriptions: [row({ current_period_end: inDays(2) })] as never,
			users: [{ id: "user-1", email: "a@example.com" }],
			lifetime_licenses: [],
		});
		assert.deepEqual(await sendPrepaidReminders(client, { now }), { emailOff: false, ending: 1, sent: 0, skipped: 1, failed: 0 });
		assert.equal(updates.length, 0);
	} finally {
		globalThis.fetch = saved.fetch;
		if (saved.key === undefined) delete process.env.RESEND_API_KEY;
		else process.env.RESEND_API_KEY = saved.key;
		if (saved.from === undefined) delete process.env.AUTH_EMAIL_FROM;
		else process.env.AUTH_EMAIL_FROM = saved.from;
	}
});

test("where the app sends no email, the run does nothing and says so", async () => {
	const saved = { fetch: globalThis.fetch, key: process.env.RESEND_API_KEY, from: process.env.AUTH_EMAIL_FROM, pick: process.env.EMAIL_TRANSPORT };
	let fetched = 0;
	globalThis.fetch = (async () => {
		fetched++;
		return new Response("{}", { status: 200 });
	}) as typeof fetch;
	// A client that fails on any read: the quiet run must not touch it.
	const untouched = {
		from: () => {
			throw new Error("the database was read");
		},
	} as never;
	const off = { emailOff: true, ending: 0, sent: 0, skipped: 0, failed: 0 };
	try {
		// No transport set up.
		delete process.env.RESEND_API_KEY;
		delete process.env.EMAIL_TRANSPORT;
		process.env.AUTH_EMAIL_FROM = "hello@example.com";
		assert.deepEqual(await sendPrepaidReminders(untouched, { now }), off);
		// A transport, but no sender address.
		process.env.RESEND_API_KEY = "test-key";
		delete process.env.AUTH_EMAIL_FROM;
		assert.deepEqual(await sendPrepaidReminders(untouched, { now }), off);
		// Switched off by name.
		process.env.AUTH_EMAIL_FROM = "hello@example.com";
		process.env.EMAIL_TRANSPORT = "none";
		assert.deepEqual(await sendPrepaidReminders(untouched, { now }), off);
		assert.equal(fetched, 0);
	} finally {
		globalThis.fetch = saved.fetch;
		for (const [name, value] of [
			["RESEND_API_KEY", saved.key],
			["AUTH_EMAIL_FROM", saved.from],
			["EMAIL_TRANSPORT", saved.pick],
		] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});
