/**
 * /admin → Paid workflow runs (integrations/highlevel-workflows/paid-admin.ts and its route): the site's
 * owner alone sees and changes what paid runs need, is told what is missing in the order to put it right,
 * and never gets a key back. The page itself, and the public page with the prices, are rendered to HTML, and
 * the page is worked in on its routes: what a save sends, what is said about it, and where the focus goes.
 *
 * The database is in memory, and Claude and Clore are played: no network.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { before, beforeEach, type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "use-intl";
import { GET, PUT } from "../app/api/highlevel-workflows/paid-admin/route";
import { PUT as PUT_SETTINGS } from "../app/api/site/settings/route";
import { actionNeeds } from "../integrations/highlevel-workflows/backends";
import { LANGUAGE_CHOICES } from "../integrations/highlevel-workflows/catalog";
import { RENTED_LATE_MS } from "../integrations/highlevel-workflows/house";
import { NARRATION_CHARACTERS } from "../integrations/highlevel-workflows/logic";
import manifest from "../integrations/highlevel-workflows/manifest";
import { PAID_LIMITS, paidOffer, paidParts, paidQuote, spendMonthOf } from "../integrations/highlevel-workflows/paid";
import { type PaidAdminView, type PaidChargeView, savePaidAdmin } from "../integrations/highlevel-workflows/paid-admin";
import { listPaidRuns } from "../integrations/highlevel-workflows/paid-store";
import { GROW_AFTER_MS, POOL_JOB_WAIT_MS, SHRINK_AFTER_MS } from "../integrations/highlevel-workflows/pool";
import { LOCALES } from "../lib/i18n/locales";
import { DEFAULT_MODEL_DETAIL, workflowBilledTo } from "../lib/llm/own-keys/workflow-models";
import type { PaidWayState } from "../lib/site/paid-runs";
import { seal } from "../lib/credentials/seal";
import { PAID_ACCOUNTS_MAX, type PaidAccounts } from "../lib/site/paid-accounts";
import { OTHER_WAYS, PAID_WAYS } from "../lib/site/paid-ways";
import { parseSiteSetting, SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } from "../lib/site/settings";
import { type AiSteps, WRITTEN_STEPS, workflowPriceLines, workflowRunPrices } from "../lib/site/workflow-price-table";
import { priceEnds, type WorkflowPrices, workflowUsd } from "../lib/site/workflow-paid";
import { proxy } from "../proxy";
import { browserBundleAlias } from "../scripts/browser-bundle-alias.mjs";
import { loadWorkflowPrices, WorkflowPricesScreen } from "../src/screens/workflow-prices";
import { AppRequest } from "../src/web/http";
import { mount } from "./helpers/dom";
import { fakeRest } from "./helpers/fake-rest";
import { fakeTables } from "./helpers/fake-tables";
import { playPaidRuns } from "./helpers/paid-runs-db";
import { callRoute, TEST_SUPABASE_URL } from "./helpers/route-call";

type Row = Record<string, unknown>;

const ROUTE = "/api/highlevel-workflows/paid-admin";
const OWNER = "the-owner";
const STRANGER = "somebody-else";
const CLAUDE_KEY = "sk-ant-api03-a-key-of-this-site-wxyz";
/** Of another Claude account, which has other models. */
const OTHER_CLAUDE_KEY = "sk-ant-api03-a-key-of-another-account";
const CLORE_KEY = "a-clore-key-of-this-site-1234";
const METER = { id: "meter-1234567", minMicros: 10_000, maxMicros: 5_000_000 };
const PRICES: WorkflowPrices = { render: 100_000, pipeline: 150_000, transcribe: 200_000, voice: 50_000, copyMachine: 60_000, copyAi: 40_000, clipsMachine: 300_000, clipsAi: 700_000, translateAi: 20_000 };
/** An AI account writes all that is written. Unless that is set, this site's own models do. */
const ACCOUNT = { workflowPaidAiSteps: [...WRITTEN_STEPS] };
const RUN = "11111111-1111-4111-8111-111111111111";
/** Made up: what taking a payment over x402 needs. */
const X402_KEYS = { EVM_PAYEE_ADDRESS: "0x2222222222222222222222222222222222222222", CDP_API_KEY_ID: "a-key-id-for-tests", CDP_API_KEY_SECRET: "a-key-secret-for-tests" };
const WALLET = "0x3333333333333333333333333333333333333333";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

beforeEach(() => {
	process.env.PUBLIC_SUPABASE_URL = TEST_SUPABASE_URL;
	process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key-for-tests";
	process.env.GHL_SHARED_SECRET = "shared-secret-for-tests";
	process.env.ADMIN_EMAILS = "owner@example.com";
	process.env.PUBLIC_APP_URL = "https://app.test";
	process.env.WORKER_TOKEN_SECRET = "worker-secret-for-tests";
	for (const name of ["SETUP_TOKEN", "GHL_CLIENT_ID", "GHL_WORKFLOW_ACTION_SECRET", ...Object.keys(X402_KEYS)]) delete process.env[name];
	setSiteSettingsSnapshot(SITE_SETTING_DEFAULTS);
});

/**
 * A site: its tables, its saved settings, what the two providers were asked, and what its page sent. `older`: its
 * database has no tables for workflow runs. `oneAccount`: it has them as they were before prices by the minute and
 * several accounts, and `noRunPrice` as they were before a workflow run itself had a price. `trouble`: which requests to
 * the database fail from now on.
 */
function site(over: { settings?: Row; tables?: Record<string, Row[]>; older?: boolean; oneAccount?: boolean; noRunPrice?: boolean } = {}) {
	const db = fakeTables({
		users: [
			{ id: OWNER, email: "owner@example.com" },
			{ id: STRANGER, email: "somebody@example.com" },
		],
		ghl_locations: [{ location_id: "loc1", location_name: "North Dental" }],
		ghl_workflow_backends: [],
		paid_runs: [],
		worker_instances: [],
		site_settings: Object.entries(over.settings ?? {}).map(([key, value]) => ({ key, value })),
		...over.tables,
	});
	if (!over.older) playPaidRuns(db);
	const asked: string[] = [];
	const sent: unknown[] = [];
	const state = { trouble: (_table: string, _method: string) => false, claudeIsBusy: false };
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		// The page's own calls go to the routes. One that breaks is answered as the site's server does.
		if (typeof input === "string" && input.startsWith("/api/")) {
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			if (body) sent.push(body);
			const route = input.startsWith("/api/site/settings") ? PUT_SETTINGS : body ? PUT : GET;
			const { status, json } = await callRoute(route, input, { userId: OWNER, method: init?.method, body }).catch(() => ({ status: 500, json: {} }));
			return Response.json(json, { status });
		}
		const request = new Request(input, init);
		const url = new URL(request.url);
		const table = url.pathname.split("/").at(-1) ?? "";
		if (url.origin === TEST_SUPABASE_URL) {
			if (state.trouble(table, request.method)) return Response.json({ message: "the database is busy" }, { status: 400 });
			// Two reads whose filters fake-rest does not know.
			if (request.method === "GET" && (table === "site_settings" || table === "worker_instances")) return Response.json(db.tables[table]);
			if (over.older && (table === "paid_runs" || table.startsWith("ghl_workflow_"))) return Response.json({ code: "PGRST205", message: `Could not find the table ${table}` }, { status: 404 });
			if (over.oneAccount && table === "paid_account_load") return Response.json({ code: "PGRST202", message: "Could not find the function public.paid_account_load" }, { status: 404 });
			if (over.oneAccount && table === "paid_runs" && /minute_micros|machine_on/.test(url.search)) return Response.json({ code: "42703", message: "column paid_runs.minute_micros does not exist" }, { status: 400 });
			if (over.noRunPrice && table === "paid_runs" && /fee_micros/.test(url.search)) return Response.json({ code: "42703", message: "column paid_runs.fee_micros does not exist" }, { status: 400 });
			if (table === "provider_usage") {
				// However many are asked for, a database answers 1,000 rows at most.
				const [from, limit] = ["offset", "limit"].map((name) => Number(url.searchParams.get(name) ?? 0));
				return Response.json(db.tables[table].slice(from, from + Math.min(limit, 1_000)));
			}
			return fakeRest(db, request);
		}
		asked.push(url.host);
		if (url.host === "api.anthropic.com") {
			const key = request.headers.get("x-api-key");
			if (key !== CLAUDE_KEY && key !== OTHER_CLAUDE_KEY) return Response.json({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, { status: 401 });
			if (state.claudeIsBusy) return Response.json({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, { status: 529 });
			const models = [{ id: "claude-opus-9", type: "model", display_name: "Claude Opus 9" }, { id: "claude-haiku-9", type: "model", display_name: "Claude Haiku 9" }];
			return Response.json({ data: key === CLAUDE_KEY ? models : models.slice(0, 1), has_more: false });
		}
		assert.equal(url.host, "api.clore.ai");
		return Response.json({ code: request.headers.get("auth") === CLORE_KEY ? 0 : 3, wallets: [] });
	}) as typeof fetch;
	return { db, asked, sent, state, house: () => db.tables.ghl_workflow_backends as Array<Row & { details: Record<string, string> }> };
}

const get = (userId: string | undefined = OWNER, query = "") => callRoute(GET, ROUTE + query, { userId });
const put = (body: unknown, userId: string | undefined = OWNER) => callRoute(PUT, ROUTE, { userId, method: "PUT", body });
const viewOf = async (over?: Parameters<typeof site>[0]) => {
	site(over);
	return (await get()).json as unknown as PaidAdminView;
};
/** The error of a change that is refused, which leaves the view out. */
const refused = async (body: unknown) => {
	const { status, json } = await put(body);
	assert.deepEqual([status, Object.keys(json)], [400, ["error"]], JSON.stringify(json));
	return String(json.error);
};

const charge = (over: Row = {}): Row => ({
	id: RUN, way: "highlevel", payer: null, company_id: "co1", location_id: "loc1", user_id: "u1", action: "render_template", machine: true, ai: false, job_id: "j1", call_key: null, unit_micros: 100_000, units: 1, fee_micros: 0,
	status: "charged", ran: true, attempts: 1, next_try_at: null, sent_at: null, meter_id: METER.id, charge_id: "ch1", error: null, created_at: "2026-12-29T10:00:00.000Z", ...over,
});
/** A run bought over x402. */
const bought = (over: Row = {}): Row => charge({ id: "33333333-3333-4333-8333-333333333333", way: "x402", payer: WALLET, company_id: null, location_id: null, user_id: null, action: "translate", machine: false, ai: true, job_id: null, unit_micros: 50_000, units: 2, meter_id: null, charge_id: "0xfeed", ...over });
const connection = (provider: string, over: Row = {}): Row => ({ company_id: "house", location_id: null, key_id: "", key_name: null, provider, secret_sealed: "sealed-text", account_name: null, hint: "…wxyz", status: "ok", message: null, details: {}, updated_at: "2026-12-29T09:00:00.000Z", ...over });
/** One whose payment nobody knows the end of. */
const unclear = (over: Row = {}) => bought({ status: "sending", charge_id: null, sent_at: "2026-12-29T10:00:05.000Z", error: "The payment service did not say whether the payment was made: timeout", ...over });
const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
/** So many runs over x402, an hour ago, that brought nothing in: no more are started for anybody. */
const lost = (many = 20) => Array.from({ length: many }, (_, n) => bought({ id: `33333333-3333-4333-8333-${String(n).padStart(12, "0")}`, status: "released", ran: true, charge_id: null, created_at: ago(1), updated_at: ago(1) }));
/** A site that sells translations over x402, and an AI key that works for them. */
const SELLS = { ...ACCOUNT, workflowPaidPrices: PRICES, workflowPaidWays: { x402: { translate: null } } };
const CLAUDE = connection("anthropic", { details: { [DEFAULT_MODEL_DETAIL]: "claude-haiku-9" } });

// ── Who may ask ─────────────────────────────────────────────────────────────

test("only the site's owner is answered: everyone else learns nothing and changes nothing", async () => {
	const { house, db } = site({ settings: { workflowPaid: true }, tables: { ghl_workflow_backends: [connection("clore")], paid_runs: [charge()] } });
	const change = { backend: { provider: "clore", values: null } };
	for (const [userId, status, error] of [["nobody", 401, "Unauthorized"], [STRANGER, 403, "Only the site's owner can do that."]] as const) {
		for (const answer of [await get(userId), await get(userId, "?models=anthropic"), await put(change, userId)]) assert.deepEqual([answer.status, answer.json], [status, { error }], userId);
	}
	assert.equal((await callRoute(GET, ROUTE, {})).status, 401);
	assert.equal((await callRoute(PUT, ROUTE, { method: "PUT", body: { charge: { id: RUN, do: "cancel" } } })).status, 401);
	assert.deepEqual([house().length, db.tables.paid_runs[0].status], [1, "charged"]);
	assert.equal((await get()).status, 200);
	// On a site with a setup token the owner has to be signed in at /admin too.
	process.env.SETUP_TOKEN = "a-setup-token-long-enough-for-tests";
	const { status, json } = await get();
	assert.deepEqual([status, json.code, "house" in json], [403, "admin_sign_in", false]);
});

// ── What is there, and what is missing ──────────────────────────────────────

test("what is missing is said in the order it is to be put right, and goes away one by one", async () => {
	assert.deepEqual((await viewOf({ older: true })).missing, ["database", "secret", "app", "prices", "meter", "machine"]);
	assert.deepEqual((await viewOf({ oneAccount: true })).missing, ["database", "secret", "app", "prices", "meter", "machine"], "it knows paid runs, and not yet several accounts");
	assert.deepEqual((await viewOf({ noRunPrice: true })).missing, ["database", "secret", "app", "prices", "meter", "machine"], "it knows those, and not yet a price for the workflow run itself");
	assert.deepEqual((await viewOf()).missing, ["secret", "app", "prices", "meter", "machine"]);
	process.env.GHL_WORKFLOW_ACTION_SECRET = "workflow-secret-for-tests";
	const noApp = await viewOf();
	assert.deepEqual([noApp.missing, noApp.configured, noApp.appId], [["app", "prices", "meter", "machine"], true, null]);
	process.env.GHL_CLIENT_ID = "app123-client";
	assert.equal((await viewOf()).appId, "app123");
	// A price that no step can use is none: this site's AI writes captions only on this site's machine.
	assert.deepEqual((await viewOf({ settings: { workflowPaidPrices: { copyAi: 40_000 } } })).missing, ["prices", "meter", "machine"]);
	assert.deepEqual((await viewOf({ settings: { workflowPaidPrices: PRICES } })).missing, ["meter", "machine"]);
	const set = { workflowPaidPrices: PRICES, workflowPaidMeter: METER };
	assert.deepEqual((await viewOf({ settings: set })).missing, ["machine"]);
	// The meter of one step is enough when that step has a price; while there is no price, any meter will do.
	const voiceOnly = { workflowPaidMeters: { voice: METER } };
	assert.deepEqual((await viewOf({ settings: { ...voiceOnly, workflowPaidPrices: PRICES } })).missing, ["machine"]);
	assert.deepEqual((await viewOf({ settings: { ...voiceOnly, workflowPaidPrices: { render: 100_000 } } })).missing, ["meter", "machine"]);
	assert.deepEqual((await viewOf({ settings: voiceOnly })).missing, ["prices", "machine"]);
	// An AI key alone is not a machine, and one that does not work is not one either.
	const claude = connection("anthropic", { details: { [DEFAULT_MODEL_DETAIL]: "claude-haiku-9" } });
	assert.deepEqual((await viewOf({ settings: set, tables: { ghl_workflow_backends: [claude] } })).missing, ["machine"]);
	assert.deepEqual((await viewOf({ settings: set, tables: { ghl_workflow_backends: [connection("clore", { status: "needs_reconnect" })] } })).missing, ["machine"]);
	for (const provider of ["clore", "huggingface"]) assert.deepEqual((await viewOf({ settings: set, tables: { ghl_workflow_backends: [connection(provider)] } })).missing, [], provider);
});

test("a machine that could not call this site or sign in to it counts as missing, with the reason, and its key is refused before anybody is asked", async () => {
	const saved = { settings: { workflowPaidPrices: PRICES, workflowPaidMeter: METER }, tables: { ghl_workflow_backends: [connection("clore")] } };
	process.env.GHL_WORKFLOW_ACTION_SECRET = "workflow-secret-for-tests";
	process.env.GHL_CLIENT_ID = "app123-client";
	assert.deepEqual((await viewOf(saved)).missing, []);
	delete process.env.WORKER_TOKEN_SECRET;
	assert.deepEqual((await viewOf(saved)).missing, ["workerSecret"]);
	// An address that is not https is none a machine is sent to.
	process.env.PUBLIC_APP_URL = "http://app.test";
	assert.deepEqual((await viewOf(saved)).missing, ["address", "workerSecret"]);
	const { house, asked } = site(saved);
	const reason =
		"The key was not saved. No machine can work for this site until its owner sets PUBLIC_APP_URL (the site's public https address) and WORKER_TOKEN_SECRET (a long random string).";
	assert.equal(await refused({ backend: { provider: "clore", values: { apiKey: CLORE_KEY } } }), reason);
	assert.equal(await refused({ backend: { provider: "huggingface", values: { token: "hf_a_token_of_this_site_123456" } } }), reason);
	assert.deepEqual([asked, house().length, house()[0].secret_sealed], [[], 1, "sealed-text"], "the provider was not asked, and the key that is there stays");
	// An AI key needs no machine, and what is connected can still be taken away.
	assert.equal((await put({ backend: { provider: "anthropic", values: { apiKey: CLAUDE_KEY } } })).status, 200);
	assert.equal((await put({ backend: { provider: "anthropic", values: null } })).status, 200);
	// The address saved in /admin → Site is one too.
	process.env.WORKER_TOKEN_SECRET = "worker-secret-for-tests";
	assert.deepEqual((await viewOf({ ...saved, settings: { ...saved.settings, address: "https://video.example.com" } })).missing, []);
});

test("the view: the settings as they are saved now, this site's own connections without a key, and the runs, newest first", async () => {
	site({
		settings: { workflowPaid: true, workflowPaidMeter: METER, workflowPaidMeters: { voice: { ...METER, id: "meter-voice-1" } }, workflowPaidPrices: PRICES, workflowPaidUnpaidMicros: 7_000_000 },
		tables: {
			ghl_workflow_backends: [
				connection("clore", { details: { keep: "1", max: "3", linkHash: "a-hash" } }),
				// An agency's own connection is not this site's.
				connection("huggingface", { company_id: "co1", hint: "…abcd" }),
			],
			paid_runs: [
				charge(),
				charge({ id: "22222222-2222-4222-8222-222222222222", action: "translate", machine: false, ai: true, unit_micros: "20000", units: 3, status: "owed", error: "HighLevel answered 400: Wallet is empty", charge_id: null, location_id: "loc2", created_at: "2026-12-29T11:00:00.000Z", next_try_at: "2026-12-29T12:00:00.000Z" }),
			],
		},
	});
	const { status, json } = await get();
	const v = json as unknown as PaidAdminView;
	assert.equal(status, 200);
	assert.deepEqual([v.on, v.meter, v.meters?.voice?.id, v.prices, v.unpaidMicros, v.pricesUrl], [true, METER, "meter-voice-1", PRICES, 7_000_000, "https://app.test/ext/workflow-prices"]);
	assert.deepEqual(v.house.map((b) => [b.provider, b.hint, b.status, b.details]), [["clore", "…wxyz", "ok", { keep: "1", max: "3" }]]);
	assert.doesNotMatch(JSON.stringify(json), /sealed|a-hash/);
	assert.deepEqual(
		v.charges.map((c) => [c.actionName, c.locationName, c.locationId, c.micros, c.units, c.status, c.error, c.nextTryAt]),
		[
			["Translate text", null, "loc2", 60_000, 3, "owed", "HighLevel answered 400: Wallet is empty", "2026-12-29T12:00:00.000Z"],
			["Render a template", "North Dental", "loc1", 100_000, 1, "charged", null, null],
		],
	);
	assert.deepEqual(Object.keys(v.charges[0]), ["id", "createdAt", "way", "payer", "companyId", "locationId", "locationName", "action", "actionName", "wholeRun", "machine", "ai", "micros", "units", "feeMicros", "minuteMicros", "seconds", "status", "ran", "error", "chargeId", "jobId", "nextTryAt"]);
	assert.deepEqual([v.charges[1].minuteMicros, v.charges[1].seconds], [null, null]);
});

test("the view: a run priced by the minute with that price and how long its machine worked, and the dearest a run can cost", async () => {
	const prices: WorkflowPrices = { render: { minute: 100_000, least: 50_000, most: 60_000_000 }, translateAi: 20_000 };
	// As a database answers: whole numbers of 8 bytes as text or as numbers, by its version.
	const v = await viewOf({ settings: { workflowPaidPrices: prices }, tables: { paid_runs: [charge({ unit_micros: "160000", minute_micros: "100000", least_micros: "50000", seconds: 92.4 })] } });
	assert.deepEqual([v.charges[0].micros, v.charges[0].minuteMicros, v.charges[0].seconds, v.dearestMicros], [160_000, 100_000, 92.4, 60_000_000]);
	assert.match(words(page(v)), /A run can cost \$60\.00, but one agency may have only \$50\.00 started and not paid\./);
});

test("the view and the page say when the machines there are have reached their monthly cap", async () => {
	const spend = { spendUsd: "10.4", spendMonth: spendMonthOf(Date.now()) };
	const capped = connection("clore", { details: { cap: "10", ...spend } });
	const says = async (...rows: Row[]) => {
		const view = await viewOf({ settings: { workflowPaid: true, workflowPaidPrices: PRICES, workflowPaidMeter: METER }, tables: { ghl_workflow_backends: rows } });
		return [view.machinesCapped, words(page(view)).includes("Every machine account has reached its limit for the month, so a step that needs a machine takes the Limit reached branch.")];
	};
	assert.deepEqual(await says(capped), [true, true]);
	assert.deepEqual(await says(connection("clore", { details: { cap: "11", ...spend } })), [false, false]);
	assert.deepEqual(await says(connection("clore", { details: { cap: "10", ...spend, spendMonth: "2026-01" } })), [false, false], "last month's");
	// Hugging Face takes the runs that Clore does not.
	assert.deepEqual(await says(capped, connection("huggingface")), [false, false]);
	assert.deepEqual(await says(capped, connection("huggingface", { status: "needs_reconnect" })), [true, true]);
	assert.deepEqual(await says(), [false, false], "what is missing is said already");
	// So many runs a month: one that was let go before anything ran is none of them.
	const limited = async (runs: number, workflowPaidAccounts: PaidAccounts) => {
		const done = Array.from({ length: runs }, (_, n) => charge({ id: `44444444-4444-4444-8444-${String(n).padStart(12, "0")}`, machine_on: "clore", created_at: new Date().toISOString() }));
		const nothing = charge({ status: "released", ran: false, machine_on: "clore", created_at: new Date().toISOString() });
		return (await viewOf({ settings: { workflowPaidAccounts }, tables: { ghl_workflow_backends: [connection("clore")], paid_runs: [...done, nothing] } })).machinesCapped;
	};
	assert.deepEqual([await limited(2, { rules: { clore: { runs: 3 } } }), await limited(3, { rules: { clore: { runs: 3 } } }), await limited(3, { rules: { huggingface: { runs: 1 } } })], [false, true, false]);
	assert.equal(await limited(0, { rules: { clore: { off: true } } }), false, "one that is switched off is no limit: a machine is missing");
});

test("a run that costs more than one agency may have started and not paid is said before a step meets it", async () => {
	const says = async (prices: WorkflowPrices, workflowPaidUnpaidMicros: number) => {
		const view = await viewOf({ settings: { ...ACCOUNT, workflowPaidPrices: prices, workflowPaidUnpaidMicros } });
		return [view.dearestMicros, words(page(view)).match(/A run can cost [^:]*? Such a run is always refused\./)?.[0] ?? null];
	};
	// The clip ideas on the machine with the AI: 0.30 and 0.70.
	assert.deepEqual(await says(PRICES, 1_000_000), [1_000_000, null]);
	assert.deepEqual(await says(PRICES, 999_999), [1_000_000, "A run can cost $1.00, but one agency may have only $0.999999 started and not paid. Such a run is always refused."]);
	// A translation costs its price for each language, and a step can name them all.
	const all = 20_000 * LANGUAGE_CHOICES.length;
	assert.deepEqual(await says({ translateAi: 20_000 }, all), [all, null]);
	assert.deepEqual(await says({ translateAi: 20_000 }, all - 1), [all, `A run can cost ${workflowUsd(all)} (a translation into every language), but one agency may have only ${workflowUsd(all - 1)} started and not paid. Such a run is always refused.`]);
	assert.deepEqual(await says({}, 1), [0, null]);
	// This site's own models: what a machine of its costs is the whole price.
	const own = await viewOf({ settings: { workflowPaidPrices: { ...PRICES, clipsMachine: 100_000, translateMachine: 30_000 } } });
	assert.deepEqual([own.aiSteps, own.dearestMicros], [[], 30_000 * LANGUAGE_CHOICES.length]);
	// By the minute all languages are one run, with one highest price.
	const timed = await viewOf({ settings: { workflowPaidPrices: { translateMachine: { minute: 20_000, least: 20_000, most: 1_000_000 } } } });
	assert.equal(timed.dearestMicros, 1_000_000);
});

test("what an AI key was used for is added up past the 1,000 rows a database answers at once, and says when that is not all", async () => {
	const used = async (rows: number) => {
		const billed_to = workflowBilledTo("company", "house");
		const provider_usage = Array.from({ length: rows }, (_, id) => ({ id, billed_to, provider: "anthropic", input_units: 100, output_units: 10 }));
		const view = await viewOf({ tables: { ghl_workflow_backends: [connection("anthropic")], provider_usage } });
		return [view.house[0].usage, words(page(view)).match(/In the last 30 days: [^.]*/)?.[0]];
	};
	assert.deepEqual(await used(999), [{ calls: 999, inputTokens: 99_900, outputTokens: 9_990 }, "In the last 30 days: 999 questions, 99,900 tokens read, 9,990 written"]);
	assert.deepEqual(await used(2_500), [{ calls: 2_500, inputTokens: 250_000, outputTokens: 25_000 }, "In the last 30 days: 2,500 questions, 250,000 tokens read, 25,000 written"]);
	assert.deepEqual(await used(20_050), [{ calls: 20_000, inputTokens: 2_000_000, outputTokens: 200_000, atLeast: true }, "In the last 30 days: at least 20,000 questions, 2,000,000 tokens read, 200,000 written"]);
});

// ── Changes ─────────────────────────────────────────────────────────────────

test("an AI key: checked before it is kept, offered only once its model is picked, and replaced without losing it", async () => {
	const { house, asked, state } = site();
	const connect = (apiKey: string) => ({ backend: { provider: "anthropic", values: { apiKey } } });
	assert.match(await refused(connect("not a key")), /does not look like a Claude \(Anthropic\) key/);
	assert.match(await refused(connect("sk-ant-another-key-that-is-wrong")), /Claude \(Anthropic\) did not accept that key/);
	assert.equal(house().length, 0);

	const { status, json } = await put(connect(CLAUDE_KEY));
	const [row] = (json as unknown as PaidAdminView).house;
	// No model until the owner picks one: what a run costs this site is the model's price.
	assert.deepEqual([status, row.provider, row.hint, row.status, row.details], [200, "anthropic", "…wxyz", "ok", {}]);
	assert.deepEqual([house()[0].company_id, house()[0].set_by, asked.at(-1)], ["house", OWNER, "api.anthropic.com"]);
	assert.doesNotMatch(JSON.stringify([json, house()]), new RegExp(CLAUDE_KEY));

	assert.deepEqual((await get(OWNER, "?models=anthropic")).json, { models: [{ id: "claude-opus-9", label: "Claude Opus 9" }, { id: "claude-haiku-9", label: "Claude Haiku 9" }] });
	assert.deepEqual([(await get(OWNER, "?models=clore")).status, (await get(OWNER, "?models=openai")).status], [400, 400]);

	const pick = (model: unknown, provider = "anthropic") => ({ model: { provider, model } });
	assert.match(await refused(pick("claude-opus-8")), /cannot use that model/);
	assert.match(await refused(pick("no such name!")), /not a model name/);
	assert.match(await refused(pick("claude-opus-9", "clore")), /Only AI keys/);
	assert.match(await refused(pick("gpt-9", "openai")), /.+/);
	const picked = (await put(pick("claude-haiku-9"))).json as unknown as PaidAdminView;
	assert.equal(picked.house[0].details[DEFAULT_MODEL_DETAIL], "claude-haiku-9");
	const replaced = (await put(connect(CLAUDE_KEY))).json as unknown as PaidAdminView;
	assert.equal(replaced.house[0].details[DEFAULT_MODEL_DETAIL], "claude-haiku-9", "a new key keeps the model");
	// Another account's key: a model it cannot use is not kept, unless nobody can say now what it can use.
	state.claudeIsBusy = true;
	assert.deepEqual([((await put(connect(OTHER_CLAUDE_KEY))).json as unknown as PaidAdminView).house[0].details, house()[0].status], [{ [DEFAULT_MODEL_DETAIL]: "claude-haiku-9" }, "unchecked"]);
	state.claudeIsBusy = false;
	assert.deepEqual([((await put(connect(OTHER_CLAUDE_KEY))).json as unknown as PaidAdminView).house[0].details, house()[0].status], [{}, "ok"]);
	assert.deepEqual(((await put(pick("claude-opus-9"))).json as unknown as PaidAdminView).house[0].details, { [DEFAULT_MODEL_DETAIL]: "claude-opus-9" });
	assert.deepEqual(((await put(pick(null))).json as unknown as PaidAdminView).house[0].details, {});

	const gone = await put({ backend: { provider: "anthropic", values: null } });
	assert.deepEqual([gone.status, (gone.json as unknown as PaidAdminView).house, house().length], [200, [], 0]);
});

test("machines: Clore with its sizes, never SaladCloud or another site, and an agency's own row is left alone", async () => {
	const { house } = site({ tables: { ghl_workflow_backends: [connection("clore", { company_id: "co1", details: { keep: "4", max: "9" } })] } });
	const own = () => house().filter((r) => r.company_id === "house");
	const sizes = { keep: "1", max: "3", cap: "50" };
	assert.match(await refused({ pool: { provider: "clore", values: sizes } }), /Connect it first/);
	assert.match(await refused({ backend: { provider: "clore", values: { apiKey: "a-key-clore-does-not-know" } } }), /Clore\.ai did not accept that key/);
	for (const provider of ["salad", "site"]) assert.match(await refused({ backend: { provider, values: { apiKey: "x".repeat(40), organization: "acme", url: "https://other.test", secret: "y".repeat(40) } } }), /Paid runs use Claude, OpenAI, Gemini, Clore or Hugging Face/);
	assert.equal(own().length, 0);

	// With no sizes given nothing is rented until a run waits.
	await put({ backend: { provider: "clore", values: { apiKey: CLORE_KEY } } });
	assert.deepEqual([own()[0].details.keep, own()[0].details.max, own()[0].details.cap], ["0", "2", undefined]);
	const sized = (await put({ pool: { provider: "clore", values: sizes } })).json as unknown as PaidAdminView;
	assert.deepEqual([sized.house[0].details.keep, sized.house[0].details.max, sized.house[0].details.cap], ["1", "3", "50"]);
	assert.equal(sized.cloreUsdPerDay, 3, "the most the pool rents at (pool.ts)");
	const again = (await put({ backend: { provider: "clore", values: { apiKey: CLORE_KEY } } })).json as unknown as PaidAdminView;
	assert.deepEqual([again.house[0].details.keep, again.house[0].details.max, again.house[0].details.cap], ["1", "3", "50"], "a key that is replaced keeps them");
	assert.equal(((await put({ pool: { provider: "clore", values: { ...sizes, cap: "" } } })).json as unknown as PaidAdminView).house[0].details.cap, undefined);
	assert.equal(((await put({ pool: { provider: "clore", values: { keep: "", max: "3" } } })).json as unknown as PaidAdminView).house[0].details.keep, "0", "an emptied Keep ready is none here");
	assert.match(await refused({ pool: { provider: "clore", values: { keep: "5", max: "3" } } }), /not below Keep ready/);
	assert.match(await refused({ pool: { provider: "huggingface", values: sizes } }), /Only Clore/);

	const gone = await put({ backend: { provider: "clore", values: null } });
	assert.deepEqual([gone.status, own().length], [200, 0]);
	assert.deepEqual(house().map((r) => [r.company_id, r.details.keep]), [["co1", "4"]]);
});

test("several accounts at one provider: a further one has a name, and its key, sizes, model and removal are its own", async () => {
	const { db, house } = site();
	const viewed = async (body: unknown) => {
		const { status, json } = await put(body);
		assert.equal(status, 200, JSON.stringify(json));
		return json as unknown as PaidAdminView;
	};
	const add = (name: unknown, values: Row = { apiKey: CLORE_KEY, max: "1" }) => ({ backend: { provider: "clore", name, values } });
	// The first at a provider has no name: with none given, its key is replaced.
	for (const max of ["2", "3"]) await viewed({ backend: { provider: "clore", values: { apiKey: CLORE_KEY, max } } });
	assert.deepEqual(house().map((r) => [r.key_id, r.key_name, r.details.max]), [["", null, "3"]]);
	const added = await viewed(add("  Second   account "));
	const [first, second] = added.house;
	assert.deepEqual([first.keyId, first.keyName, second.keyName, added.house.length], [null, null, "Second account", 2]);
	assert.match(String(second.keyId), /^[a-z0-9]{10}$/);
	assert.notEqual(house()[0].secret_sealed, house()[1].secret_sealed);

	assert.match(await refused(add("second ACCOUNT")), /already a key named second ACCOUNT/);
	assert.match(await refused(add(" ")), /Give the account a name/);
	assert.match(await refused(add("x".repeat(41))), /1 to 40 characters/);
	assert.match(await refused(add("Third", { apiKey: "a-key-clore-does-not-know" })), /did not accept that key/);
	for (const wrong of [add(7), { backend: { ...add("Third").backend, keyId: second.keyId } }, { backend: { provider: "clore", name: "Third", values: null } }]) assert.equal(await refused(wrong), "Not a valid change.");
	assert.equal(house().length, 2);

	// By its id: only that one is meant.
	const own = { provider: "clore", keyId: second.keyId };
	const sized = await viewed({ pool: { ...own, values: { keep: "0", max: "5", cap: "20" } } });
	assert.deepEqual(sized.house.map((b) => [b.details.max, b.details.cap]), [["3", undefined], ["5", "20"]]);
	assert.deepEqual((await viewed({ rename: { ...own, name: "Spare" } })).house.map((b) => b.keyName), [null, "Spare"]);
	assert.match(await refused({ rename: { provider: "clore", name: "Main" } }), /gone/, "the first has none");
	const again = await viewed({ backend: { ...own, values: { apiKey: CLORE_KEY } } });
	assert.deepEqual(again.house.map((b) => [b.keyName, b.details.max]), [[null, "3"], ["Spare", "5"]], "another key for it keeps its name and its sizes");
	for (const keyId of ["1", "abc", "ABCDEFGHIJ", "0123456789x", 7]) assert.equal(await refused({ pool: { provider: "clore", keyId, values: { max: "1" } } }), "Not a valid change.");
	assert.match(await refused({ backend: { provider: "clore", keyId: "0123456789", values: { apiKey: CLORE_KEY } } }), /gone/);
	assert.match(await refused({ pool: { provider: "clore", keyId: "0123456789", values: { max: "1" } } }), /Connect it first/);

	// AI: each writes with a model of its own.
	await viewed({ backend: { provider: "anthropic", values: { apiKey: CLAUDE_KEY } } });
	const ai = (await viewed({ backend: { provider: "anthropic", name: "Other", values: { apiKey: OTHER_CLAUDE_KEY } } })).house.at(-1) as PaidAdminView["house"][number];
	const models = async (key: string) => ((await get(OWNER, `?models=anthropic&key=${key}`)).json as { models: Array<{ id: string }> }).models.map((m) => m.id);
	assert.deepEqual([await models(""), await models(ai.keyId as string)], [["claude-opus-9", "claude-haiku-9"], ["claude-opus-9"]]);
	const picked = await viewed({ model: { provider: "anthropic", keyId: ai.keyId, model: "claude-opus-9" } });
	assert.deepEqual(picked.house.filter((b) => b.provider === "anthropic").map((b) => b.details[DEFAULT_MODEL_DETAIL]), [undefined, "claude-opus-9"]);
	assert.match(await refused({ model: { provider: "anthropic", keyId: ai.keyId, model: "claude-haiku-9" } }), /cannot use that model/);

	// Removed, it takes along what was set for it, and nothing of the others'.
	const ref = `clore:${second.keyId}`;
	const setting = () => db.tables.site_settings.find((r) => r.key === "workflowPaidAccounts")?.value;
	const saved = { order: [ref, "clore"], jobs: { voice: [ref] }, rules: { [ref]: { runs: 5 }, clore: { runs: 9 } } };
	assert.equal((await callRoute(PUT_SETTINGS, "/api/site/settings", { userId: OWNER, method: "PUT", body: { workflowPaidAccounts: saved } })).status, 200);
	assert.deepEqual((await viewed({ backend: { ...own, values: { apiKey: CLORE_KEY } } })).accounts, saved, "another key for it changes nothing of that");
	const left = await viewed({ backend: { ...own, values: null } });
	assert.deepEqual([left.house.filter((b) => b.provider === "clore").map((b) => b.keyId), left.accounts, setting()], [[null], { order: ["clore"], rules: { clore: { runs: 9 } } }, { order: ["clore"], rules: { clore: { runs: 9 } } }]);
});

test("a removed account takes along what was set for it alone, whatever another server saved meanwhile and whatever its provider answers", async () => {
	const accounts = () => [connection("clore"), connection("huggingface"), { ...CLAUDE, key_id: "cccccccccc", key_name: "Second" }];
	const { db, state, house } = site({ settings: { workflowPaidAccounts: { order: ["huggingface"] } }, tables: { ghl_workflow_backends: accounts() } });
	const row = () => db.tables.site_settings.find((r) => r.key === "workflowPaidAccounts") as Row;
	// This server read the settings a moment ago. Through another one, the owner has switched Clore off since.
	await get();
	const now: PaidAccounts = { order: ["huggingface"], jobs: { voice: ["huggingface"] }, rules: { clore: { off: true }, huggingface: { runs: 5 }, "anthropic:cccccccccc": { runs: 7 } } };
	row().value = now;
	assert.equal((await put({ backend: { provider: "anthropic", keyId: "cccccccccc", values: null } })).status, 200);
	assert.deepEqual(row().value, { ...now, rules: { clore: { off: true }, huggingface: { runs: 5 } } });

	// Hugging Face cannot be reached, so nobody knows whether the Space was paused. The account is gone all the same.
	house()[1].details = { space: "somebody/ae-house", machine: "wf-hfspace-c-house", spaceUrl: "https://somebody-ae-house.hf.space" };
	house()[1].secret_sealed = seal("ghl-workflow-backends", "company:house:huggingface", "hf_token");
	assert.match(await refused({ backend: { provider: "huggingface", values: null } }), /Space/);
	assert.deepEqual([house().map((b) => b.provider), row().value], [["clore"], { rules: { clore: { off: true } } }]);

	// While the settings cannot be read, an old copy of them is not written back. What is left goes when another account gets the name.
	db.tables.ghl_workflow_backends = accounts();
	row().value = now;
	state.trouble = (table, method) => table === "site_settings" && method === "GET";
	assert.deepEqual((await put({ backend: { provider: "anthropic", keyId: "cccccccccc", values: null } })).json, { unread: true });
	assert.equal((await get()).status, 500, "the page would lay its changes over an old copy");
	assert.deepEqual([house().length, row().value], [2, now]);
	state.trouble = () => false;
	db.tables.ghl_workflow_backends = [connection("huggingface")];
	assert.equal((await put({ backend: { provider: "clore", values: { apiKey: CLORE_KEY } } })).status, 200);
	assert.deepEqual(row().value, { order: ["huggingface"], jobs: { voice: ["huggingface"] }, rules: { huggingface: { runs: 5 } } }, "it is not switched off from the start");
});

test("fifty accounts can be connected, and no more", async () => {
	const { house } = site({ tables: { ghl_workflow_backends: Array.from({ length: PAID_ACCOUNTS_MAX - 1 }, (_, n) => connection("clore", { key_id: String(n).padStart(10, "0"), key_name: `Account ${n}` })) } });
	const add = (name: string) => ({ backend: { provider: "clore", name, values: { apiKey: CLORE_KEY } } });
	assert.equal((await put(add("The last"))).status, 200);
	assert.match(await refused(add("One more")), /There can be 50 accounts at most/);
	assert.equal(house().length, PAID_ACCOUNTS_MAX);
});

test("the view: what each account has to do and did this month, by its name", async () => {
	const now = new Date().toISOString();
	const run = (n: number, over: Row) => charge({ id: `44444444-4444-4444-8444-${String(n).padStart(12, "0")}`, created_at: now, ...over });
	const { load } = await viewOf({
		tables: {
			paid_runs: [
				run(1, { machine_on: "clore", ai_on: "anthropic" }),
				run(2, { machine_on: "clore", status: "held", ran: false }),
				run(3, { machine_on: "clore:0123456789", status: "held", ran: false, created_at: "2020-01-01T00:00:00.000Z" }),
				run(4, { machine_on: "clore", status: "released", ran: false }),
			],
		},
	});
	assert.deepEqual(load, { clore: { open: 1, runs: 2 }, anthropic: { open: 0, runs: 1 }, "clore:0123456789": { open: 1, runs: 0 } });
});

test("a request that is not one whole change changes nothing, and a forgotten key does not remove a connection", async () => {
	const { house } = site({ tables: { ghl_workflow_backends: [connection("clore", { details: { keep: "1", max: "2" } })] } });
	const pool = { provider: "clore", values: { keep: 0, max: 1 } };
	const charged = { id: RUN, do: "cancel" };
	const way = { id: "x402", do: "open" };
	for (const body of [null, [], "on", {}, { backend: { provider: "clore" } }, { backend: { provider: "clore", values: "none" } }, { pool: { provider: "clore" } }, { pool, charge: charged }, { charge: { id: RUN } }, { charge: { ...charged, do: "refund" } }, { charge: { ...charged, do: "constructor" } }, { charge: { ...charged, id: "1 or true" } }, { way, charge: charged }, { way: { id: "x402" } }, { way: { ...way, do: "close" } }, { way: { ...way, id: "highlevel" } }]) {
		assert.equal(await refused(body), "Not a valid change.", JSON.stringify(body));
	}
	assert.equal(await refused({ backend: { provider: "aws", values: null } }), "Unknown connection.");
	assert.deepEqual([house().length, house()[0].details], [1, { keep: "1", max: "2" }]);
});

test("a run's charge is cancelled or sent again by its id, and what went wrong is said", async () => {
	const { db } = site({ tables: { paid_runs: [charge({ status: "due", attempts: 0, charge_id: null })] } });
	const told: unknown[] = [];
	const charges = (answer: () => string | null) => {
		const act = (what: string) => async (_db: unknown, id: string) => {
			told.push([what, id]);
			return answer();
		};
		return { cancel: act("cancel"), retry: act("retry") } as unknown as Parameters<typeof savePaidAdmin>[3];
	};
	const save = (what: string, answer: () => string | null) => savePaidAdmin(db.client, { charge: { id: RUN, do: what } }, OWNER, charges(answer));
	assert.equal(await save("cancel", () => null), null);
	assert.equal(await save("retry", () => "HighLevel answered 400: Wallet is empty"), "HighLevel answered 400: Wallet is empty");
	const broken = () => {
		throw new Error("charge ch1 is refunded, which could not be written: timeout");
	};
	assert.equal(await save("cancel", broken), "charge ch1 is refunded, which could not be written: timeout");
	assert.deepEqual(told, [["cancel", RUN], ["retry", RUN], ["cancel", RUN]]);

	// With what settles it for real: a charge that was not sent yet is dropped, and to cancel it again changes nothing.
	assert.equal(await savePaidAdmin(db.client, { charge: { id: RUN, do: "cancel" } }, OWNER), null);
	const { status, json } = await put({ charge: { id: RUN, do: "cancel" } });
	const [after] = (json as unknown as PaidAdminView).charges;
	assert.deepEqual([status, after.status, after.error], [200, "released", "Cancelled by the site's owner."]);
	assert.match(await refused({ charge: { id: RUN, do: "retry" } }), /Only a charge that has not gone through/);
	assert.match(await refused({ charge: { id: "22222222-2222-4222-8222-222222222222", do: "cancel" } }), /no such run/);
});

// ── The settings ────────────────────────────────────────────────────────────

test("the settings: off and empty at first, and a wrong value is refused whole", () => {
	const { workflowPaid, workflowPaidMeter, workflowPaidMeters, workflowPaidPrices, workflowPaidWays, workflowPaidUnpaidMicros } = SITE_SETTING_DEFAULTS;
	assert.deepEqual([workflowPaid, workflowPaidMeter, workflowPaidMeters, workflowPaidPrices, workflowPaidWays, workflowPaidUnpaidMicros], [false, null, null, null, null, 50_000_000]);
	const good: Array<[Parameters<typeof parseSiteSetting>[0], unknown, unknown?]> = [
		["workflowPaid", true],
		["workflowPaid", false],
		["workflowPaidMeter", METER],
		["workflowPaidMeter", { ...METER, id: "  meter-1234567 ", extra: 1 }, METER],
		["workflowPaidMeter", null],
		["workflowPaidMeters", { render: METER, copy: { ...METER, id: "meter-7654321" } }],
		["workflowPaidMeters", {}, null],
		["workflowPaidMeters", null],
		["workflowPaidPrices", PRICES],
		["workflowPaidPrices", { ...PRICES, voice: { minute: 100_000, least: 50_000, most: 50_000 } }],
		["workflowPaidPrices", {}, null],
		["workflowPaidPrices", null],
		["workflowPaidWays", { x402: { translate: 50_000 } }],
		["workflowPaidWays", { x402: { translate: null } }],
		["workflowPaidWays", { x402: {} }, null],
		["workflowPaidWays", {}, null],
		["workflowPaidWays", null],
		["workflowPaidUnpaidMicros", 1],
		["workflowPaidUnpaidMicros", 100_000_000_000],
	];
	for (const [name, raw, kept = raw] of good) assert.deepEqual(parseSiteSetting(name, raw), kept, `${name} ${JSON.stringify(raw)}`);
	const bad: Array<[Parameters<typeof parseSiteSetting>[0], unknown]> = [
		["workflowPaid", "true"],
		["workflowPaid", 1],
		["workflowPaidMeter", "meter-1234567"],
		["workflowPaidMeter", { ...METER, id: "short" }],
		["workflowPaidMeter", { ...METER, id: "meter 1234567" }],
		["workflowPaidMeter", { ...METER, minMicros: 6_000_000 }],
		["workflowPaidMeter", { ...METER, maxMicros: 200_000_001 }],
		["workflowPaidMeter", { id: METER.id }],
		["workflowPaidMeters", METER],
		["workflowPaidMeters", { render: { ...METER, id: "short" } }],
		["workflowPaidMeters", { copyAi: METER }],
		["workflowPaidPrices", { ...PRICES, copyAi: { minute: 100_000, least: 50_000, most: 60_000 } }],
		["workflowPaidPrices", { ...PRICES, render: { minute: 100_000, least: 60_000, most: 50_000 } }],
		["workflowPaidPrices", { ...PRICES, render: 0 }],
		["workflowPaidPrices", { ...PRICES, render: 0.5 }],
		["workflowPaidPrices", { ...PRICES, render: "100000" }],
		["workflowPaidPrices", { ...PRICES, upscale: 100_000 }],
		["workflowPaidPrices", [100_000]],
		["workflowPaidWays", { x402: { translate: 0 } }],
		["workflowPaidWays", { x402: { translate: "50000" } }],
		["workflowPaidWays", { x402: { translate: 200_000_001 } }],
		// A run that cannot be sold that way, HighLevel's own prices, and a way there is not.
		["workflowPaidWays", { x402: { render: 100_000 } }],
		["workflowPaidWays", { highlevel: { render: 100_000 } }],
		["workflowPaidWays", { cheque: { translate: 50_000 } }],
		["workflowPaidWays", ["x402"]],
		["workflowPaidUnpaidMicros", 0],
		["workflowPaidUnpaidMicros", 1.5],
		["workflowPaidUnpaidMicros", 100_000_000_001],
		["workflowPaidUnpaidMicros", null],
	];
	for (const [name, raw] of bad) assert.equal(parseSiteSetting(name, raw), undefined, `${name} ${JSON.stringify(raw)}`);
});

test("the switch, the prices, the meters and the limit are saved as site settings, and the view has them at once", async () => {
	site();
	const save = (body: Row, userId = OWNER) => callRoute(PUT_SETTINGS, "/api/site/settings", { userId, method: "PUT", body });
	const now = async () => {
		const v = (await get()).json as unknown as PaidAdminView;
		return [v.on, v.prices, v.meter, v.unpaidMicros, v.ways, v.aiSteps];
	};
	assert.equal((await save({ workflowPaid: true }, STRANGER)).status, 403);
	const ways = { x402: { translate: 50_000 } };
	assert.equal((await save({ workflowPaid: true, workflowPaidPrices: PRICES, workflowPaidMeter: METER, workflowPaidUnpaidMicros: 12_500_000, workflowPaidWays: ways, workflowPaidAiSteps: ["translate"] })).status, 200);
	assert.deepEqual(await now(), [true, PRICES, METER, 12_500_000, ways, ["translate"]]);
	assert.deepEqual(await save({ workflowPaid: false, workflowPaidMeter: { ...METER, maxMicros: 1 } }), { status: 400, json: { error: "Not a valid value for workflowPaidMeter." } });
	assert.deepEqual(await now(), [true, PRICES, METER, 12_500_000, ways, ["translate"]], "nothing of a refused save is kept");
	const meters = { render: { ...METER, id: "meter-7654321" } };
	assert.equal((await save({ workflowPaidMeters: meters })).status, 200);
	assert.deepEqual(((await get()).json as unknown as PaidAdminView).meters, meters);
	// What the page sends for prices that are all empty, and for a meter that is removed.
	assert.equal((await save({ workflowPaidPrices: null, workflowPaidMeter: null, workflowPaidWays: null, workflowPaidAiSteps: [] })).status, 200);
	assert.deepEqual(await now(), [true, null, null, 12_500_000, null, []]);
});

test("the Site tab's save leaves the settings of paid runs alone, and nobody without a sign-in is told them", () => {
	const save = /for \(const name of \[([^\]]+)\]\) delete body\[name\];/g;
	const left = [...read("app/(workspace)/workspace/settings/site/site-client.tsx").matchAll(save)].flatMap((m) => m[1].match(/\w+/g) ?? []);
	const ours = Object.keys(SITE_SETTING_DEFAULTS).filter((name) => name.startsWith("workflowPaid"));
	assert.equal(ours.length, 10);
	for (const name of ours) assert.ok(left.includes(name), name);
	assert.doesNotMatch(read("lib/site/manifest.ts"), /workflowPaid/);
});

// ── The prices people read ──────────────────────────────────────────────────

const STEP_ACTIONS = { render: "render_template", pipeline: "generate_pipeline_videos", transcribe: "add_source", voice: "narrate", copy: "write_social_copy", clips: "generate_clip_ideas", translate: "translate" } as const;

test("the prices shown are what is offered and what a run is charged", () => {
	const timed = { minute: 100_000, least: 50_000, most: 2_000_000 };
	const some: Array<WorkflowPrices | null> = [null, PRICES, { copyAi: 1, clipsAi: 1 }, { copyMachine: 60_000 }, { translateAi: 20_000 }, { translateMachine: 10_000 }, { clipsMachine: 300_000, clipsAi: 700_000, copyAi: 40_000 }, { ...PRICES, translateMachine: 10_000, render: timed, voice: { ...timed, least: 10_000 } }];
	const writers: AiSteps[] = [WRITTEN_STEPS, [], ["copy"], ["clips", "translate"]];
	for (const [prices, aiSteps] of some.flatMap((p) => writers.map((w) => [p, w] as const))) {
		const about = JSON.stringify([aiSteps, prices]);
		const lines = workflowPriceLines(prices, aiSteps);
		const costs = new Set<number>();
		for (const [step, action] of Object.entries(STEP_ACTIONS)) {
			const line = lines.find((l) => l.step === step);
			const offer = paidOffer(action, prices, aiSteps);
			assert.deepEqual([line?.machine != null, line?.ai != null, line?.own === true], [offer.machine, offer.ai, offer.own === true], `${step} ${about}`);
			// What the step itself would put aside, for each way it can be chosen.
			const { kinds } = actionNeeds(action, { transcribe: true });
			for (const chosen of [{ runOn: "paid" }, { aiKey: "paid" }, { runOn: "paid", aiKey: "paid" }]) {
				const parts = paidParts(action, kinds, { ...chosen, transcribe: true }, aiSteps);
				const quote = parts && paidQuote(action, kinds, parts, { text: "Hello", source: "en", languages: ["fr"] }, { prices, aiSteps, meter: { ...METER, minMicros: 1 } });
				if (quote && "unitMicros" in quote) {
					costs.add(quote.unitMicros);
					if (quote.minute) costs.add(quote.minute.least);
					assert.deepEqual(quote.minute, typeof line?.machine === "object" ? line.machine : null, step);
					assert.equal(quote.unitMicros, (parts.machine ? priceEnds(line?.machine ?? 0).most : 0) + (parts.ai ? (line?.ai ?? 0) : 0), step);
				}
			}
		}
		assert.deepEqual(workflowRunPrices(prices, aiSteps), [...costs].sort((a, b) => a - b), about);
	}
});

// ── The page in /admin ──────────────────────────────────────────────────────

/** What a person reads: the page's HTML as text, a space where an element ends. */
const words = (html: string) => html.replace(/<[^>]+>/g, " ").replaceAll("&#x27;", "'").replaceAll("&quot;", '"').replaceAll("&amp;", "&").replace(/\s+/g, " ");
const never = async () => assert.fail("nothing was pressed");
let PaidWorkflows: typeof import("../src/screens/admin-paid-workflows").PaidWorkflows;
let PaidWorkflowsSection: typeof import("../src/screens/admin-paid-workflows").PaidWorkflowsSection;
/** The page's own copy of what it knows about its site. */
let pageSite: typeof import("../lib/site/public-site");

/** Bundled as the browser tests bundle a page: the file with its styles reads `import.meta.env`, which is there on the site alone. */
before(async () => {
	const { outputFiles } = await build({
		stdin: { contents: 'export * from "./src/screens/admin-paid-workflows"; export * as pageSite from "./lib/site/public-site";', resolveDir: fileURLToPath(new URL("..", import.meta.url)) },
		bundle: true,
		write: false,
		format: "cjs",
		platform: "node",
		jsx: "automatic",
		// The React this test renders with.
		external: ["react", "react-dom"],
		alias: browserBundleAlias(fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "")),
		define: { "import.meta.env": "{}" },
	});
	const module = { exports: {} as typeof import("../src/screens/admin-paid-workflows") & { pageSite: typeof pageSite } };
	new Function("require", "module", "exports", outputFiles[0].text)(createRequire(import.meta.url), module, module.exports);
	({ PaidWorkflows, PaidWorkflowsSection, pageSite } = module.exports);
});

const SHOP: PaidAdminView["shops"][number] = { way: "x402", ready: true, needs: Object.keys(X402_KEYS), ordersUrl: "https://app.test/llms.txt", runs: { translate: { micros: 20_000, not: null } }, feeMicros: 0, state: null };
const VIEW: PaidAdminView = { on: false, meter: null, meters: null, prices: null, runMicros: null, runMeter: null, aiSteps: WRITTEN_STEPS, ways: null, shops: [SHOP], unpaidMicros: 50_000_000, appId: null, configured: false, pricesUrl: "https://app.test/ext/workflow-prices", house: [], accounts: null, load: {}, cloreUsdPerDay: 3, machinesCapped: false, dearestMicros: 0, missing: [], charges: [] };
const page = (over: Partial<PaidAdminView>) => renderToStaticMarkup(createElement(PaidWorkflows, { view: { ...VIEW, ...over }, actions: { save: never, change: never, models: never, reload: never } }));
const houseView = (provider: string, over: Partial<PaidAdminView["house"][number]> = {}): PaidAdminView["house"][number] =>
	({ scope: "company", provider, keyId: null, keyName: null, accountName: null, hint: "…wxyz", status: "ok", message: null, details: {}, updatedAt: "", linked: null, usage: null, ...over }) as PaidAdminView["house"][number];
/** The texts come one after another in the page. */
const inOrder = (text: string, parts: string[]) => {
	let at = -1;
	for (const part of parts) {
		const next = text.indexOf(part, at + 1);
		assert.ok(next > at, `"${part}" is not there, or not in its place`);
		at = next;
	}
};

test("the page: what does not work and what is missing first, then the steps in the order they are done", () => {
	const broken = houseView("anthropic", { status: "needs_reconnect", message: "Claude: invalid x-api-key" });
	const text = words(page({ missing: ["database", "secret", "app", "prices", "meter", "address", "workerSecret", "machine"], house: [broken] }));
	inOrder(text, [
		"It is off until everything below is set and an agency turns it on.",
		"The Claude (Anthropic) key saved here does not work any more, so no paid run uses it. Paste one that works in step 4.",
		"Claude: invalid x-api-key",
		"Paid runs are turned off. Still missing:",
		"The database does not have everything that paid runs need yet",
		"GHL_WORKFLOW_ACTION_SECRET is not set",
		"GHL_CLIENT_ID is not set",
		"Set the prices in step 1",
		"save its id in step 3",
		"This site has no public https address that its machines could call. Fill in Address in the Site tab, or set PUBLIC_APP_URL in the Keys tab.",
		"WORKER_TOKEN_SECRET is not set, so no machine can sign in to this site. Add it in the Keys tab",
		"Connect Clore or Hugging Face in step 4",
		"1. Prices",
		"2. The price page",
		"HighLevel asks for this address when the meter is made. It must open for anyone.",
		"3. The meter in HighLevel",
		"4. This site's machines and AI",
		"A key ending in wxyz is saved. It does not work any more.",
		"5. Locations that already have Action Editor",
		"Uninstalling for the whole agency also turns paid runs off and removes the agency's own keys and machines; the monthly limit is kept.",
		"6. Turn it on",
		"Most one agency may have started and not paid ($)",
		"7. Test it",
		"Charges",
		"No paid run yet.",
	]);
	const ready = words(page({ on: true, prices: PRICES, meter: METER, house: [houseView("clore")] }));
	assert.match(ready, /Paid runs are turned on, and nothing is missing\./);
	assert.match(ready, /An AI account is to write “Write a caption”, “Generate clip ideas”, and “Translate text”, but there is no AI key that works, has a model picked and is used for those runs, so that is not offered\. Connect one in step 4, or let this site's own models write it in step 1\./);
	assert.match(ready, /At the saved prices one run costs \$0\.02 to \$1\.00 \(a translation: for each language\)\./);
	assert.doesNotMatch(ready, /the meter takes/);
	// A price the meter does not take is refused by HighLevel: said before a step meets it.
	assert.match(words(page({ prices: PRICES, meter: { ...METER, maxMicros: 500_000 } })), /A run can cost \$1\.00, but the meter takes \$0\.01 to \$0\.50\./);
});

test("the page: this site's own models write unless a step is given to an AI account, and the prices are asked for accordingly", () => {
	const prices: WorkflowPrices = { ...PRICES, translateMachine: 10_000 };
	const labels = (over: Partial<PaidAdminView>) => [...page({ prices, meter: METER, house: [houseView("clore")], ...over }).matchAll(/<label for="[^"]+" class="[^"]*">([^<]+)<\/label>/g)].map((m) => m[1].replaceAll("&#x27;", "'"));
	const own = words(page({ prices, meter: METER, aiSteps: [], house: [houseView("clore")] }));
	assert.match(own, /Write a caption, Generate clip ideas, and Translate text are written by this site's own open models, on the machine that does the run: they need no AI account, and the machine's price is all that a run costs\./);
	assert.doesNotMatch(own, /An AI account is to write/, "nothing is missing without one");
	assert.match(own, /At the saved prices one run costs \$0\.01 to \$0\.30 \(a translation: for each language\)\./);
	assert.match(own, /Not needed: this site's own models write captions, clip ideas and translations on the machines above\./);
	const steps = ["Each workflow run, once ($)", "Render a template", "Generate videos in a pipeline", "Add a source and transcribe it", "Narrate text"];
	assert.deepEqual(labels({ aiSteps: [] }).slice(0, 8), [...steps, "Write a caption", "Generate clip ideas", "Translate text, for each language"]);
	assert.deepEqual(labels({ aiSteps: ["copy", "translate"] }).slice(0, 9), [...steps, "Write a caption: the machine", "Write a caption: the AI account", "Generate clip ideas", "Translate text, for each language"]);
	// A translation by its own models is a job, which HighLevel has to wait for. An AI account answers in the call.
	for (const aiSteps of [[], ["copy"], ["translate"]] as AiSteps[]) assert.equal(/First turn on Pause execution for “Translate text”/.test(words(page({ aiSteps }))), !aiSteps.includes("translate"));
	// The form for an AI account stands open only when one is needed.
	const forms = (aiSteps: AiSteps) => /<details open=""><summary[^>]*>Add an AI account/.test(page({ aiSteps }));
	assert.deepEqual([forms([]), forms(["clips"])], [false, true]);
});

test("the page: meters of single steps, a price they do not take, and a step that has none", () => {
	const own = { ...METER, id: "meter-render-1", minMicros: 60_000 };
	const timed = { minute: 100_000, least: 50_000, most: 2_000_000 };
	const both = words(page({ prices: { ...PRICES, render: timed }, meter: { ...METER, maxMicros: 1_000_000 }, meters: { render: own } }));
	inOrder(both, ["“Render a template” can cost $0.05, but its own meter takes $0.06 to $5.00. Such a run is refused.", "3. The meter in HighLevel", "At the prices of step 1 that is $0.02 to $1.00.", "A meter of its own", "Render a template At the prices of step 1 a run costs $0.05 to $2.00."]);
	assert.doesNotMatch(both, /but the meter takes|a price but no meter/, "what the step with its own costs is nothing to the meter of the others");
	const without = words(page({ prices: { render: 100_000, voice: 50_000, copyMachine: 60_000 }, meters: { render: own } }));
	assert.match(without, /“Narrate text” and “Write a caption” have a price but no meter to charge on, so HighLevel does not offer them as a paid run\. Save a meter for them in step 3\./);
	assert.match(words(page({ prices: { render: 100_000, voice: 50_000 }, meters: { render: own } })), /“Narrate text” has a price but no meter to charge on, so HighLevel does not offer it/);
	assert.doesNotMatch(words(page({ prices: PRICES, missing: ["meter"] })), /a price but no meter/, "with none at all that is what is missing");
	assert.match(words(page({ meters: { voice: own } })), /Narrate text This step has no price in step 1 yet\./);
});

test("the page: what a workflow run itself costs, whether that is charged, and what of it each step has to say", () => {
	const fee = { runMicros: 10_000, prices: PRICES, meter: METER, house: [houseView("clore")] };
	const own = { id: "meter-of-runs", minMicros: 10_000, maxMicros: 10_000 };
	const said = (over: Partial<PaidAdminView> = {}) => words(page({ ...fee, ...over }));
	assert.match(said({ on: true }), /Paid runs are turned on, and nothing is missing\..*Each workflow run with a step of this site in it is charged \$0\.01 itself, once, at every location, also where the steps run on an agency's own machines and keys\./);
	assert.match(said(), /Each workflow run with a step of this site in it will be charged \$0\.01 itself, once, at every location, as soon as you turn paid runs on in step 6\./);
	const uncharged = /is charged \$0\.01|will be charged/;
	const none = said({ on: true, meter: null, meters: { render: METER } });
	assert.match(none, /A workflow run itself costs \$0\.01, but there is no meter to charge that on, so HighLevel does not charge it\. Save one in step 3\./);
	const outside = said({ on: true, meter: { ...METER, minMicros: 20_000 } });
	assert.match(outside, /A workflow run itself costs \$0\.01, but its meter takes \$0\.02 to \$5\.00, so HighLevel does not charge it\. Change the price in step 1 or the meter in step 3\./);
	for (const text of [none, outside]) assert.doesNotMatch(text, uncharged);
	assert.match(said({ on: true, meter: null, runMeter: own }), uncharged, "a meter of its own is enough");
	// Until the database, the app and the secret are there no step of anybody's gets this far.
	for (const missing of ["database", "app", "secret"] as const) {
		assert.doesNotMatch(said({ missing: [missing] }), uncharged, missing);
		assert.match(said({ missing: [missing] }), /Paid runs are turned off\. Still missing: /, missing);
	}
	// A site that asks for this price alone: what is missing is missing for the steps, and the runs are charged.
	const alone = said({ on: true, prices: null, meter: null, runMeter: own, house: [], missing: ["prices", "meter", "machine"] });
	assert.match(alone, /Paid runs are turned on\. Still missing for steps on this site's machines and AI: No step has a price .*Each workflow run with a step of this site in it is charged \$0\.01 itself/);
	assert.doesNotMatch(alone, /Still missing:/);
	inOrder(said({ on: true }), [
		"1. Prices", "Each workflow run, once ($) Beside the steps' prices, and charged separately:",
		"3. The meter in HighLevel", "At the prices of step 1 that is $0.01 to $1.00.", "A meter of its own", "Give “Each workflow run” one too when a workflow run has a price of its own.",
		"5. Locations that already have Action Editor", "Its other steps work all the same, but HighLevel refuses the charge for the workflow run itself.",
		"6. Turn it on", "The $0.01 for each workflow run itself goes on and off with this too, but for every location at once: no agency turns that on.",
		"7. Test it", "and the $0.01 of the workflow run in the list under it. Press Cancel this charge",
	]);
	inOrder(said({ runMeter: own }), ["At the prices of step 1 that is $0.02 to $1.00.", "A meter of its own", "Each workflow run At the price of step 1 a workflow run costs $0.01."]);
	assert.match(said({ runMicros: null, runMeter: own }), /Each workflow run A workflow run has no price in step 1 yet\./);
	// Over x402 it is a part of the order's one amount, which is said where that is set.
	assert.match(said({ ways: { x402: { translate: null } } }), /An order is one run, so it also costs the \$0\.01 of a workflow run, once, whether paid runs are turned on in step 6 or not\. Buyers see and pay one amount for both\./);
	// None of all that where a workflow run costs nothing itself.
	const free = words(page({ ...fee, runMicros: null, on: true }));
	assert.doesNotMatch(free, /charged \$|refuses the charge for the workflow run|goes on and off with this too|in the list under it|An order is one run/);
	assert.match(free, /Left empty, a workflow run costs nothing itself\./);
});

test("the page: a removed Clore account that still has machines is said plainly, and a kept machine's cost before it is saved", () => {
	const closing = words(page({ house: [houseView("clore", { status: "needs_reconnect", details: { closing: "1", keep: "2", note: "The app was uninstalled" } })] }));
	assert.match(closing, /Clore is turned off, but it has not confirmed yet that every machine rented with it is cancelled\./);
	assert.match(closing, /Paste a key to turn it on again\./);
	assert.doesNotMatch(closing, /The app was uninstalled|does not work any more/);
	const kept = page({ house: [houseView("clore", { details: { keep: "1", max: "3", spendUsd: "12.50", rentError: "Clore has no machine to rent." } })] });
	assert.match(words(kept), /Rented this month: about \$12\.50\. Clore has no machine to rent\./);
	assert.match(kept, /class="text-2 text-amber-12">Above 0, that many machines are rented and billed all the time/);
	assert.match(page({}), /class="text-2 text-gray-11">Above 0, that many machines are rented and billed all the time/);
	assert.match(words(page({ cloreUsdPerDay: 4.5 })), /when a paid run waits, for at most \$4\.5 a day, and gives it back/);
});

test("the page: how long it says that a run and a machine wait is how long they do", () => {
	const said = words(page({}));
	const minutes = (ms: number) => ms / 60_000;
	for (const text of [
		`a run waits ${minutes(GROW_AFTER_MS)} minutes before another is rented for it`,
		`gives it back after ${minutes(SHRINK_AFTER_MS)} minutes without work`,
		`After ${minutes(POOL_JOB_WAIT_MS) / 60} hours it fails, and nothing is charged`,
	]) {
		assert.ok(said.includes(text), text);
	}
	assert.match(said, /A run that has waited an hour goes on to another account/);
	assert.equal(minutes(RENTED_LATE_MS), 60);
});

test("the page: each run with its state in words, Cancel while there is something to cancel, and Try again only for an unpaid one", () => {
	const run = (status: PaidChargeView["status"], over: Partial<PaidChargeView> = {}): PaidChargeView => ({
		id: status, createdAt: "2026-12-29T10:00:00.000Z", way: "highlevel", payer: null, companyId: "co1", locationId: "loc1", locationName: "North Dental", action: "render_template", actionName: "Render a template", wholeRun: false, machine: true, ai: false,
		micros: 100_000, units: 1, feeMicros: 0, minuteMicros: null, seconds: null, status, ran: true, error: null, chargeId: null, jobId: "j1", nextTryAt: null, ...over,
	});
	const all: PaidChargeView["status"][] = ["held", "due", "sending", "charged", "owed", "released", "refunded"];
	const html = page({ charges: [...all.map((status) => run(status)), run("owed", { id: "langs", actionName: "Translate text", machine: false, ai: true, micros: 60_000, units: 3, locationName: null, error: "HighLevel answered 400: Wallet is empty", nextTryAt: "2026-12-29T12:00:00.000Z" })] });
	const rows = [...html.matchAll(/<tr [^>]*border-t[^>]*>.*?<\/tr>/g)].map((m) => words(m[0]));
	assert.equal(rows.length, 8);
	assert.deepEqual(rows.map((row) => row.includes("Cancel this charge")), [true, true, true, true, true, false, false, true]);
	assert.deepEqual(rows.map((row) => row.includes("Try again now")), [false, false, false, false, true, false, false, true]);
	for (const [n, said] of ["Nothing is charged yet", "To be charged in a few minutes", "has not said yet whether it took the charge", "Charged", "Not paid yet", "Nothing is charged for this run", "given back"].entries()) assert.ok(rows[n].includes(said), rows[n]);
	assert.match(rows[0], /North Dental Render a template Machine \$0\.10/);
	assert.match(rows[7], /loc1 Translate text AI \$0\.06 3 × \$0\.02 Not paid yet\. It is tried again after .+ HighLevel answered 400: Wallet is empty/);
	// By the minute: the most it can cost until it has ended, then how long its machine worked and what that costs.
	const timed = { minuteMicros: 100_000 };
	const byMinute = words(page({ charges: [run("held", { ...timed, micros: 2_000_000 }), run("charged", { ...timed, micros: 160_000, seconds: 92.4 }), run("due", { ...timed, micros: 50_000 })] }));
	inOrder(byMinute, ["At most $2.00 $0.10 a minute Not finished", "Machine $0.16 1 min 33 s of work, $0.10 a minute Charged", "Machine $0.05 $0.10 a minute Finished"]);
	// At one price too: it is what a price by the minute can be set from.
	assert.match(words(page({ charges: [run("charged", { seconds: 1_204.5 })] })), /Machine \$0\.10 20 min 5 s of work Charged/);
});

test("the page: the charges for workflow runs themselves are a list of their own, under that of the paid runs", () => {
	const run = (id: string, over: Partial<PaidChargeView> = {}): PaidChargeView => ({
		id, createdAt: "2026-12-29T10:00:00.000Z", way: "highlevel", payer: null, companyId: "co1", locationId: "loc1", locationName: "North Dental", action: "workflow_run", actionName: "Workflow run", wholeRun: true, machine: false, ai: false,
		micros: 10_000, units: 1, feeMicros: 0, minuteMicros: null, seconds: null, status: "charged", ran: true, error: null, chargeId: "ch1", jobId: null, nextTryAt: null, ...over,
	});
	const step = { action: "render_template", actionName: "Render a template", wholeRun: false, machine: true, micros: 100_000 };
	const tables = (charges: PaidChargeView[]) => Object.fromEntries([...page({ charges }).matchAll(/<table[^>]*aria-label="([^"]+)"[^>]*>(.*?)<\/table>/g)].map((m) => [m[1], [...m[2].matchAll(/<tr [^>]*border-t[^>]*>.*?<\/tr>/g)].map((row) => words(row[0]))]));
	const both = tables([run("a"), run("b", step), run("c", { status: "owed", chargeId: null, error: "HighLevel answered 400: Wallet is empty" })]);
	assert.deepEqual(Object.entries(both).map(([name, rows]) => [name, rows.length]), [["Paid runs", 1], ["Workflow runs themselves", 2]]);
	assert.match(both["Workflow runs themselves"][0], /North Dental Workflow run Once for all its steps \$0\.01 Charged .*Cancel this charge/);
	assert.match(both["Workflow runs themselves"][1], /Not paid yet.*Wallet is empty.*Try again now/);
	assert.match(both["Paid runs"][0], /Render a template Machine \$0\.10/);
	const alone = words(page({ charges: [run("a")] }));
	inOrder(alone, ["Charges", "No paid run yet.", "Workflow runs themselves", "While one says “Not paid yet”, its location gets no further one, and its steps go on working."]);
	assert.deepEqual(Object.keys(tables([run("b", step)])), ["Paid runs"]);
	// An order over x402 pays for its languages and once for itself.
	const order = { ...step, way: "x402", payer: WALLET, companyId: null, locationId: null, locationName: null, action: "translate", actionName: "Translate text", machine: false, ai: true };
	assert.match(tables([run("d", { ...order, micros: 50_000, units: 2, feeMicros: 10_000 })])["Paid runs"][0], /Translate text AI \$0\.05 2 × \$0\.02 \+ \$0\.01 once Paid/);
	assert.match(tables([run("d", { ...order, micros: 30_000, feeMicros: 10_000 })])["Paid runs"][0], /Translate text AI \$0\.03 \$0\.02 \+ \$0\.01 once Paid/);
});

test("the page: what x402 sells, for HighLevel's price or its own, and what keeps it from being sold", () => {
	const x402 = (over: Partial<PaidAdminView>) => {
		const html = page(over).match(/<fieldset.*?<\/fieldset>/)?.[0] ?? assert.fail("no part about x402");
		return { text: words(html).trim(), ticked: /type="checkbox"[^>]*checked=""/.test(html), typed: html.match(/inputMode="decimal"[^>]*value="([^"]*)"/i)?.[1] ?? null, warned: /text-amber-12/.test(html) };
	};
	const off = x402({ prices: PRICES });
	assert.match(off.text, /^Also sold over x402 AI agents and other programs order the same run at this site's address and pay for it in USDC, without an account here\. It is sold as soon as it is ticked and saved: the switch in step 6 is for HighLevel only\. Buyers read what they can order at https:\/\/app\.test\/llms\.txt ?\. Sell “Translate text” over x402/);
	assert.deepEqual([off.ticked, off.typed, off.warned], [false, null, false]);
	const same = x402({ prices: PRICES, ways: { x402: { translate: null } } });
	assert.match(same.text, /Translate text over x402 \(\$\) For each language\. Empty: the same as HighLevel's, \$0\.02\./);
	assert.deepEqual([same.ticked, same.typed, same.warned], [true, "", false]);
	assert.deepEqual([x402({ prices: PRICES, ways: { x402: { translate: 50_000 } } }).typed], ["0.05"]);
	// Ticked to cost what HighLevel's does, which has no price: it is not sold, and the page says so. With its own it is.
	const unpriced = x402({ ways: { x402: { translate: null } } });
	assert.match(unpriced.text, /Empty: the same as HighLevel's\. That has no price for a run above, so type one here to sell it\./);
	assert.deepEqual([unpriced.warned, x402({ ways: { x402: { translate: 50_000 } } }).warned], [true, false]);
	// Without what takes a payment. While nothing is sold there it is nothing to put right.
	const closed = { shops: [{ ...SHOP, ready: false }] };
	assert.match(x402({ ...closed, ways: { x402: { translate: 50_000 } } }).text, /No payment can be taken over x402 yet, so nothing is sold there\. It needs EVM_PAYEE_ADDRESS ?, CDP_API_KEY_ID ? and CDP_API_KEY_SECRET ?\(Keys tab\)\./);
	assert.equal(x402(closed).warned, false);
	// Without an AI key that works for it.
	const ways = { x402: { translate: 50_000 } };
	const notReady = x402({ ways, shops: [{ ...SHOP, runs: { translate: { micros: 50_000, not: "house" } } }] });
	const why = "is not sold over x402 right now: it needs an AI account of this site with a model picked, and none that can begin it now is used for these runs. Set it up in step 4.";
	assert.ok(notReady.text.includes(`“Translate text” ${why}`), notReady.text);
	const machine = (not: "house" | "secret") => x402({ aiSteps: [], ways, shops: [{ ...SHOP, runs: { translate: { micros: 50_000, not } } }] }).text;
	assert.match(machine("house"), /right now: it needs a machine account of this site, and none that can begin it now is used for these runs\./);
	assert.match(machine("secret"), /right now: it runs on this site's machines, which take such work only when GHL_WORKFLOW_ACTION_SECRET is set\. The Webhooks tab says how to make it\./);
	// Too many are going on at this moment, or were lost: then since when, until when, why, and the button.
	const state: PaidWayState = { lost: 21, going: 1, paid: 3, closed: true, since: "2026-12-29T10:00:00.000Z", until: "2026-12-30T10:00:00.000Z" };
	const said = (over: Partial<PaidWayState>) => x402({ ways, shops: [{ ...SHOP, runs: { translate: { micros: 50_000, not: "closed" } }, state: { ...state, ...over } }] }).text;
	assert.match(said({}), /Since Dec \d+, 2026, \d+:\d\d [AP]M no run is started over x402, whoever orders it, and none is offered\. In the last 24 hours this site worked for 21 runs that brought nothing in: they gave nothing, their buyer went away, or they were not paid for\. 3 were paid for\. Runs start again by themselves when enough of those are a day old, at the latest Dec \d+, 2026, \d+:\d\d [AP]M\. Look at them under Charges first\. When you start runs again now, those count only for who ordered them, and no longer for everybody\. Start runs over x402 again/);
	assert.match(said({ paid: 0 }), /None was paid for\./);
	assert.match(said({ lost: 15, going: 5, since: null, until: null }), /No more runs are started over x402 at this moment: 5 are going on, and 15 of the last 24 hours brought nothing in\. They are started again when some have ended\./);
	assert.doesNotMatch(said({ since: null, until: null }) + said({ closed: false, since: null, until: null }), /Start runs over/);
	assert.doesNotMatch(said({ closed: false, since: null, until: null }), /are started|is started/);
	// Its price alone makes this site's AI something that is sold.
	const noAi = /An AI account is to write .*but there is no AI key that works/;
	assert.match(words(page({ ways: { x402: { translate: 50_000 } } })), noAi);
	assert.doesNotMatch(words(page({ ways: { x402: { translate: null } } })), noAi);
	assert.doesNotMatch(words(page({ ways: { x402: { translate: 50_000 } }, house: [houseView("anthropic", { details: { [DEFAULT_MODEL_DETAIL]: "claude-haiku-9" } })] })), noAi);
});

test("each way to sell a run is described, and its runs are named, for the page", () => {
	for (const way of OTHER_WAYS) {
		assert.ok(way.shop?.about && way.shop.orders.startsWith("/") && way.shop.paidTo, way.id);
		assert.ok(way.runs.length > 0, way.id);
	}
	assert.equal(new Set(PAID_WAYS.map((way) => way.id)).size, PAID_WAYS.length);
	const both = words(page({ prices: PRICES, ways: Object.fromEntries(OTHER_WAYS.map((way) => [way.id, Object.fromEntries(way.runs.map((run) => [run, 50_000]))])) }));
	for (const way of OTHER_WAYS) assert.equal(both.split(`over ${way.label} ($)`).length - 1, way.runs.length, way.id);
});

const x402Of = (view: PaidAdminView) => view.shops.find((shop) => shop.way === "x402");

test("the view: whether a payment can be taken over x402, which made-up settings do not make so", async () => {
	const shop = async () => {
		const seen = x402Of(await viewOf({ settings: SELLS, tables: { ghl_workflow_backends: [CLAUDE] } }));
		return seen && { ...seen, runs: { translate: seen.runs.translate } };
	};
	const off = { ...SHOP, ready: false, runs: { translate: { micros: 20_000, not: "payment" } } };
	assert.deepEqual(await shop(), off);
	Object.assign(process.env, X402_KEYS);
	assert.deepEqual(await shop(), { ...SHOP, state: { lost: 0, going: 0, paid: 0, closed: false, since: null, until: null } });
	// What the shop's code puts in place of settings that are not there (integrations/agentcash/router.ts).
	process.env.CDP_API_KEY_SECRET = "placeholder";
	assert.deepEqual(await shop(), off);
});

test("the view: why nothing is sold over x402, as it is at this moment, and one change that starts the runs again", async () => {
	Object.assign(process.env, X402_KEYS);
	const { db } = site({ settings: SELLS, tables: { ghl_workflow_backends: [CLAUDE], paid_runs: lost(19) } });
	const shop = async () => x402Of((await get()).json as unknown as PaidAdminView) ?? assert.fail("no x402");
	assert.equal((await shop()).runs.translate?.not, null);
	db.tables.paid_runs.push(...lost(20).slice(19));
	const { runs, state } = await shop();
	assert.deepEqual([runs.translate?.not, state?.lost, state?.since, state?.until], ["closed", 20, db.tables.paid_runs[19].updated_at, new Date(Date.parse(String(db.tables.paid_runs[0].created_at)) + 24 * HOUR).toISOString()]);
	db.tables.ghl_workflow_backends.length = 0;
	assert.equal((await shop()).runs.translate?.not, "house");
	db.tables.ghl_workflow_backends.push(CLAUDE);

	const { status, json } = await put({ way: { id: "x402", do: "open" } });
	const after = x402Of(json as unknown as PaidAdminView);
	assert.deepEqual([status, after?.runs.translate?.not, after?.state?.lost], [200, null, 0]);
	assert.equal(db.tables.paid_runs.length, 20, "they are still there, and count for who ordered them");
	db.rpc.open_paid_way = () => {
		throw new Error("the database is busy");
	};
	assert.equal(await refused({ way: { id: "x402", do: "open" } }), "x402 not opened again: the database is busy");
});

test("a run whose payment is not known is settled once, by who has looked, and none that is known or going on", async () => {
	const { db } = site({ tables: { paid_runs: [unclear(), unclear({ id: RUN, error: null, sent_at: ago(0) }), charge({ id: "22222222-2222-4222-8222-222222222222", status: "sending" })] } });
	const ids = db.tables.paid_runs.map((r) => String(r.id));
	const NOT = /^Nothing was changed\. The payment of this run is being collected right now, or it is known already how it ended/;
	assert.match(await refused({ charge: { id: ids[1], do: "paid" } }), NOT, "it is being collected");
	assert.match(await refused({ charge: { id: ids[2], do: "unpaid" } }), NOT, "HighLevel's charges have rules of their own");
	const { json } = await put({ charge: { id: ids[0], do: "unpaid" } });
	const now = (json as unknown as PaidAdminView).charges.find((c) => c.id === ids[0]);
	assert.deepEqual([now?.status, now?.error], ["released", "This site's owner looked: the payment was not made."]);
	assert.match(await refused({ charge: { id: ids[0], do: "paid" } }), NOT);
	db.tables.paid_runs[1].error = "The payment service did not say";
	assert.equal((await put({ charge: { id: ids[1], do: "paid" } })).status, 200);
	assert.deepEqual(db.tables.paid_runs.map((r) => r.status), ["released", "charged", "sending"]);
});

test("the page: a run bought over x402 shows who paid and how, and has nothing to cancel", async () => {
	const view = await viewOf({ tables: { paid_runs: [charge(), bought(), unclear({ id: "44444444-4444-4444-8444-444444444444", created_at: "2026-12-29T09:00:00.000Z" }), bought({ id: "55555555-5555-4555-8555-555555555555", status: "released", ran: true, charge_id: null, error: "The payment was not made: insufficient_funds.", created_at: "2026-12-29T08:00:00.000Z" })] } });
	assert.deepEqual(view.charges.slice(0, 2).map((c) => [c.way, c.payer, c.locationName, c.locationId, c.actionName, c.micros]).sort(), [["highlevel", null, "North Dental", "loc1", "Render a template", 100_000], ["x402", WALLET, null, null, "Translate text", 100_000]]);
	const html = page(view);
	const rows = [...html.matchAll(/<tr [^>]*border-t[^>]*>.*?<\/tr>/g)].map((m) => words(m[0]).trim());
	const x402 = rows.filter((row) => row.includes(WALLET));
	assert.equal(x402.length, 3);
	for (const row of x402) assert.doesNotMatch(row, /Cancel|Try again|HighLevel/);
	assert.match(x402[0], new RegExp(`x402 ${WALLET} Translate text AI \\$0\\.10 2 × \\$0\\.05 Paid 0xfeed$`));
	assert.match(x402[1], /Finished\. Whether it was paid is not known\. Look for the payment in the wallet in EVM_PAYEE_ADDRESS, then say here what you found\. That moves no money\. The payment service did not say .* It was paid It was not paid$/);
	assert.doesNotMatch(x402[0] + x402[2], /It was (not )?paid/);
	assert.match(x402[2], /Nothing is charged for this run\. It had used this site's machine or AI\. The payment was not made: insufficient_funds\./);
	assert.match(words(html), /A run sold over x402 is paid straight into the wallet in EVM_PAYEE_ADDRESS\. It cannot be cancelled here: to give the money back, send it from there\./);
	assert.doesNotMatch(words(page({ charges: view.charges.filter((c) => c.way === "highlevel") })), /A run sold over x402/);
	// Asked for all the same, it is not one that HighLevel charged.
	const { db } = site({ tables: { paid_runs: [bought({ status: "sending", charge_id: null })] } });
	assert.match(await refused({ charge: { id: bought().id, do: "cancel" } }), /There is no such run/);
	assert.match(await refused({ charge: { id: bought().id, do: "retry" } }), /Only a charge that has not gone through/);
	assert.equal(db.tables.paid_runs[0].status, "sending");
});

test("the page says which runs the list of charges holds, as it is read", async () => {
	const older = Array.from({ length: 1_150 }, (_, n) => charge({ id: `older-${n}`, status: n % 2 ? "owed" : "charged", created_at: new Date(Date.parse("2026-12-01T00:00:00Z") - n * 60_000).toISOString() }));
	const oldest = unclear({ created_at: "2026-10-01T00:00:00.000Z" });
	const { db } = site({ tables: { paid_runs: [...older, oldest, bought({ id: RUN, created_at: "2026-10-01T00:00:00.000Z" })] } });
	const listed = (await listPaidRuns(db.client)) ?? [];
	assert.deepEqual([listed.filter((c) => c.status === "charged").length, listed.filter((c) => c.status === "owed").length], [50, 575], "the newest 100 of all, and every older one that is owed");
	assert.deepEqual(listed.filter((c) => c.way === "x402").map((c) => c.id), [oldest.id], "and one of x402 of which nobody knows whether it was paid");
	assert.match(words(page({})), /The newest 100 paid runs, and the older ones that are still running, whose charge HighLevel has not taken yet, or of which it is not known whether they were paid, at most 1,000 of those\. While a run says “Not paid yet”, no new paid run starts at its location\./);
});

// ── The page in /admin, worked in on its routes ─────────────────────────────

const SET = { ...ACCOUNT, workflowPaid: true, workflowPaidPrices: PRICES, workflowPaidMeter: METER };

/** The tab as the owner has it open. */
async function opened(t: TestContext, over: Parameters<typeof site>[0] = {}) {
	process.env.GHL_CLIENT_ID = "app123-client";
	const at = site({ settings: SET, ...over });
	const tab = await mount(t, createElement(PaidWorkflowsSection));
	const section = (title: string) => [...tab.root.querySelectorAll("section")].find((s) => s.querySelector("h2")?.textContent === title) ?? assert.fail(`no section "${title}"`);
	const setting = (key: string) => at.db.tables.site_settings.find((r) => r.key === key) as { value: never };
	/** The next change is written, and then the page cannot be read any more. */
	const lostAfterWriting = () => {
		let written = false;
		at.state.trouble = (table, method) => {
			// Asked as a POST, this one only reads.
			written ||= method !== "GET" && table !== "paid_account_load";
			return written && method === "GET" && table === "ghl_workflow_backends";
		};
	};
	return { ...at, ...tab, section, setting, lostAfterWriting };
}

/** The rows of the runs at this location, by its name or id. */
const rowsAt = (root: Element, location: string) => [...root.querySelectorAll("tbody tr")].filter((tr) => tr.children[1].textContent?.includes(location));

const NOT_READ_AGAIN = "That went through, but this page could not be read again. Reload it to see how things are now.";

test("in the page: a save lays what was typed over the settings as they are then, not as they were when the page was read", async (t) => {
	const { db, sent, setting, house, field, type, press, button, section, said } = await opened(t, { tables: { ghl_workflow_backends: [connection("clore", { details: { keep: "0", max: "2", cap: "50" } })] } });
	// Another page of the owner's changed a price, the meter and the pool since.
	setting("workflowPaidPrices").value = { ...PRICES, voice: 90_000 } as never;
	setting("workflowPaidMeter").value = { ...METER, id: "meter-7654321" } as never;
	house()[0].details = { keep: "0", max: "4", cap: "80" };
	await type(field("Render a template"), "0.12");
	await type(field("Translate text"), "");
	await press(button("Save the prices"));
	const { translateAi: _none, ...others } = PRICES;
	assert.deepEqual(setting("workflowPaidPrices").value, { ...others, voice: 90_000, render: 120_000 });
	assert.deepEqual([field("Narrate text").value, said(section("1. Prices"))], ["0.09", ["Saved."]]);
	await type(field("Highest price"), "6");
	await press(button("Save the meter"));
	assert.deepEqual([setting("workflowPaidMeter").value, field("Meter id").value], [{ id: "meter-7654321", minMicros: 10_000, maxMicros: 6_000_000 }, "meter-7654321"]);
	await type(field("Keep ready"), "1");
	await press(button("Save"));
	assert.deepEqual([house()[0].details.keep, house()[0].details.max, house()[0].details.cap], ["1", "4", "80"]);
	assert.deepEqual([sent.length, db.tables.site_settings.length], [3, 4]);
});

test("in the page: who writes a step is chosen beside its price, and is saved with the prices", async (t) => {
	const { setting, tick, field, type, press, button, section, said } = await opened(t, { settings: { workflowPaid: true, workflowPaidMeter: METER, workflowPaidPrices: { copyMachine: 50_000 } } });
	const steps = () => setting("workflowPaidAiSteps")?.value as unknown;
	const prices = () => setting("workflowPaidPrices").value as WorkflowPrices;
	const save = () => press(button("Save the prices"));
	const one = section("1. Prices");
	const writer = (step: string, who: "own" | "account") => type(one.querySelector(`[aria-label="${step}: who writes it"]`) as HTMLSelectElement, who);
	const labels = () => [...one.querySelectorAll("label")].map((l) => l.textContent);
	const translate = "Translate text, for each language";
	await writer("Write a caption", "account");
	assert.deepEqual([field("Write a caption: the machine").value, field("Write a caption: the AI account").value], ["0.05", ""], "the machine's price stays");
	await type(field("Write a caption: the AI account"), "0.1");
	await type(field(translate), "0.02");
	// HighLevel's price is what it is now in the field, with whoever is chosen.
	await tick(field("Sell “Translate text” over x402"));
	assert.match(one.textContent ?? "", /For each language\. Empty: the same as HighLevel's, \$0\.02\./);
	await writer(translate, "account");
	assert.equal(field(translate).value, "", "an account's price is another one");
	assert.match(one.textContent ?? "", /That has no price for a run above, so type one here to sell it\./);
	await writer(translate, "own");
	await save();
	assert.deepEqual([steps(), prices(), said(one)], [["copy"], { copyMachine: 50_000, copyAi: 100_000, translateMachine: 20_000 }, ["Saved."]]);
	// Another page of the owner's gave clip ideas to an account since: what is chosen here is laid over that.
	setting("workflowPaidAiSteps").value = ["copy", "clips"] as never;
	await writer("Write a caption", "own");
	assert.ok(labels().includes("Write a caption") && !labels().includes("Write a caption: the AI account"));
	await save();
	assert.deepEqual([steps(), prices().copyAi], [["clips"], 100_000], "the account's price is kept for when it writes again");
});

test("in the page: what a model writes can have a price for each minute too, for a translation's languages together", async (t) => {
	const { setting, field, type, press, button, section, said } = await opened(t, { settings: { workflowPaid: true, workflowPaidMeter: METER, workflowPaidPrices: { translateMachine: 20_000, copyMachine: 50_000 }, workflowPaidAiSteps: [] } });
	const prices = () => setting("workflowPaidPrices").value as WorkflowPrices;
	const one = () => section("1. Prices");
	const choose = (step: string, what: string, value: string) => type(one().querySelector(`[aria-label="${step}: ${what}"]`) as HTMLSelectElement, value);
	const labels = () => [...one().querySelectorAll("label")].map((l) => l.textContent);
	const translate = "Translate text, for each language";
	const option = one().querySelector(`[aria-label="${translate}: what the price is for"] option`);
	assert.equal(option?.textContent, "for each language");
	assert.match(words(one().innerHTML), /At the saved prices one run costs \$0\.02 to \$0\.05 \(a translation: for each language\)\./);
	await choose(translate, "what the price is for", "minute");
	assert.ok(labels().includes("Translate text") && !labels().includes(translate), "its price is not for a language any more");
	assert.match(one().textContent ?? "", /Up to 5,000 characters, into all languages of the run together\./);
	await type(field("Highest for a run"), "1");
	await press(button("Save the prices"));
	assert.match(said(one()).join(), /“Translate text: lowest for a run” needs an amount in dollars above 0/);
	await type(field("Lowest for a run"), "0.02");
	await press(button("Save the prices"));
	assert.deepEqual([prices(), said(one())], [{ translateMachine: { minute: 20_000, least: 20_000, most: 1_000_000 }, copyMachine: 50_000 }, ["Saved."]]);
	assert.match(words(one().innerHTML), /At the saved prices one run costs \$0\.02 to \$1\.00\./);
	// An AI account's price is for a run, and has no place beside one by the minute.
	await choose("Write a caption", "who writes it", "account");
	const beside = () => /Not offered beside a price for each minute of the machine: this one is for a run\./.test(one().textContent ?? "");
	assert.equal(beside(), false);
	await choose("Write a caption", "what the price is for", "minute");
	assert.equal(beside(), true);
});

test("in the page: a render's price is changed to one for each minute, and back to one for each run", async (t) => {
	const { sent, setting, field, type, press, button, section, said } = await opened(t);
	const render = () => (setting("workflowPaidPrices").value as WorkflowPrices).render;
	const save = () => press(button("Save the prices"));
	const priceFor = (what: "run" | "minute") => type(section("1. Prices").querySelector('[aria-label="Render a template: what the price is for"]') as HTMLSelectElement, what);
	const labels = () => [...section("1. Prices").querySelectorAll("label")].map((l) => l.textContent);
	assert.ok(!labels().includes("Lowest for a run ($)"));
	await priceFor("minute");
	assert.deepEqual(labels().filter((l) => l?.endsWith("for a run ($)")), ["Lowest for a run ($)", "Highest for a run ($)"], "of this step alone");
	await save();
	assert.match(said(section("1. Prices")).join(), /“Render a template: lowest for a run” needs an amount in dollars above 0/);
	await type(field("Lowest for a run"), "3");
	await type(field("Highest for a run"), "2");
	await save();
	assert.match(said(section("1. Prices")).join(), /“Render a template”: the lowest price for a run is above the highest\./);
	assert.deepEqual([render(), sent.length], [100_000, 0], "nothing was saved");
	await type(field("Lowest for a run"), "0.05");
	await save();
	assert.deepEqual([render(), said(section("1. Prices"))], [{ minute: 100_000, least: 50_000, most: 2_000_000 }, ["Saved."]]);
	assert.match(words(section("1. Prices").innerHTML), /At the saved prices one run costs \$0\.02 to \$2\.00/);
	await type(field("Highest for a run"), "4");
	await save();
	assert.deepEqual(render(), { minute: 100_000, least: 50_000, most: 4_000_000 });
	await priceFor("run");
	await save();
	assert.equal(render(), 100_000);
	await priceFor("minute");
	await type(field("Render a template"), "");
	await save();
	assert.equal(render(), undefined, "left empty it is not offered");
});

const BY_MINUTE = { minute: 1_200_000, least: 10_000, most: 2_000_000 };
for (const [title, here, elsewhere, typed, saved] of [
	["for each run", 100_000, BY_MINUTE, "0.15", 150_000],
	["for each minute", BY_MINUTE, 100_000, "1.50", { ...BY_MINUTE, minute: 1_500_000 }],
] as const) {
	test(`in the page: an amount that was typed ${title} is saved as that, when another page made it a price of the other kind`, async (t) => {
		const { setting, field, type, press, button } = await opened(t, { settings: { ...SET, workflowPaidPrices: { ...PRICES, render: here } } });
		setting("workflowPaidPrices").value = { ...PRICES, render: elsewhere, voice: 90_000 } as never;
		await type(field("Render a template"), typed);
		await press(button("Save the prices"));
		assert.deepEqual(setting("workflowPaidPrices").value, { ...PRICES, render: saved, voice: 90_000 }, "and the price that was not touched is the other page's");
	});
}

test("in the page: a meter is saved with the limits that were shown with it, and nothing is saved over settings that cannot be read", async (t) => {
	const { sent, state, setting, field, type, press, button, section, said } = await opened(t);
	setting("workflowPaidMeter").value = { id: "meter-7654321", minMicros: 20_000, maxMicros: 90_000 } as never;
	await type(field("Meter id"), "meter-of-my-own");
	await press(button("Save the meter"));
	assert.deepEqual(setting("workflowPaidMeter").value, { ...METER, id: "meter-of-my-own" });
	// Through another server the prices were changed. This one cannot read the settings, and remembers the old ones.
	setting("workflowPaidPrices").value = { ...PRICES, voice: 90_000 } as never;
	state.trouble = (table, method) => table === "site_settings" && method === "GET";
	sent.length = 0;
	await type(field("Render a template"), "0.12");
	await press(button("Save the prices"));
	assert.deepEqual([sent, setting("workflowPaidPrices").value], [[], { ...PRICES, voice: 90_000 }]);
	assert.equal(said(section("1. Prices")).length, 1, "and the page says that it was not saved");
	assert.equal(field("Render a template").value, "0.12");
});

test("in the page: a step gets a meter of its own, which can be changed and taken out again", async (t) => {
	const { db, setting, field, type, press, button, section, said, focused } = await opened(t);
	const at = () => section("3. The meter in HighLevel");
	const own = () => at().querySelector('[data-meter="render"]') as HTMLElement;
	const inOwn = (label: string) => field(label, own());
	const pressOwn = (name: string) => press(button(name, own()));
	const add = async () => {
		await type(field("What gets its own meter"), "render");
		await press(button("Add its meter"));
	};
	await add();
	assert.equal(focused(), inOwn("Meter id"), "the field to fill in next");
	await pressOwn("Do not add it");
	assert.deepEqual([own(), focused()], [null, field("What gets its own meter")]);
	await add();
	await type(inOwn("Meter id"), "meter-render-1");
	await type(inOwn("Lowest price"), "0.05");
	await type(inOwn("Highest price"), "2");
	// Another page gave another step one since.
	const copy = { ...METER, id: "meter-copy-01" };
	setting("workflowPaidMeter").value = { ...METER, id: "meter-7654321" } as never;
	db.tables.site_settings.push({ key: "workflowPaidMeters", value: { copy } });
	await pressOwn("Save the meter");
	const render = { id: "meter-render-1", minMicros: 50_000, maxMicros: 2_000_000 };
	assert.deepEqual(setting("workflowPaidMeters").value, { copy, render });
	assert.equal((setting("workflowPaidMeter").value as { id: string }).id, "meter-7654321", "the one for all is left alone");
	assert.deepEqual([said(own()), at().querySelectorAll("[data-meter]").length], [["Saved."], 2]);
	assert.ok(![...(field("What gets its own meter") as unknown as HTMLSelectElement).options].some((o) => ["render", "copy"].includes(o.value)));
	await type(inOwn("Highest price"), "3");
	await pressOwn("Save the meter");
	assert.equal((setting("workflowPaidMeters").value as { render: typeof METER }).render.maxMicros, 3_000_000);
	await pressOwn("Remove the meter");
	const removed = "Removed. “Render a template” is charged on the meter above again.";
	assert.deepEqual([setting("workflowPaidMeters").value, own(), said(at()), focused()?.textContent], [{ copy }, null, [removed], removed]);
});

test("in the page: the price of a workflow run itself is saved with the steps' prices, and its meter with those of its own", async (t) => {
	const { db, sent, setting, field, type, press, button, section, said } = await opened(t);
	const prices = section("1. Prices");
	const save = () => press(button("Save the prices"));
	const once = "Each workflow run, once";
	assert.equal(field(once).value, "");
	await type(field("Render a template"), "0.12");
	await save();
	assert.equal("workflowPaidRunMicros" in (sent.at(-1) as Row), false, "what was not touched is not sent");
	await type(field(once), "0.01");
	await save();
	assert.deepEqual([setting("workflowPaidRunMicros").value, field(once).value, said(prices)], [10_000, "0.01", ["Saved."]]);
	for (const wrong of ["0", "a penny"]) {
		await type(field(once), wrong);
		await save();
		assert.match(said(prices).join(), /“Each workflow run, once \(\$\)” needs an amount in dollars above 0/, wrong);
	}
	assert.equal(setting("workflowPaidRunMicros").value, 10_000);
	await type(field(once), "0.01");
	// Its own meter, picked beside the steps'.
	const at = section("3. The meter in HighLevel");
	const own = () => at.querySelector('[data-meter="run"]') as HTMLElement;
	await type(field("What gets its own meter"), "run");
	await press(button("Add its meter"));
	await type(field("Meter id", own()), "meter-of-runs");
	await type(field("Lowest price", own()), "0.01");
	await type(field("Highest price", own()), "0.01");
	await press(button("Save the meter", own()));
	const meter = { id: "meter-of-runs", minMicros: 10_000, maxMicros: 10_000 };
	assert.deepEqual([setting("workflowPaidRunMeter").value, said(own()), db.tables.site_settings.some((r) => r.key === "workflowPaidMeters")], [meter, ["Saved."], false]);
	await press(button("Remove the meter", own()));
	assert.deepEqual([setting("workflowPaidRunMeter")?.value ?? null, own(), said(at)], [null, null, ["Removed. “Each workflow run” is charged on the meter above again."]]);
	await type(field(once), " ");
	await save();
	assert.deepEqual([setting("workflowPaidRunMicros")?.value ?? null, field(once).value], [null, ""]);
});

test("in the page: a run is sold over x402 for HighLevel's price or its own, saved with the prices", async (t) => {
	const { sent, setting, tick, field, type, press, button, section, said } = await opened(t);
	const x402 = () => setting("workflowPaidWays")?.value as unknown;
	const save = () => press(button("Save the prices"));
	const own = "Translate text over x402";
	await tick(field("Sell “Translate text” over x402"));
	assert.equal(field(own).value, "");
	await save();
	assert.deepEqual([x402(), sent.length, said(section("1. Prices"))], [{ x402: { translate: null } }, 1, ["Saved."]]);
	// Another page of the owner's gave it a price since. A price of HighLevel's typed here leaves that alone.
	setting("workflowPaidWays").value = { x402: { translate: 70_000 } } as never;
	await type(field("Render a template"), "0.12");
	await save();
	assert.deepEqual([x402(), field(own).value], [{ x402: { translate: 70_000 } }, "0.07"]);
	await type(field(own), "0");
	await save();
	assert.match(said(section("1. Prices")).join(), /“Translate text over x402 \(\$\)” needs an amount in dollars above 0/);
	assert.deepEqual(x402(), { x402: { translate: 70_000 } });
	await type(field(own), "0.05");
	await save();
	assert.deepEqual(x402(), { x402: { translate: 50_000 } });
	await type(field(own), " ");
	await save();
	assert.deepEqual(x402(), { x402: { translate: null } });
	await tick(field("Sell “Translate text” over x402"));
	assert.equal([...section("1. Prices").querySelectorAll("label")].some((l) => l.textContent?.startsWith(own)), false);
	await save();
	assert.equal(x402(), undefined);
});

test("in the page: a change that went through and could not be read again is not shown as one that failed", async (t) => {
	const { db, setting, house, field, type, press, button, section, root, lostAfterWriting } = await opened(t, { tables: { ghl_workflow_backends: [connection("clore", { details: { keep: "0", max: "2" } })], paid_runs: [charge({ status: "due", attempts: 0, charge_id: null })] } });
	const lines = (within: Element) => [...within.querySelectorAll('[role="status"], [role="alert"]')].map((m) => [m.getAttribute("role"), m.textContent]);
	lostAfterWriting();
	await type(field("Render a template"), "0.12");
	await press(button("Save the prices"));
	assert.equal((setting("workflowPaidPrices").value as WorkflowPrices).render, 120_000);
	assert.deepEqual([lines(section("1. Prices")), field("Render a template").value], [[["status", NOT_READ_AGAIN]], "0.12"]);
	lostAfterWriting();
	await type(field("At most"), "5");
	await press(button("Save"));
	assert.equal(house()[0].details.max, "5");
	assert.deepEqual(lines(section("4. This site's machines and AI")), [["status", NOT_READ_AGAIN]]);
	lostAfterWriting();
	await press([...root.querySelectorAll("button")].find((b) => b.textContent === "Cancel this charge") as HTMLButtonElement);
	await press(button("Yes, cancel it"));
	assert.equal(db.tables.paid_runs[0].status, "released");
	assert.deepEqual(lines(section("Charges")), [["status", NOT_READ_AGAIN]]);
});

test("in the page: what came of cancelling a charge, or of sending it again, stands in its row, and the focus stays there", async (t) => {
	const due = charge({ status: "due", attempts: 0, charge_id: null });
	// The app is gone from loc2: a charge there cannot be asked about or sent.
	const owed = charge({ id: "22222222-2222-4222-8222-222222222222", status: "owed", charge_id: null, location_id: "loc2", created_at: "2026-12-29T09:00:00.000Z", error: "HighLevel answered 400: Wallet is empty" });
	const { db, root, press, focused, said } = await opened(t, { tables: { paid_runs: [due, owed] } });
	const row = (location: string) => rowsAt(root, location)[0] ?? assert.fail(`no run at ${location}`);
	const pressed = (location: string, name: string) => press([...row(location).querySelectorAll("button")].find((b) => b.textContent === name) ?? assert.fail(`no "${name}"`));
	/** What has the focus, when it is something in this run's row. */
	const focusAt = (location: string) => (row(location).contains(focused()) ? focused()?.textContent : null);

	await pressed("North Dental", "Cancel this charge");
	assert.equal(focusAt("North Dental"), "Keep it");
	await pressed("North Dental", "Keep it");
	assert.equal(focusAt("North Dental"), "Cancel this charge");
	await pressed("North Dental", "Cancel this charge");
	await pressed("North Dental", "Yes, cancel it");
	assert.deepEqual([said(row("North Dental")), said(row("loc2")), focusAt("North Dental")], [["Cancelled."], [], "Cancelled."]);

	await pressed("loc2", "Try again now");
	const why = String(db.tables.paid_runs[1].error);
	assert.notEqual(why, owed.error);
	assert.deepEqual([said(row("loc2")), said(row("North Dental")), row("loc2").textContent?.split(why).length], [[why], [], 2], "said once, in its own row");
	assert.equal(focusAt("loc2"), "Try again now");

	// Cancelled without HighLevel being asked: the row says so too.
	await pressed("loc2", "Cancel this charge");
	await pressed("loc2", "Yes, cancel it");
	assert.equal(db.tables.paid_runs[1].status, "released");
	assert.match(row("loc2").textContent ?? "", /HighLevel could not be asked, because Action Editor is not installed at the location any more\. Should HighLevel show this charge, give it back there\./);
	assert.deepEqual([said(row("loc2")), focusAt("loc2")], [["Cancelled."], "Cancelled."]);
});

test("in the page: on a site with a name of its own, what there is to do and the question before a charge is cancelled say that name", async (t) => {
	const product = pageSite.publicSite();
	const read = async (t: TestContext, name: string) => {
		pageSite.setPublicSite({ ...product, name });
		const { root, press } = await opened(t, { tables: { paid_runs: [charge({ status: "owed", charge_id: null, error: "HighLevel answered 400: Wallet is empty" })] } });
		await press([...rowsAt(root, "North Dental")[0].querySelectorAll("button")].find((b) => b.textContent === "Cancel this charge") ?? assert.fail("nothing to cancel"));
		return root.textContent ?? "";
	};
	const texts: string[] = [];
	try {
		// The choice in the step is named as options.ts names it.
		for (const name of ["Action Editor", "Acme Video"]) await t.test(name, async (t) => void texts.push(await read(t, name)));
	} finally {
		pageSite.setPublicSite(product);
	}
	const [asProduct, own] = texts;
	for (const part of ["5. Locations that already have Acme Video", "“Acme Video's machines (paid)” chosen under Where it runs", "in Acme Video's settings in HighLevel", "as long as Acme Video is still installed at that location"]) assert.ok(own.includes(part), part);
	assert.equal(own.replaceAll("Acme Video", "Action Editor"), asProduct);
	assert.doesNotMatch(own, /Action Editor/);
});

test("in the page: a cancelled run that the list leaves out from then on stays, with what came of it", async (t) => {
	const newer = Array.from({ length: 100 }, (_, n) => charge({ id: `newer-${n}`, created_at: new Date(Date.parse("2026-12-29T12:00:00Z") + n * 1_000).toISOString() }));
	const old = charge({ status: "due", attempts: 0, charge_id: null, location_id: "loc2" });
	const { root, press, button, said } = await opened(t, { tables: { paid_runs: [old, ...newer] } });
	const [row] = rowsAt(root, "loc2");
	await press([...row.querySelectorAll("button")][0]);
	await press(button("Yes, cancel it"));
	assert.deepEqual([rowsAt(root, "loc2").map((tr) => said(tr)), rowsAt(root, "").length], [[["Cancelled."]], 101]);
	await press(button("Refresh"));
	assert.deepEqual([rowsAt(root, "loc2").length, rowsAt(root, "").length], [0, 100]);
});

test("in the page: what the owner found out about a payment over x402 is said in the run's row, however old it is", async (t) => {
	const newer = Array.from({ length: 100 }, (_, n) => charge({ id: `newer-${n}` }));
	const { root, press, focused, said, sent } = await opened(t, { tables: { paid_runs: [unclear({ created_at: "2026-10-01T00:00:00.000Z" }), ...newer] } });
	const row = () => rowsAt(root, WALLET)[0] ?? assert.fail("it is gone from the list");
	await press([...row().querySelectorAll("button")].find((b) => b.textContent === "It was paid") ?? assert.fail("no button"));
	assert.deepEqual(sent, [{ charge: { id: unclear().id, do: "paid" } }]);
	assert.deepEqual([said(row()), row().querySelectorAll("button").length, focused()?.textContent], [["Written down as paid."], 0, "Written down as paid."]);
	assert.match(row().textContent ?? "", /Paid.*This site's owner looked: the payment was made\./);
});

test("in the page: runs over x402 are started again after too many brought nothing in, and what was typed stays", async (t) => {
	Object.assign(process.env, X402_KEYS);
	const { sent, field, type, press, button, section, said, focused, state } = await opened(t, { settings: { ...SET, ...SELLS }, tables: { ghl_workflow_backends: [CLAUDE], paid_runs: lost() } });
	await type(field("Render a template"), "0.12");
	const open = "Start runs over x402 again";
	state.trouble = (table) => table === "open_paid_way";
	await press(button(open));
	assert.match(said(section("1. Prices")).join(), /^x402 not opened again: /);
	state.trouble = () => false;
	await press(button(open));
	assert.deepEqual(sent, [{ way: { id: "x402", do: "open" } }, { way: { id: "x402", do: "open" } }], "and the prices are not saved with it");
	assert.deepEqual([said(section("1. Prices")), focused()?.textContent], [["Runs over x402 are started again."], "Runs over x402 are started again."]);
	assert.doesNotMatch(section("1. Prices").textContent ?? "", /no run is started|Start runs over/);
	assert.equal(field("Render a template").value, "0.12");
});

test("in the page: an AI key's model is asked for only when it has none, and the focus goes on to what is next", async (t) => {
	const { house, field, type, press, button, section, said, focused } = await opened(t);
	const ai = () => section("4. This site's machines and AI");
	/** Another key for the account that is there. */
	const replace = async (key: string) => {
		const own = ai().querySelector('form[aria-label="Claude (Anthropic)"]') as Element;
		await type(field("Another key", own), key);
		await press(button("Check and save", own));
	};
	await type(field("Claude (Anthropic) API key"), CLAUDE_KEY);
	await press(button("Check and save", ai().querySelector('form[aria-label="Add an AI account"]') as Element));
	assert.deepEqual([said(ai()), focused()?.textContent], [["Saved. Now pick its model above."], "Saved. Now pick its model above."]);
	await press(button("Pick a model"));
	assert.ok(focused() === field("Model for paid runs"), "the list has the focus");
	await type(field("Model for paid runs"), "claude-haiku-9");
	await press(button("Use this model"));
	assert.deepEqual([focused()?.textContent, house()[0].details[DEFAULT_MODEL_DETAIL]], ["Change the model", "claude-haiku-9"]);
	await replace(CLAUDE_KEY);
	assert.equal(house()[0].details[DEFAULT_MODEL_DETAIL], "claude-haiku-9", "its model is kept");
	await replace(OTHER_CLAUDE_KEY);
	assert.match(ai().textContent ?? "", /No model is picked, so no paid run uses this key\./, "it cannot use that one");
	await press(button("Remove this account: Claude (Anthropic)"));
	assert.deepEqual([house().length, said(ai()).at(-1), focused()?.textContent], [0, "Removed.", "Removed."]);
});

/** Three machine accounts and two for AI, as they are connected. */
const FIVE = [
	connection("clore", { details: { keep: "0", max: "2" }, created_at: "2026-12-01T00:00:00Z" }),
	connection("huggingface", { details: { space: "acme/action-editor-workflows-house" }, created_at: "2026-12-02T00:00:00Z" }),
	connection("huggingface", { key_id: "0123456789", key_name: "Second", hint: "…2222", created_at: "2026-12-03T00:00:00Z" }),
	connection("openai", { details: { [DEFAULT_MODEL_DETAIL]: "gpt-9" }, created_at: "2026-12-04T00:00:00Z" }),
	{ ...CLAUDE, created_at: "2026-12-05T00:00:00Z" },
];
const HF2 = "huggingface:0123456789";

test("in the page: a key and a limit saved together leave alone what is switched at another account while the key is checked", async (t) => {
	const { setting, field, type, press, button, section } = await opened(t, { tables: { ghl_workflow_backends: FIVE.map((b) => ({ ...b })) } });
	const card = (ref: string) => section("4. This site's machines and AI").querySelector(`[data-account="${ref}"]`) as Element;
	const saved = () => setting("workflowPaidAccounts")?.value as PaidAccounts | undefined;
	// Clore takes its time.
	const { fetch } = globalThis;
	let asked = () => {};
	let answer = () => {};
	const [checking, checked] = [new Promise<void>((done) => (asked = done)), new Promise<void>((done) => (answer = done))];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		if (/api\.clore\.ai/.test(input instanceof Request ? input.url : String(input))) {
			asked();
			await checked;
		}
		return fetch(input, init);
	}) as typeof fetch;
	await type(field("Another key", card("clore")), CLORE_KEY);
	await type(field("Most runs a month", card("clore")), "50");
	const saving = press(button("Check and save", card("clore")));
	await checking;
	const use = card("huggingface").querySelector('[data-do="use"]') as HTMLInputElement;
	assert.equal(use.disabled, false, "only the form is busy");
	// Plainly, inside the press that still goes on: two of the page's helpers cannot wait at once.
	use.click();
	for (let n = 0; n < 400 && !saved()?.rules?.huggingface; n++) await new Promise((done) => setTimeout(done, 5));
	assert.deepEqual(saved()?.rules, { huggingface: { off: true } });
	answer();
	await saving;
	assert.deepEqual(saved()?.rules, { huggingface: { off: true }, clore: { runs: 50 } });
});

test("in the page: accounts are put in an order, switched off and limited, each laid over what is saved by then", async (t) => {
	const { setting, tick, field, type, press, button, section, said, focused } = await opened(t, { tables: { ghl_workflow_backends: FIVE } });
	const four = section("4. This site's machines and AI");
	const card = (ref: string) => four.querySelector(`[data-account="${ref}"]`) ?? assert.fail(`no account ${ref}`);
	const listed = () => [...four.querySelectorAll("ol")].map((ol) => [...ol.children].map((li) => li.getAttribute("data-account")));
	const saved = () => setting("workflowPaidAccounts")?.value as PaidAccounts | undefined;
	assert.deepEqual(listed(), [["clore", "huggingface", HF2], ["anthropic", "openai"]], "until something is set: by provider, and the oldest first");
	assert.deepEqual([button("Move up: Clore").disabled, button("Move down: Hugging Face: Second").disabled], [true, true]);

	await press(button("Move up: Hugging Face: Second"));
	assert.deepEqual([listed()[0], saved()], [["clore", HF2, "huggingface"], { order: ["clore", HF2, "huggingface"] }]);
	assert.equal(focused(), button("Move up: Hugging Face: Second"));
	await press(button("Move up: Hugging Face: Second"));
	assert.equal(focused(), button("Move down: Hugging Face: Second"), "it is the first now, so that is what can be pressed");
	await press(button("Move down: Claude (Anthropic)"));
	assert.deepEqual(listed(), [[HF2, "clore", "huggingface"], ["openai", "anthropic"]]);
	assert.deepEqual(new Set(saved()?.order), new Set([HF2, "clore", "huggingface", "openai", "anthropic"]));

	// Another page of the owner's set a limit since: a switch leaves it alone.
	setting("workflowPaidAccounts").value = { ...saved(), rules: { clore: { runs: 7 } } } as never;
	const use = () => card("clore").querySelector('[data-do="use"]') as HTMLInputElement;
	await tick(use());
	assert.deepEqual([saved()?.rules, use().checked, focused() === use()], [{ clore: { runs: 7, off: true } }, false, true]);
	assert.match(card("clore").textContent ?? "", /Runs this month: 0 of at most 7\. Not finished yet: 0\..*Runs that waited here went on to another account/);
	await tick(use());
	assert.deepEqual(saved()?.rules, { clore: { runs: 7 } });

	// What is sold over x402 is written on a machine or by an AI account, so either can be kept from it.
	assert.ok(field("x402", card("clore")) && field("HighLevel", card("clore")));
	const claude = () => card("anthropic");
	await tick(field("x402", claude()));
	assert.deepEqual([saved()?.rules?.anthropic, field("HighLevel", claude()).disabled], [{ ways: ["highlevel"] }, true], "the last one cannot be taken away");
	await tick(field("x402", claude()));
	assert.equal(saved()?.rules?.anthropic, undefined, "for all of them: nothing to say");

	const runs = () => field("Most runs a month", card(HF2));
	const save = () => press(button("Save", card(HF2)));
	for (const wrong of ["0", "1.5", "many", "1000001"]) {
		await type(runs(), wrong);
		await save();
		assert.deepEqual(said(card(HF2)), ["“Most runs a month” needs a whole number from 1 to 1,000,000, or nothing for no limit."], wrong);
	}
	await type(runs(), "1,200");
	await type(field("Name", card(HF2)), "Spare");
	await save();
	assert.deepEqual([saved()?.rules?.[HF2], card(HF2).querySelector("h4")?.textContent, said(card(HF2))], [{ runs: 1200 }, "Hugging Face: Spare", ["Saved."]]);
	await type(runs(), "");
	await save();
	assert.equal(saved()?.rules?.[HF2], undefined);
});

test("in the page: a second account at a provider needs a name, also when the first was connected in the meantime", async (t) => {
	const { house, field, type, press, button, section, said, root } = await opened(t);
	const four = section("4. This site's machines and AI");
	const form = () => four.querySelector('form[aria-label="Add a machine account"]') as HTMLFormElement;
	const add = async (key: string) => {
		await type(field("Clore API key", form()), key);
		await press(button("Check and save", form()));
	};
	assert.ok(form().closest("details")?.open, "with none yet, there is nothing else to do");
	house().push(connection("clore", { secret_sealed: "of-the-first", details: { keep: "0", max: "2" } }) as never);
	await add(CLORE_KEY);
	assert.deepEqual([said(four), house().map((r) => r.secret_sealed)], [["There is a Clore account already. Give this one a name."], ["of-the-first"]], "its key is not replaced");
	await type(field("Name of this account", form()), "Second");
	await add(CLORE_KEY);
	assert.deepEqual([said(four), house().map((r) => r.key_name)], [["Saved."], [null, "Second"]]);
	assert.equal(root.querySelectorAll('[data-account^="clore"]').length, 2);
});

test("in the page: one job keeps to accounts of its own, and goes by the lists again", async (t) => {
	const { setting, field, type, press, button, section, said } = await opened(t, { tables: { ghl_workflow_backends: FIVE } });
	const four = section("4. This site's machines and AI");
	const options = (label: string) => [...(field(label, four) as unknown as HTMLSelectElement).options].map((o) => o.textContent);
	const saved = () => setting("workflowPaidAccounts")?.value as PaidAccounts | undefined;
	assert.deepEqual(options("Job"), ["Choose one", "Render a template", "Generate videos in a pipeline", "Transcribe a source", "Narrate text", "Write a caption: the machine", "Write a caption: the AI", "Generate clip ideas: the machine", "Generate clip ideas: the AI", "Translate text"]);
	await type(field("Job", four), "voice");
	assert.deepEqual(options("First"), ["Choose one", "Clore", "Hugging Face", "Hugging Face: Second"]);
	assert.equal(button("Save its accounts").disabled, true);
	await type(field("First", four), HF2);
	assert.deepEqual(options("Then (2)"), ["Nobody else", "Clore", "Hugging Face"]);
	await type(field("Then (2)", four), "clore");
	await type(field("Then (3)", four), "huggingface");
	// Left out again, it takes along what came after it.
	await type(field("Then (2)", four), "");
	await type(field("Then (2)", four), "clore");
	await press(button("Save its accounts"));
	assert.deepEqual([saved(), said(four)], [{ jobs: { voice: [HF2, "clore"] } }, ["Saved."]]);
	assert.match(four.textContent ?? "", /Narrate text: Hugging Face: Second, then Clore/);
	await type(field("Job", four), "translateAi");
	assert.deepEqual(options("First"), ["Choose one", "Claude (Anthropic)", "OpenAI"], "an AI for what an AI does");
	await press(button("Go by the lists above again: Narrate text"));
	assert.deepEqual([saved(), said(four)], [undefined, ["Narrate text goes by the lists above again."]]);
});

test("the page: with one account of each kind there is nothing to put in an order, and each account says what is wrong with it", () => {
	const one = page({ house: [houseView("clore", { details: { keep: "0", max: "2" } }), houseView("anthropic", { details: { [DEFAULT_MODEL_DETAIL]: "claude-haiku-9" } })] });
	assert.doesNotMatch(one, /Move up|One job on accounts of its own/);
	const second = houseView("clore", { keyId: "0123456789", keyName: "Second", status: "needs_reconnect", message: "Clore.ai did not accept that key." });
	const late = houseView("huggingface", { details: { lateAt: String(Date.parse("2026-12-29T10:00:00Z")), minutesOutAt: String(Date.parse("2026-12-30T10:00:00Z")) } });
	const text = words(page({ house: [houseView("clore"), second, late], load: { clore: { open: 2, runs: 1_234 } }, accounts: { rules: { clore: { runs: 2_000 } } } }));
	inOrder(text, ["The Clore: Second key saved here does not work any more, so no paid run uses it.", "4. This site's machines and AI", "Runs this month: 1,234 of at most 2,000. Not finished yet: 2.", "Clore: Second", "It does not work any more.", "A run last went on from here to another account on Dec 29, 2026", "It last ran out of minutes for Hugging Face's graphics cards on Dec 30, 2026"]);
	// The switch it names is there under that name.
	assert.ok(read("app/(workspace)/workspace/settings/site/site-client.tsx").includes("This site runs work on its own machines"));
	assert.match(text, /People on the website never use them, with or without a plan\. What this site runs for them is set in the Site tab, with the switch “This site runs work on its own machines”\./);
});

test("in the page: removing the meter is answered where it was pressed", async (t) => {
	const { setting, press, button, section, said, focused } = await opened(t);
	await press(button("Remove the meter"));
	const removed = "Removed. No step is offered as a paid run without a meter.";
	assert.deepEqual([setting("workflowPaidMeter"), said(section("3. The meter in HighLevel")), focused()?.textContent], [undefined, [removed], removed]);
});

test("each place that says how to set paid runs up says that a live version's scopes cannot be changed, and when to install again", () => {
	const places = {
		"the tab": words(page({})),
		"the Webhooks tab": words(read("src/screens/admin-webhooks.tsx")),
		"the integration's README": words(read("integrations/highlevel-workflows/README.md")),
		"the app's setup": words(read("docs/highlevel-app.md")),
	};
	for (const [place, text] of Object.entries(places)) {
		assert.match(text, /A live version's scopes cannot be changed: make a new version with both, and when it is live put its id in\s*(\{" "\} )?`?GHL_APP_VERSION_ID`? ?\((`\/admin`, )?Keys tab\) before you save a meter/, place);
	}
	assert.match(manifest.operatorSetup?.steps ?? "", /every location to be installed again after a meter was saved there\./);
	assert.match(places["the integration's README"], /Uninstalling for the whole agency also turns paid runs off and removes the agency's own keys and machines; the monthly limit is kept\./);
});

test("the tab is the owner's, in every language, and asks nothing with the browser's own dialogs", () => {
	const admin = read("src/routes/admin.tsx");
	assert.match(admin, /\{tab === "paidRuns" && \(owner \? <PaidWorkflowsSection \/> : <OwnerNeeded \/>\)\}/);
	for (const locale of LOCALES) assert.ok(JSON.parse(read(`lib/i18n/messages/${locale}/installSetup.json`)).admin.tabs.paidRuns, locale);
	for (const part of ["workflows", "accounts", "prices", "parts"]) assert.doesNotMatch(read(`src/screens/admin-paid-${part}.tsx`), /\b(confirm|alert|prompt)\(/, part);
});

// ── The public page ─────────────────────────────────────────────────────────

const messagesOf = (locale: string) => Object.fromEntries(["workflowPrices", "highLevelWorkflows"].map((area) => [area, JSON.parse(read(`lib/i18n/messages/${locale}/${area}.json`))]));
/** A text that is missing or does not format fails the test. */
function localized(element: ReactElement, locale: string): string {
	const onError = (error: Error) => {
		throw error;
	};
	return words(renderToStaticMarkup(createElement(IntlProvider, { locale, messages: messagesOf(locale), timeZone: "UTC", onError } as never, element)));
}
const pricesPage = (prices: WorkflowPrices | null, locale = "en", aiSteps: AiSteps = WRITTEN_STEPS, run: number | null = null) => localized(createElement(WorkflowPricesScreen, { site: "Acme Video", lines: workflowPriceLines(prices, aiSteps), run }), locale);
/** What the page's loader answers, asked in a language. */
const load = async (language = "en") => (await callRoute(async () => Response.json(await loadWorkflowPrices()), "/ext/workflow-prices", { headers: { "accept-language": language } })).json as unknown as Awaited<ReturnType<typeof loadWorkflowPrices>>;

test("the price page: each step's price, what is never charged, what comes on top, and how to do without", () => {
	const text = pricesPage(PRICES);
	inOrder(text, [
		"Prices of paid workflow runs",
		"HighLevel charges it to the wallet it bills for the location.",
		"What one finished run costs, in US dollars",
		"Render a template $0.10",
		"Transcribe a source A recording of up to 2 hours $0.20",
		"Narrate text Up to 400 characters $0.05",
		"Write a caption $0.06 with your own AI key $0.10 with Acme Video's AI",
		"Generate clip ideas Up to 10 ideas $0.30 with your own AI key $1.00 with Acme Video's AI",
		"Translate text, for each language Up to 5,000 characters $0.02",
		"A run that fails or finds nothing is not charged.",
		"An agency can add its own markup in HighLevel",
		"HighLevel's own fee for premium workflow steps is separate.",
		"Acme Video charges nothing for a step that runs on your own Hugging Face, Clore or SaladCloud account, with your own AI key",
		"An admin of the agency opens Acme Video's settings in HighLevel. There, under “HighLevel workflows”, “Paid runs” turns paid runs on",
		"Acme Video's machines under Where it runs, or Acme Video's AI under AI key",
		"Write a caption and Generate clip ideas: Acme Video's AI also needs Acme Video's machines, so choose both.",
	]);
	// Only what has a price, with the way to choose it that is left.
	assert.match(pricesPage({ render: 100_000, copyMachine: 60_000, clipsMachine: 300_000, clipsAi: 700_000, translateAi: 20_000 }), /(?<! and) Generate clip ideas: Acme Video's AI also needs Acme Video's machines, so choose both\./);
	const machine = pricesPage({ copyMachine: 60_000 });
	assert.match(machine, /Write a caption \$0\.06 with your own AI key What is never charged/);
	assert.doesNotMatch(machine, /Acme Video's AI|Render a template/);
	const translation = pricesPage({ translateAi: 20_000 });
	assert.match(translation, /Right now only translation can run this way/);
	assert.doesNotMatch(translation, /choose both/);
	const none = pricesPage(null);
	assert.match(none, /This site does not offer paid runs\./);
	assert.doesNotMatch(none, /\$|What is never charged/);
});

test("the price page: a step that this site's own models write has one price, and needs no AI key", () => {
	const prices: WorkflowPrices = { render: 100_000, copyMachine: 50_000, copyAi: 40_000, clipsMachine: 100_000, translateMachine: 10_000 };
	const text = pricesPage(prices, "en", []);
	inOrder(text, ["Write a caption $0.05 Generate clip ideas Up to 10 ideas $0.10 Translate text, for each language Up to 5,000 characters $0.01", "Acme Video's machines under Where it runs, or Acme Video's AI under AI key", "Write a caption and Generate clip ideas: Acme Video's AI is included in the price of Acme Video's machines."]);
	assert.doesNotMatch(text, /choose both|with your own AI key \$|\$0\.09|\$0\.04/);
	assert.match(pricesPage({ translateMachine: 10_000 }, "en", []), /Right now only translation can run this way, when you choose Acme Video's AI under AI key in the step\./);
	for (const locale of LOCALES) {
		const there = pricesPage(prices, locale, []);
		for (const micros of workflowRunPrices(prices, [])) assert.ok(there.includes(workflowUsd(micros)), `${locale} ${workflowUsd(micros)}`);
		assert.ok(!/\{\w+\}|Action Editor/.test(there), locale);
		if (locale === "fr") assert.ok(!/\b(de|que) Acme Video/i.test(there), there);
	}
});

test("the price page by the minute: the price, what a run costs at least and at most, and what a minute is of", () => {
	const timed = { ...PRICES, render: { minute: 100_000, least: 50_000, most: 2_000_000 }, transcribe: { minute: 12_500, least: 10_000, most: 1_500_000 } };
	const text = pricesPage(timed);
	inOrder(text, [
		"A finished run has one price, or a price for each minute that the machine works on it, up to the limits named below.",
		"Render a template $0.10 a minute, from $0.05 to $2.00 for a run",
		"Transcribe a source $0.0125 a minute, from $0.01 to $1.50 for a run",
		"Narrate text Up to 400 characters $0.05",
		"A price a minute is for the time that the machine works on a run: every second counts, rounded up to a whole cent, and waiting for a machine is free. A run that takes long is not stopped for that. It costs more, up to the highest price shown, and may take up to a day.",
		"What is never charged",
	]);
	assert.doesNotMatch(pricesPage(PRICES), /minute/i, "nothing of it while each run has one price");
	// What a model writes: a translation's languages are one run then. With an account of ours only their own key can be used beside it.
	const minute = { minute: 20_000, least: 20_000, most: 1_000_000 };
	const written: WorkflowPrices = { copyMachine: minute, copyAi: 40_000, translateMachine: minute };
	inOrder(pricesPage(written, "en", []), ["Write a caption $0.02 a minute, from $0.02 to $1.00 for a run", "Translate text, all languages together Up to 5,000 characters $0.02 a minute, from $0.02 to $1.00 for a run"]);
	const beside = pricesPage(written, "en", ["copy"]);
	assert.match(beside, /Write a caption \$0\.02 a minute, from \$0\.02 to \$1\.00 for a run with your own AI key/);
	assert.doesNotMatch(beside, /with Acme Video's AI|\$0\.04/);
	for (const locale of LOCALES) {
		const there = pricesPage(timed, locale);
		for (const micros of [100_000, 50_000, 2_000_000, 12_500, 10_000, 1_500_000]) assert.ok(there.includes(workflowUsd(micros)), `${locale} ${workflowUsd(micros)}`);
		assert.ok(there.includes("Acme Video") && !/\{\w+\}|Action Editor/.test(there), locale);
		if (locale === "fr") assert.ok(!/\b(de|que) Acme Video/i.test(there), there);
	}
});

test("the price page: what each workflow run costs comes first, beside the prices of the steps or alone", () => {
	const text = pricesPage(PRICES, "en", WRITTEN_STEPS, 10_000);
	inOrder(text, [
		"Prices of paid workflow runs",
		"Each workflow run A workflow run with a step of Acme Video in it costs $0.01, once, however many of those steps it has and whatever they run on. A run is one contact's way through one workflow. When the contact goes through the same workflow again within 24 hours, that is still the same run. When more than 24 hours pass between two of those steps, the later one can count as a new run.",
		"A run in which none of them works costs nothing, and neither does “Get account status” alone.",
		"Steps on Acme Video's machines and AI A HighLevel workflow step can run on",
		"Render a template $0.10",
		"What is never charged",
		"What can come on top An agency can add its own markup in HighLevel",
		"On your own accounts A step that runs on your own Hugging Face, Clore or SaladCloud account, with your own AI key, has no price of its own: Acme Video charges only the $0.01 for the workflow run.",
		"How to turn it on",
	]);
	assert.doesNotMatch(text, /charges nothing|Without paying|does not charge/);
	const alone = pricesPage(null, "en", WRITTEN_STEPS, 10_000);
	inOrder(alone, ["costs $0.01, once", "This site does not offer paid runs of single steps.", "Acme Video charges only the $0.01 for each workflow run.", "What can come on top"]);
	assert.doesNotMatch(alone, /does not charge for them|How to turn it on|What one finished run costs/);
	for (const none of [pricesPage(PRICES), pricesPage(null)]) assert.doesNotMatch(none, /24 hours|for the workflow run|\$0\.01\b/);
	for (const locale of LOCALES) {
		for (const prices of [PRICES, null]) {
			const there = pricesPage(prices, locale, WRITTEN_STEPS, 10_000);
			assert.ok(there.includes("$0.01") && there.includes("Get account status") && there.includes("Acme Video"), `${locale}: ${there}`);
			// Both halves of what one run is: again within a day, and steps that are more than a day apart.
			assert.equal(there.match(/24/g)?.length, 2, `${locale}: ${there}`);
			assert.ok(!/\{\w+\}|Action Editor/.test(there), locale);
			if (locale === "fr") assert.ok(!/\b(de|que) Acme Video/i.test(there), there);
			// What is said where a workflow run costs nothing is not said beside its price.
			const { own, ownTitle, notOffered } = messagesOf(locale).workflowPrices as Record<string, string>;
			for (const free of [own, ownTitle, notOffered]) assert.ok(!there.includes(free.replaceAll("{site}", "Acme Video")), `${locale}: ${free}`);
		}
	}
});

test("the price page in every language names the limits a paid run has", () => {
	const limits = { pipeline: PAID_LIMITS.runningMs / 3_600_000, transcribe: (PAID_LIMITS.transcriptPieces * 50) / 3600, voice: NARRATION_CHARACTERS, clips: PAID_LIMITS.clipIdeas, translate: PAID_LIMITS.translateCharacters };
	for (const locale of LOCALES) {
		const { upTo } = messagesOf(locale).workflowPrices as { upTo: Record<string, string> };
		for (const [step, limit] of Object.entries(limits)) assert.equal(Number(upTo[step].replace(/\D/g, "")), limit, `${locale} ${step}`);
		const text = pricesPage(PRICES, locale);
		for (const micros of workflowRunPrices(PRICES, WRITTEN_STEPS)) assert.ok(text.includes(workflowUsd(micros)), `${locale} ${workflowUsd(micros)}`);
		assert.ok(text.includes("Acme Video") && !/\{\w+\}|Action Editor/.test(text + pricesPage(null, locale)), locale);
		if (locale === "fr") assert.ok(/d'Acme Video/.test(text) && !/\b(de|que) Acme Video/i.test(text), text);
	}
});

test("the price page shows prices while the switch is on, before there is a meter, and nothing while it is off", async () => {
	const at = (over: Partial<typeof SITE_SETTING_DEFAULTS>) => setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, name: "Acme Video", ...over });
	at({ ...ACCOUNT, workflowPaid: true, workflowPaidPrices: PRICES });
	assert.deepEqual(await load(), { site: "Acme Video", lines: workflowPriceLines(PRICES, WRITTEN_STEPS), run: null, tabTitle: "Acme Video: prices of paid workflow runs", description: "What HighLevel workflow steps cost when they run on Acme Video's own machines and AI." });
	const french = await load("fr-FR,fr;q=0.9");
	assert.equal(french.tabTitle, "Acme Video : prix des exécutions payantes de workflows");
	assert.match(french.description, /sur les machines et l'IA d'Acme Video\./);
	at({ workflowPaid: false, workflowPaidPrices: PRICES, workflowPaidRunMicros: 10_000 });
	assert.deepEqual([(await load()).lines, (await load()).run], [[], null]);
	at({ workflowPaid: true });
	assert.deepEqual([(await load()).lines, (await load()).run], [[], null]);
	at({ workflowPaid: true, workflowPaidRunMicros: 10_000 });
	assert.deepEqual([(await load()).lines, (await load()).run], [[], 10_000]);
});

test("the price page is kept out of search engines only while it has nothing to show", async () => {
	const { Route } = await import("../src/routes/(public)/ext/workflow-prices");
	const head = (lines: unknown[], run: number | null = null) => JSON.stringify((Route.options.head as (given: unknown) => unknown)({ loaderData: { lines, run, tabTitle: "Prices", description: "x" } }));
	assert.deepEqual([head([]).includes("noindex"), head([{}]).includes("noindex"), head([], 10_000).includes("noindex")], [true, false, false]);
});

test("the price page opens for anyone, and not under the tab bar of the HighLevel pages", async () => {
	for (const headers of [{}, { "sec-fetch-dest": "iframe" }] as Record<string, string>[]) {
		const res = await proxy(new AppRequest("https://app.test/ext/workflow-prices", { headers }));
		assert.deepEqual([res.status, res.headers.get("location")], [200, null]);
	}
	const tree = read("src/routeTree.gen.ts");
	assert.match(tree, /'\/\(public\)\/ext\/workflow-prices': \{\s+id: '\/\(public\)\/ext\/workflow-prices'\s+path: '\/ext\/workflow-prices'\s+fullPath: '\/ext\/workflow-prices'\s+preLoaderRoute: typeof \w+\s+parentRoute: typeof rootRouteImport\s+\}/);
	assert.match(read("src/routes/(public)/ext/workflow-prices.tsx"), /createServerFn\(\{ method: "GET" \}\)\.handler\(async \(\) => loadWorkflowPrices\(\)\)/);
});
