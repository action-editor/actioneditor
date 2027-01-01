/**
 * Runs sold to AI agents over x402 (integrations/agentcash/run-routes.ts): a translation is quoted at the
 * price the site's owner set, made only for a payment that was checked, and paid for only when it is there.
 *
 * The payment library is the real one. The payment service it calls over the network is a function here, the
 * tables are in memory, and no payment is made. A second run is made up, to see that what is said and done of the
 * translation goes for any run in the list (integrations/agentcash/runs.ts).
 */
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { beforeEach, test } from "node:test";
import { z } from "zod";
import type { WrittenStep } from "../lib/site/workflow-price-table";
import { fakeRest } from "./helpers/fake-rest";
import { fakeTables } from "./helpers/fake-tables";
import { paidRun, playPaidRuns } from "./helpers/paid-runs-db";
import { TEST_SUPABASE_URL } from "./helpers/route-call";

const PAYEE = "0x2222222222222222222222222222222222222222";
const WALLET = "0x3333333333333333333333333333333333333333";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const PAYMENT_KEYS = {
	EVM_PAYEE_ADDRESS: PAYEE,
	CDP_API_KEY_ID: "11111111-1111-4111-8111-111111111111",
	CDP_API_KEY_SECRET: Buffer.concat([
		privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32),
		publicKey.export({ format: "der", type: "spki" }).subarray(-32),
	]).toString("base64"),
};
Object.assign(process.env, PAYMENT_KEYS, { PUBLIC_APP_URL: "https://shop.example", PUBLIC_SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: "service-key-for-tests", WORKER_TOKEN_SECRET: "worker-secret-for-tests", GHL_WORKFLOW_ACTION_SECRET: "workflow-secret-for-tests" });
delete process.env.BASE_URL;

type Row = Record<string, unknown>;

/** What happened, in order. */
let events: string[] = [];
/** What the payment service answers a check and a collection with. */
let verify: (payer: string) => Response = (payer) => Response.json({ isValid: true, payer });
let settle: () => Response = () => Response.json({});
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
	const url = String(input instanceof Request ? input.url : input);
	// The shop's own handler makes its own client. Of the settings, fake-rest does not know the filters.
	if (url.startsWith(TEST_SUPABASE_URL)) {
		if (/\/(site_settings|access_products)\?/.test(url)) return Response.json([]);
		const answer = await fakeRest(db, new Request(input, init));
		if (init?.method === "POST" && new URL(url).pathname.endsWith("/mcp_jobs")) machineDoes(db.tables.mcp_jobs.at(-1) as Row);
		return answer;
	}
	if (url.startsWith("https://rented.example/")) return new Response("", { status: 503 });
	assert.match(url, /^https:\/\/api\.cdp\.coinbase\.com\/platform\/v2\/x402\/(supported|verify|settle)$/, `nothing else is called: ${url}`);
	const what = url.slice(url.lastIndexOf("/") + 1);
	if (what === "supported") return Response.json({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
	const { paymentRequirements, paymentPayload } = JSON.parse(String(init?.body));
	events.push(`${what} ${paymentRequirements.amount}`);
	// As the open one (@x402/evm): what is named permit2Authorization counts, if it is there at all.
	const { authorization, permit2Authorization } = paymentPayload.payload;
	return what === "verify" ? verify((permit2Authorization ?? authorization)?.from ?? WALLET) : settle();
}) as typeof fetch;

const paid = () => Response.json({ success: true, transaction: "0xabc", network: "eip155:8453", payer: WALLET });
/** The payment service's no: `transaction` is there once the payment was sent. */
const no = (errorReason: string, { status = 400, transaction = "" } = {}) => Response.json({ success: false, errorReason, transaction, network: "eip155:8453" }, { status });

const { DEFAULT_MODEL_DETAIL } = await import("../lib/llm/own-keys/workflow-models");
/** What this site makes runs with: an AI key with its model, and machines. */
const connected = (provider: string, details: Row = {}): Row => ({ company_id: "house", location_id: null, key_id: "", provider, status: "ok", secret_sealed: "sealed", details });
const AI = connected("anthropic", { [DEFAULT_MODEL_DETAIL]: "claude-haiku-9" });
const MACHINES = connected("clore");
/** One of the rented machines, up. */
const RENTED = (): Row => ({ instance_id: "wf-clore-c-house-editor-a", provider: "clore", status: "ready", enabled: true, max_contexts: 1, contexts: 0, gpu_mode: "idle", image_family: "browser-editor", control_url: "https://rented.example", control_token: "machine-token", last_seen_at: new Date().toISOString(), rented_at: new Date().toISOString() });

const db = fakeTables({ paid_runs: [], ghl_workflow_backends: [], worker_instances: [], mcp_jobs: [] });
const rows = () => db.tables.paid_runs;
playPaidRuns(db);
// The second is asked when an order pays for the workflow run itself too.
for (const name of ["hold_paid_run", "hold_paid_order"]) {
	const hold = db.rpc[name];
	db.rpc[name] = (a: Row) => {
		const answer = hold(a);
		if (answer === "ok") events.push("held");
		return answer;
	};
}
/** Called whenever the shop turns to its database. One that throws: the database is away. */
let atDatabase: () => void = () => {};
/** What this site's machine does with a job, right when it comes. */
let machineDoes: (job: Row) => void = () => {};
let translated: (languages: readonly string[]) => Promise<{ results: Array<{ language: string; text: string }> } | { refusal: string; countsFor?: "nobody" }>;

const { createRouter, routerConfigFromEnv } = await import("@agentcash/router");
const { RUN_ROUTES } = await import("../integrations/agentcash/runs");
type RunRoute = (typeof RUN_ROUTES)[number];
const { beforePayment, partsOfPayment, registerRunRoutes } = await import("../integrations/agentcash/run-routes");
const { forgetWaySales } = await import("../integrations/highlevel-workflows/sale");
const { OTHER_WAYS } = await import("../lib/site/paid-ways");
const { openPaidWay, settlePaidRun } = await import("../lib/site/paid-runs");
const { setSiteSettingsSnapshot, SITE_SETTING_DEFAULTS, siteSettings } = await import("../lib/site/settings");

const x402 = OTHER_WAYS.find((way) => way.id === "x402") ?? assert.fail("no x402");
/** The runs as they are in the code, before one is made up here. */
const RUNS = { list: RUN_ROUTES.map((route) => route.run), way: [...x402.runs] };
const Words = z.object({ words: z.number().int().min(1).max(10) });
const madeUp = {
	run: "voice",
	path: "runs/made-up",
	description: "Makes words up.",
	guidance: (price: string) => `{ words } makes that many up, for ${price} a word`,
	order: Words,
	least: { words: 1 },
	units: ({ words }: z.infer<typeof Words>) => words,
	mostUnits: 10,
	answer: z.object({ said: z.string() }),
	example: { order: { words: 2 }, answer: { said: "bli bla" } },
	make: async (_db: unknown, _id: string, { words }: z.infer<typeof Words>) => ({ said: Array(words).fill("bla").join(" ") }),
} satisfies Partial<RunRoute>;
(RUN_ROUTES as RunRoute[]).push(madeUp as RunRoute);
(x402.runs as string[]).push(madeUp.run);

process.env.BASE_URL = "http://localhost:3000";
const router = createRouter({ ...routerConfigFromEnv({ title: "Test", description: "Test.", guidance: "Test.", protocols: ["x402"] }), basePath: "api/agent" });
const deps = {
	supabase: () => {
		atDatabase();
		return db.client;
	},
	runs: RUN_ROUTES.map((route) =>
		route.run !== "translate"
			? route
			: {
					...route,
					make: async (_db: unknown, id: string, order: unknown) => {
						assert.equal(rows().find((r) => r.id === id)?.status, "held", "the run is written down before the AI is asked");
						const languages = [...new Set((order as { languages: string[] }).languages)];
						events.push(`ai ${languages.join(",")}`);
						return translated(languages);
					},
				},
	),
};
registerRunRoutes(router, deps);

const PRICES = { translateAi: 20_000 };
/** An AI account translates. Unless that is set, this site's own models do. */
const ACCOUNT = { workflowPaidAiSteps: ["translate"] as WrittenStep[] };
/** What is sold, by the owner's settings. What was read of the database a moment ago is forgotten. */
const sell = (translate: number | null | undefined, prices: Record<string, number> | null = PRICES, others: Row = {}, aiSteps: WrittenStep[] = ACCOUNT.workflowPaidAiSteps) => {
	forgetWaySales();
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, workflowPaidAiSteps: aiSteps, workflowPaidPrices: prices, workflowPaidWays: { x402: { ...(translate === undefined ? {} : { translate }), ...others } } });
};

/** What a workflow run costs itself, beside what is sold. */
const sellOnce = (workflowPaidRunMicros: number | null) => {
	forgetWaySales();
	setSiteSettingsSnapshot({ ...siteSettings(), workflowPaidRunMicros });
};

/** A request as routes/agent.ts passes it on. A body that is a string is sent as it is. */
async function ask(body: unknown, payment?: string, { path = "runs/translate", header = "payment-signature", signal }: { path?: string; header?: string; signal?: AbortSignal } = {}): Promise<Response> {
	const request = new Request(`https://shop.example/api/agent/${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", ...(payment ? { [header]: payment } : {}) },
		body: typeof body === "string" ? body : JSON.stringify(body),
		signal,
	});
	const asked = await beforePayment(request, deps);
	return asked instanceof Response ? asked : router.fetch(asked);
}
type Quote = { amount: string; payTo: string; network: string };
const quoteOf = (res: Response): Quote => JSON.parse(Buffer.from(res.headers.get("payment-required") as string, "base64").toString("utf8")).accepts[0];
/** What an unpaid request is asked for. */
async function quoted(body: unknown): Promise<Quote> {
	const res = await ask(body);
	assert.equal(res.status, 402, await res.clone().text());
	return quoteOf(res);
}
let nonce = 0;
/** A payment signed for what was quoted, as a wallet sends it. */
function signed(accepted: unknown, number = ++nonce, from = WALLET): string {
	const authorization = { from, to: PAYEE, value: "1", validAfter: "0", validBefore: "9999999999", nonce: `0x${String(number).padStart(64, "0")}` };
	return Buffer.from(JSON.stringify({ x402Version: 2, accepted, payload: { signature: "0x01", authorization } })).toString("base64");
}
const TEXT = { text: "Hello", source: "en", languages: ["es", "fr"] };
const order = async (body: unknown = TEXT) => ask(body, signed(await quoted(body)));
const errorOf = async (res: Response) => String((await res.json()).error);
/** Runs of these buyers, as the database has them. */
const runs = (many: number, over: Row) => Array.from({ length: many }, () => paidRun({ id: randomUUID(), way: "x402", payer: WALLET, action: "translate", unit_micros: 20_000, call_key: randomUUID(), ...over }));
/** Runs of others that brought nothing in: as many as close the shop for everybody. */
const LOST = () => ["0x4", "0x5", "0x6", "0x7"].flatMap((payer) => runs(5, { status: "released", attempts: 1, payer }));

beforeEach(() => {
	events = [];
	rows().length = 0;
	db.tables.ghl_workflow_backends.splice(0, 9, AI);
	db.tables.worker_instances.length = 0;
	db.tables.mcp_jobs.length = 0;
	atDatabase = () => {};
	verify = (payer) => Response.json({ isValid: true, payer });
	settle = paid;
	translated = async (languages) => ({ results: languages.map((language) => ({ language, text: `${language}: Hola` })) });
	sell(null);
});

test("the price is HighLevel's until the owner sets another, for each language", async () => {
	const quote = await quoted(TEXT);
	assert.deepEqual([quote.amount, quote.payTo.toLowerCase(), quote.network], ["40000", PAYEE, "eip155:8453"]);
	assert.equal((await quoted({ ...TEXT, languages: ["es", "es"] })).amount, "20000", "a language named twice is paid for once");
	sell(35_000);
	assert.equal((await quoted(TEXT)).amount, "70000");
	sell(1, null);
	assert.equal((await quoted(TEXT)).amount, "2", "its own price does not need one of HighLevel's");
	assert.deepEqual(events, []);
});

test("what is not sold, or asks for more than it may, is refused before a payment is asked for", async () => {
	for (const nothing of [() => sell(undefined), () => sell(null, null), () => sell(null, { render: 100_000 })]) {
		nothing();
		const res = await ask(TEXT);
		assert.deepEqual([res.status, await errorOf(res)], [404, "This run is not sold on this site right now."]);
	}
	sell(null);
	const payment = signed(await quoted(TEXT));
	for (const wrong of [
		{},
		"not json",
		{ ...TEXT, text: " " },
		{ ...TEXT, text: "x".repeat(5_001), languages: ["es"] },
		{ ...TEXT, languages: [] },
		{ ...TEXT, languages: ["xx"] },
		{ ...TEXT, source: "xx" },
		// Nothing is left to be made, or it is too much in all, or its language cannot be told.
		{ ...TEXT, languages: ["en"] },
		{ ...TEXT, text: "x".repeat(2_501) },
		{ text: "Nike Air Max", languages: ["es"] },
	]) {
		for (const paying of [undefined, payment]) {
			const res = await ask(wrong, paying);
			assert.equal(res.status, 400, `${JSON.stringify(wrong).slice(0, 60)}${paying ? ", paid" : ""}`);
			assert.ok((await res.json()).error, "and why");
		}
	}
	assert.equal((await quoted("")).amount, "20000", "a request without a body, as a directory sends it, is quoted for one language");
	assert.deepEqual(events, []);
});

test("a paid translation: checked, written down, made, and only then paid for", async () => {
	settle = () => {
		assert.deepEqual([rows()[0].status, rows()[0].attempts], ["sending", 1], "that its payment is being collected is written down first");
		return paid();
	};
	const res = await order();
	assert.equal(res.status, 200, await res.clone().text());
	const answer = await res.json();
	assert.deepEqual(answer.results, [{ language: "es", text: "es: Hola" }, { language: "fr", text: "fr: Hola" }]);
	assert.deepEqual(events, ["verify 40000", "held", "ai es,fr", "settle 40000"]);
	const [row] = rows();
	assert.equal(answer.runId, row.id);
	assert.deepEqual([row.way, row.payer, row.action, row.unit_micros, row.units, row.status, row.charge_id], ["x402", WALLET, "translate", 20_000, 2, "charged", "0xabc"]);
});

test("a run is delivered and paid for when an answer of the database is lost on the way", async (t) => {
	const logged = t.mock.method(console, "error", () => {});
	// It was written down before it starts, and the answer that says so did not come: it is asked again.
	const { hold_paid_run: write } = db.rpc;
	let answers = 0;
	db.rpc.hold_paid_run = (a: Row) => {
		const answer = write(a);
		answers += 1;
		if (answers === 1) throw new Error("the answer was lost");
		return answer;
	};
	try {
		assert.equal((await order()).status, 200);
	} finally {
		db.rpc.hold_paid_run = write;
	}
	assert.deepEqual([answers, rows().map((r) => r.status)], [2, ["charged"]]);

	// It was paid, and that cannot be written down: nobody writes that it was not, or that the payment service was silent.
	settle = () => {
		atDatabase = () => {
			atDatabase = () => {};
			throw new Error("the database is away");
		};
		return paid();
	};
	assert.equal((await order()).status, 200);
	assert.deepEqual([rows()[1].status, rows()[1].error], ["sending", null]);
	assert.match(JSON.stringify(logged.mock.calls.map((c) => c.arguments)), /paid, but not written down.*0xabc/, "the site's owner can find the payment");
});

test("a translation that gave nothing is not paid for", async () => {
	translated = async () => ({ refusal: "Action Editor's AI did not answer. Nothing was charged." });
	const res = await order();
	assert.deepEqual([res.status, await errorOf(res)], [503, "Action Editor's AI did not answer. Nothing was charged."]);
	translated = async () => {
		throw new Error("a fault of ours");
	};
	assert.equal((await order()).status, 503);
	assert.deepEqual(events.filter((e) => e.startsWith("settle")), []);
	assert.deepEqual(rows().map((r) => [r.status, r.attempts, r.error]), [["released", 0, "Action Editor's AI did not answer. Nothing was charged."], ["released", 0, "The run failed. Nothing was charged."]]);
});

test("a run counts as lost when the AI wrote for it, and for nobody when the AI's service did not work", async () => {
	for (const [asked, ran, countsFor, ours] of [
		[{}, false, "all"],
		[{ ai_output: 40 }, true, "all"],
		// The end of a question to the AI was not written down.
		[{ ai_open: 1 }, true, "all"],
		[{ ai_output: 40 }, true, "nobody", true],
	] as const) {
		translated = async () => {
			Object.assign(rows().at(-1) as Row, asked);
			return { refusal: "Nothing.", ...(ours && { countsFor: "nobody" as const }) };
		};
		await order();
		const row = rows().at(-1) as Row;
		assert.deepEqual([row.status, row.ran, row.counts_for], ["released", ran, countsFor]);
	}
	// However many of those there are, nobody is kept from ordering.
	for (let n = 0; n < 25; n++) await order();
	translated = async () => ({ results: [] });
	assert.equal((await order()).status, 200);
	assert.equal(rows().filter((r) => r.counts_for === "nobody").length, 26);
});

test("a payment that is refused at the end: no text is given, and the run counts as unpaid", async () => {
	settle = () => no("insufficient_funds");
	const res = await order();
	assert.equal(res.status, 500);
	assert.doesNotMatch(await res.text(), /Hola/);
	assert.deepEqual(rows().map((r) => [r.status, r.attempts, r.error]), [["released", 1, "The payment was not made: insufficient_funds."]]);
});

test("a payment nobody knows the end of stays as sent", async () => {
	const LATE = "settle_exact_evm_transaction_confirmation_timed_out";
	const PENDING = "settlement_pending";
	const sent = { status: 200, transaction: "0xdef" };
	// What the service answers, one time after the other. The library asks again after an answer that is not an error.
	for (const answers of [
		[() => new Response("upstream timed out", { status: 502 })],
		[() => no("invalid_exact_evm_nonce_already_used")],
		[() => no("invalid_exact_evm_failed_to_get_receipt")],
		[() => no("invalid_exact_evm_failed_to_execute_transfer")],
		[() => no("invalid_exact_evm_transaction_failed: the node did not answer")],
		[() => no("invalid_exact_evm_transaction_failed", { transaction: "0xdef" })],
		[() => no(LATE, { status: 200 }), () => no("invalid_exact_evm_nonce_already_used")],
		// Made, and the wallet is empty since.
		[() => no(LATE, { status: 200 }), () => no("insufficient_funds", { status: 200 }), () => no("insufficient_funds", { status: 200 })],
		// The library asks once more after this one without saying so.
		[() => no(PENDING, sent), () => no("insufficient_funds")],
		[() => no(PENDING, { transaction: "0xdef" }), () => no("insufficient_funds")],
		// Any answer that names a transaction: it was sent.
		[() => no("insufficient_funds", sent), () => no("insufficient_funds")],
	]) {
		rows().length = 0;
		events = [];
		const last = answers.length;
		settle = () => (answers.shift() ?? assert.fail("asked once more"))();
		assert.equal((await order()).status, 500);
		assert.equal(events.filter((e) => e.startsWith("settle")).length, last);
		const [row] = rows();
		assert.deepEqual([row.status, row.attempts], ["sending", 1], String(row.error));
		assert.match(String(row.error), /^The payment service did not say whether the payment was made: /);
	}
	assert.match(String(rows()[0].error), /: insufficient_funds \(transaction 0xdef\), then insufficient_funds$/, "each answer is told, with the transaction to look for");
	// Refused each time, or by the chain, it was not made.
	for (const [answer, why] of [
		[() => no("insufficient_funds", { status: 200 }), "insufficient_funds"],
		[() => no("settle_exact_failed_onchain", { transaction: "0xdef" }), "settle_exact_failed_onchain"],
	] as const) {
		rows().length = 0;
		settle = answer;
		await order();
		assert.deepEqual([rows()[0].status, rows()[0].error], ["released", `The payment was not made: ${why}.`]);
	}
});

test("a payment is not collected when that cannot be written down first", async (t) => {
	t.mock.method(console, "error", () => {});
	translated = async () => {
		// Away for this one moment.
		atDatabase = () => {
			atDatabase = () => {};
			throw new Error("the database is away");
		};
		return { results: [] };
	};
	const res = await order();
	assert.deepEqual([res.status, await errorOf(res)], [503, "This run could not be written down, so its payment was not collected. Order it again with a new payment."]);
	assert.deepEqual(events, ["verify 40000", "held", "ai es,fr"]);
	assert.deepEqual(rows().map((r) => [r.status, r.error]), [["released", "That its payment is collected next could not be written down, so it was not collected."]]);
});

test("nobody is charged who has gone: the run is let go, and counts as one that brought nothing", async () => {
	const says = async (leave: (line: AbortController) => void) => {
		events = [];
		rows().length = 0;
		const payment = signed(await quoted(TEXT));
		const line = new AbortController();
		leave(line);
		const { status } = await ask(TEXT, payment, { signal: line.signal });
		return [status, events, rows().map((r) => [r.status, r.ran, r.counts_for, r.attempts, r.error])];
	};
	const GONE = "The buyer's connection ended before the payment was collected.";
	const WROTE = ["verify 40000", "held", "ai es,fr"];
	const make = (then: () => void) => async () => {
		(rows()[0] as Row).ai_output = 40;
		then();
		return { results: [] };
	};
	// While the AI writes, and while it is written down that the payment is collected next.
	const whileItWrites = await says((line) => {
		translated = make(() => line.abort());
	});
	assert.deepEqual(whileItWrites, [408, WROTE, [["released", true, "all", 0, GONE]]]);
	const whileNoted = await says((line) => {
		translated = make(() => {
			atDatabase = () => line.abort();
		});
	});
	assert.deepEqual(whileNoted, [408, WROTE, [["released", true, "all", 1, GONE]]]);
	atDatabase = () => {};
	// Before the AI was asked: nothing of it is kept.
	const gone = await says((line) => {
		verify = (payer) => {
			line.abort();
			return Response.json({ isValid: true, payer });
		};
	});
	assert.deepEqual(gone, [408, ["verify 40000"], []]);
});

test("a host that drops the work of a buyer who hangs up is given the run at that moment, so it is let go in order", async (t) => {
	const kept: Array<Promise<unknown>> = [];
	const scope = Symbol.for("@vercel/request-context");
	const globals = globalThis as Record<symbol, unknown>;
	globals[scope] = { get: () => ({ waitUntil: (work: Promise<unknown>) => void kept.push(work) }) };
	t.after(() => void delete globals[scope]);
	assert.equal((await order()).status, 200);
	assert.equal(kept.length, 0, "a buyer who waits needs nothing of the kind");
	rows().length = 0;
	const line = new AbortController();
	let stopped = () => {};
	const machine = new Promise<{ refusal: string }>((over) => {
		stopped = () => over({ refusal: "The buyer's connection ended before the translation was there." });
	});
	translated = () => machine;
	const payment = signed(await quoted(TEXT));
	const answer = ask(TEXT, payment, { signal: line.signal });
	while (rows().length === 0) await new Promise((next) => setImmediate(next));
	assert.equal(kept.length, 0);
	// From here on the host lets nothing go on but what it was given.
	line.abort();
	assert.equal(kept.length, 1);
	stopped();
	await kept[0];
	assert.deepEqual(rows().map((r) => [r.status, r.error]), [["released", "The buyer's connection ended before the translation was there."]]);
	await answer;
	assert.equal((await (await ask(TEXT, payment)).json()).payment, "not_collected", "asked again, it is told so at once");
});

test("one payment pays for one run, however often and in whatever spelling it is sent", async () => {
	const quote = await quoted(TEXT);
	const answers = await Promise.all([ask(TEXT, signed(quote, 700)), ask(TEXT, signed(quote, 700))]);
	assert.deepEqual(answers.map((r) => r.status).sort(), [200, 409]);
	assert.equal(events.filter((e) => e.startsWith("ai")).length, 1);

	// More than what was signed can be sent with a payment, and its number and its wallet can be written differently.
	const sent = JSON.parse(Buffer.from(signed(quote, 700), "base64").toString("utf8"));
	const again = (change: (payment: typeof sent) => void) => {
		const payment = structuredClone(sent);
		change(payment);
		return ask(TEXT, Buffer.from(JSON.stringify(payment)).toString("base64"));
	};
	assert.equal((await ask(TEXT, signed(quote, 700), { header: "x-payment" })).status, 409, "the older name of the header");
	assert.equal((await again((p) => { p.note = "one more"; })).status, 409);
	const permit = (number: string) => (p: typeof sent) => {
		p.payload = { signature: "0x01", permit2Authorization: { from: WALLET, nonce: number } };
	};
	assert.deepEqual([(await again(permit("1"))).status, (await again(permit("01"))).status, (await again(permit("0x1"))).status], [200, 409, 409]);
	// The same payment with something made up beside it, which may be nothing: which of the two the payment service goes by is not known here.
	for (const authorization of [{ from: WALLET, nonce: "0x99" }, "", 0, false, null]) {
		const both = await again((p) => { p.payload = { signature: "0x01", permit2Authorization: { from: WALLET, nonce: "1" }, authorization }; });
		assert.equal(both.status, 400, JSON.stringify(authorization));
		assert.match(await errorOf(both), /^This payment can be read in more than one way\. .* exactly one of authorization, permit2Authorization and transaction, .* Nothing was charged\.$/);
	}
	// Some who read a payment do not look at capitals, or cut what is too long to its size. They would find the first payment in each of these.
	const { authorization: first } = sent.payload;
	const other = { ...first, nonce: "0x99" };
	for (const read of [
		{ payload: { authorization: other }, Payload: { authorization: first } },
		{ payload: { authorization: other, Authorization: first } },
		{ payload: { authorization: { ...other, Nonce: first.nonce } } },
		{ payload: { authorization: { ...first, from: PAYEE, From: first.from } } },
		{ payload: { authorization: { ...first, nonce: `0x1${first.nonce.slice(2)}` } } },
		{ payload: { authorization: { ...first, from: `0x1${first.from.slice(2)}` } } },
		{ payload: { authorization: { ...first, from: first.from.slice(2) } } },
		// And one of a kind that has no number the shop knows of.
		{ payload: { permit2Authorization: { from: WALLET } } },
	]) assert.equal((await again((p) => { Object.assign(p, read); })).status, 400, JSON.stringify(read));
	// On Solana: what the wallet signed comes after the signatures, and the payment service's own is not there yet.
	const solana = (first: number, message: string) => (p: typeof sent) => {
		p.payload = { transaction: Buffer.concat([Buffer.from([2]), Buffer.alloc(64, first), Buffer.alloc(64, 9), Buffer.from(message)]).toString("base64") };
	};
	assert.deepEqual([(await again(solana(0, "a"))).status, (await again(solana(7, "a"))).status, (await again(solana(0, "b"))).status], [200, 409, 200]);
	// Two wallets may sign the same number.
	const second = `0x${"ab".repeat(20)}`;
	assert.equal((await ask(TEXT, signed(quote, 700, second))).status, 200);
	assert.equal((await ask(TEXT, signed(quote, 700, `0x${"AB".repeat(20)}`))).status, 409, "the same wallet, written in capitals");
	assert.deepEqual(rows().map((r) => r.payer), [WALLET, WALLET, WALLET, WALLET, second]);
});

test("a payment that is sent again is told what became of it, and the payment service is not asked", async (t) => {
	t.mock.method(console, "error", () => {});
	const quote = await quoted(TEXT);
	const NOT_COLLECTED = /^This payment was used for a run already that gave nothing or was not paid for\. It was not collected, and it will not be\. Sign a new payment/;
	let payment = "";
	/** Send a payment, and then again. */
	const again = async () => {
		events = [];
		const res = await ask(TEXT, payment);
		const { success, error, payment: became, runId, ...rest } = await res.json();
		assert.deepEqual([res.status, success, runId, rest, events], [409, false, rows().at(-1)?.id, {}, []]);
		return [became, error];
	};
	const after = async (first: () => void) => {
		first();
		payment = signed(quote);
		await ask(TEXT, payment);
		return again();
	};
	const [collected, sentOnce] = await after(() => {});
	assert.equal(collected, "collected");
	assert.match(sentOnce, /^This payment was used for a run already, and it was collected\. The run's answer was sent once, .* is not kept\./);

	const [refused, notMade] = await after(() => { settle = () => no("insufficient_funds"); });
	assert.equal(refused, "not_collected");
	assert.match(notMade, NOT_COLLECTED);

	const [unknown, look] = await after(() => { settle = () => new Response("", { status: 502 }); });
	assert.equal(unknown, "unknown");
	assert.match(look, /^This payment was used for a run already\. Whether it was collected is not known\. Look at the wallet before you sign another one\.$/);
	// The site's owner has looked. That the answer was sent is not said of such a run.
	assert.equal(await settlePaidRun(db.client, String(rows().at(-1)?.id), true), true);
	const [found, ask4it] = await again();
	assert.equal(found, "collected");
	assert.match(ask4it, /^This payment was used for a run already, and it was collected\. If no answer reached you, ask this site's owner for the money back and name the run\.$/);

	const [failed, nothing] = await after(() => { translated = async () => ({ refusal: "Nothing." }); });
	assert.equal(failed, "not_collected");
	assert.match(nothing, NOT_COLLECTED);

	// While the run goes on.
	let going: unknown[] = [];
	translated = async () => {
		going = await again();
		return { results: [] };
	};
	settle = paid;
	payment = signed(quote);
	assert.equal((await ask(TEXT, payment)).status, 200);
	assert.deepEqual(going, ["in_progress", "The run this payment was sent for is not over yet. Its answer goes to the request that started it. Nothing was run again."]);

	// It says so also when the run is not sold any more, but nothing at all when the database is away.
	sell(undefined);
	assert.equal((await again())[0], "collected");
	atDatabase = () => {
		throw new Error("the database is away");
	};
	const unread = await ask(TEXT, payment);
	assert.deepEqual([unread.status, await errorOf(unread), events], [503, "Whether this payment was used for a run already could not be read. Send the same request again in a minute.", []]);
	atDatabase = () => {};
	// Used nowhere here, it goes to the payment service, whose no comes with a new quote.
	sell(null);
	verify = () => Response.json({ isValid: false, invalidReason: "invalid_exact_evm_nonce_already_used" });
	const elsewhere = await ask(TEXT, signed(quote));
	assert.equal(elsewhere.status, 402);
	assert.match(await errorOf(elsewhere), /nonce_already_used/);
});

test("how many runs may go on at once and give nothing is limited, which is said, and nothing is asked of the AI", async () => {
	const quote = await quoted(TEXT);
	const going = ["0x4", "0x5", "0x6", "0x7"].flatMap((payer) => runs(5, { status: "held", payer }));
	const STOPPED = /^This site starts no more runs right now: too many are going on, or too many in the last 24 hours gave nothing or were not paid for\. Try again later\./;
	for (const [there, status, says] of [
		[runs(5, { status: "held" }), 429, /^5 runs paid from this wallet are going on\./],
		[runs(5, { status: "released", attempts: 1 }), 429, /^5 runs ordered from this wallet in the last 24 hours gave nothing or were not paid for\./],
		[LOST(), 503, STOPPED],
		// Each of those may become a lost one.
		[going, 503, STOPPED],
	] as const) {
		// Sold as far as was read a moment ago: the sale itself looks again.
		rows().length = 0;
		forgetWaySales();
		await quoted(TEXT);
		rows().push(...there);
		const refused = await ask(TEXT, signed(quote));
		const error = await errorOf(refused);
		assert.equal(refused.status, status);
		assert.match(error, says);
		assert.match(error, /Nothing was charged\.$/);
		assert.deepEqual(events.splice(0).filter((e) => !e.startsWith("verify")), []);
		// Whoever asks for the price next is told before signing anything.
		assert.equal((await ask(TEXT)).status, status === 503 ? 503 : 402);
		rows().splice(0, rows().length, ...there.slice(1));
		assert.equal((await ask(TEXT, signed(quote))).status, 200, "one fewer does not stop it");
		events = [];
	}
	const kept = db.rpc.hold_paid_run;
	delete db.rpc.hold_paid_run;
	try {
		assert.equal((await ask(TEXT, signed(quote))).status, 503, "a database without the table");
	} finally {
		db.rpc.hold_paid_run = kept;
	}
	assert.deepEqual(events.filter((e) => !e.startsWith("verify")), []);
});

test("a price that changed since it was quoted is asked for anew", async () => {
	const payment = signed(await quoted(TEXT));
	sell(50_000);
	const res = await ask(TEXT, payment);
	assert.equal(res.status, 402);
	assert.equal(quoteOf(res).amount, "100000");
	assert.deepEqual(events, []);
});

test("what is written down is what was paid, also when the price changes while the payment is checked", async () => {
	verify = (payer) => {
		sell(100_000);
		return Response.json({ isValid: true, payer });
	};
	assert.equal((await order()).status, 200);
	assert.equal(events.at(-1), "settle 40000");
	assert.deepEqual([rows()[0].unit_micros, rows()[0].units], [20_000, 2]);
});

test("where a workflow run has a price itself, an order pays that once within its one amount, whatever HighLevel's switch says", async () => {
	sellOnce(10_000);
	assert.deepEqual([(await quoted(TEXT)).amount, (await quoted({ ...TEXT, languages: ["es"] })).amount, (await quoted("")).amount], ["50000", "30000", "30000"]);
	const res = await order();
	assert.equal(res.status, 200, await res.clone().text());
	assert.deepEqual(events, ["verify 50000", "held", "ai es,fr", "settle 50000"], "one payment for both");
	const parts = () => rows().map((r) => [r.unit_micros, r.units, r.fee_micros, r.status]);
	assert.deepEqual(parts(), [[20_000, 2, 10_000, "charged"]]);
	// The price of the run itself is taken away while the payment is checked: what was paid is all there is, for its two languages.
	rows().length = 0;
	verify = (payer) => {
		sellOnce(null);
		return Response.json({ isValid: true, payer });
	};
	assert.equal((await order()).status, 200);
	assert.deepEqual(parts(), [[25_000, 2, 0, "charged"]]);
	// A database without a place for it: nothing is made, and nothing is paid.
	const { hold_paid_order: write } = db.rpc;
	verify = (payer) => Response.json({ isValid: true, payer });
	sellOnce(10_000);
	events.length = rows().length = 0;
	delete db.rpc.hold_paid_order;
	const refused = await order();
	db.rpc.hold_paid_order = write;
	assert.deepEqual([refused.status, await errorOf(refused), events], [503, "Runs are not set up on this site. Nothing was charged.", ["verify 50000"]]);
});

test("a payment is written down as the price of a unit and of the run itself, which together are what was paid", () => {
	assert.deepEqual(partsOfPayment(50_000, 2, 10_000), { unitMicros: 20_000, feeMicros: 10_000 });
	assert.deepEqual(partsOfPayment(40_000, 2, 0), { unitMicros: 20_000, feeMicros: 0 });
	// Paid at prices that have changed since, or that no whole unit fits into.
	for (const [paid, units, fee] of [[60_001, 3, 10_000], [50_000, 7, 1], [100, 3, 10], [30_000, 1, 40_000]]) {
		const { unitMicros, feeMicros } = partsOfPayment(paid, units, fee);
		assert.ok(unitMicros >= 1 && feeMicros >= 0 && Number.isInteger(unitMicros), `${paid}`);
		assert.ok(Math.abs(unitMicros * units + feeMicros - paid) <= units, `${paid}: ${unitMicros} x ${units} + ${feeMicros}`);
	}
});

test("an order that is paid for goes by the owner's settings of this moment", async (t) => {
	const payment = signed(await quoted(TEXT));
	// The database has none any more, as another server wrote them, and this one's are half a minute old.
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
	assert.equal((await ask(TEXT, payment)).status, 404);
	assert.deepEqual(events, []);
});

test("while nothing can be made or sold, no price is quoted, and the documents say nothing of it", async (t) => {
	t.mock.method(console, "warn", () => {});
	const shop = await import("../integrations/agentcash/routes/agent");
	const named = async () => (await (await shop.GET(new Request("https://shop.example/api/agent/llms.txt"))).text()).includes("runs/translate");
	const at = async (change: () => void) => {
		change();
		forgetWaySales();
		const res = await ask(TEXT);
		return [res.status, res.status === 402 ? null : await errorOf(res), await named()];
	};
	const back = db.tables.ghl_workflow_backends;
	assert.deepEqual(await at(() => {}), [402, null, true]);
	const NO_AI = "This site has nothing that works to make this run with right now. Try again later. Nothing was charged.";
	assert.deepEqual(await at(() => void back.splice(0, 1)), [503, NO_AI, false]);
	assert.deepEqual(await at(() => void back.splice(0, 1, { ...AI, status: "needs_reconnect" })), [503, NO_AI, false]);
	assert.deepEqual(await at(() => void back.splice(0, 1, { ...AI, details: {} })), [503, NO_AI, false], "no model is picked for it");
	assert.deepEqual(await at(() => void back.splice(0, 1, AI)), [402, null, true]);

	const [status, closed, inDocuments] = await at(() => void rows().push(...LOST()));
	assert.deepEqual([status, inDocuments], [503, false]);
	assert.match(String(closed), /^This site starts no more runs right now/);
	await openPaidWay(db.client, "x402");
	assert.deepEqual(await at(() => {}), [402, null, true]);
	// Whoever reads a document may keep it for an hour: what is so only at this moment is not in it.
	const [busy, , stays] = await at(() => void rows().splice(0, 99, ...runs(20, { status: "held", payer: "0x4" })));
	assert.deepEqual([busy, stays], [503, true]);
	rows().length = 0;
	const { paid_way_state } = db.rpc;
	db.rpc.paid_way_state = () => {
		throw new Error("the database is busy");
	};
	assert.deepEqual(await at(() => {}), [503, "What this site sells could not be read. Send this again in a minute. Nothing was charged.", true]);
	delete db.rpc.paid_way_state;
	assert.deepEqual(await at(() => {}), [503, "Runs are not set up on this site. Nothing was charged.", false], "a database without the tables");
	db.rpc.paid_way_state = paid_way_state;

	// No payment can be taken: the shop's own handler says so to every order.
	delete process.env.CDP_API_KEY_ID;
	try {
		assert.equal((await at(() => {}))[2], false);
	} finally {
		Object.assign(process.env, PAYMENT_KEYS);
	}
	assert.deepEqual(events, []);
});

test("whether a run can be sold is not read for every request, and nobody who paid is sent away by what was read before", async (t) => {
	const { paid_way_state } = db.rpc;
	let looks = 0;
	db.rpc.paid_way_state = (a: Row) => {
		looks += 1;
		return paid_way_state(a);
	};
	for (let n = 0; n < 10; n++) await quoted(TEXT);
	assert.equal(looks, 1);
	const quote = await quoted(TEXT);
	rows().push(...LOST());
	forgetWaySales();
	for (let n = 0; n < 10; n++) assert.equal((await ask(TEXT)).status, 503);
	assert.equal(looks, 2);
	// It was opened again, on another server for example.
	await openPaidWay(db.client, "x402");
	assert.equal((await ask(TEXT)).status, 503);
	assert.equal((await ask(TEXT, signed(quote))).status, 200);
	assert.equal((await ask(TEXT)).status, 402);
	// What was read is gone by for a quarter of a minute.
	looks = 0;
	const now = Date.now();
	const clock = t.mock.method(Date, "now", () => now + 14_000);
	await ask(TEXT);
	assert.equal(looks, 0);
	clock.mock.mockImplementation(() => now + 16_000);
	await ask(TEXT);
	assert.equal(looks, 1);
});

test("the shop's documents name this site's address and today's price, and no run that is not sold", async () => {
	const shop = await import("../integrations/agentcash/routes/agent");
	const get = async (path: string) => (await shop.GET(new Request(`https://shop.example/api/agent/${path}`))).text();
	const at = async () => ({ openapi: JSON.parse(await get("openapi.json")), known: JSON.parse(await get(".well-known/x402")), llms: await get("llms.txt") });
	const TRANSLATE = "/api/agent/runs/translate";

	const sold = await at();
	assert.deepEqual(sold.openapi.servers, [{ url: "https://shop.example" }]);
	const groups = (docs: typeof sold) => docs.openapi.tags.map((t: { name: string }) => t.name);
	assert.deepEqual(groups(sold), ["Checkout", "Health", "Runs", "Shotstack"]);
	assert.deepEqual(sold.openapi.paths[TRANSLATE].post["x-payment-info"].price, { mode: "dynamic", currency: "USD", min: "0.02", max: "0.14" }, "a text is made in seven languages at most: not in its own");
	assert.ok(sold.known.resources.includes(`https://shop.example${TRANSLATE}`));
	assert.ok(sold.known.resources.every((r: string) => r.startsWith("https://shop.example/")));
	for (const text of [sold.llms, sold.openapi.info["x-guidance"], sold.known.instructions]) assert.match(text, /POST \/api\/agent\/runs\/translate .* for \$0\.02 USDC a language/);
	assert.doesNotMatch(JSON.stringify(sold), /runs\/made-up/, "it has no price");
	// Where nothing names the site's address, each reader gets the one they asked at, not one that was made for another.
	const named = process.env.PUBLIC_APP_URL;
	delete process.env.PUBLIC_APP_URL;
	const second = await shop.GET(new Request("https://second.example/api/agent/openapi.json"));
	process.env.PUBLIC_APP_URL = named;
	assert.deepEqual((await second.json()).servers, [{ url: "https://second.example" }]);

	sell(30_000);
	assert.match((await at()).llms, /for \$0\.03 USDC a language\. /);

	// With a price for a workflow run itself, each order costs that once: a buyer reads both, and is asked for one amount.
	sellOnce(10_000);
	const once = await at();
	for (const text of [once.llms, once.openapi.info["x-guidance"], once.known.instructions]) assert.match(text, /for \$0\.03 USDC a language and \$0\.01 USDC for the order\. /);
	assert.deepEqual(once.openapi.paths[TRANSLATE].post["x-payment-info"].price, { mode: "dynamic", currency: "USD", min: "0.04", max: "0.22" });

	sell(undefined);
	const not = await at();
	assert.doesNotMatch(JSON.stringify(not), /runs\/(translate|made-up)|localhost/);
	assert.ok(not.openapi.paths["/api/agent/shotstack/render"], "the rest is there");
	assert.deepEqual(groups(not), ["Checkout", "Health", "Shotstack"]);

	sell(null);
	const post = (body: string) => shop.POST(new Request(`https://shop.example${TRANSLATE}`, { method: "POST", headers: { "content-type": "application/json" }, body }));
	assert.deepEqual([(await post("{}")).status, (await post("")).status, (await post(JSON.stringify(TEXT))).status], [400, 402, 402]);

	for (const path of ["nothing", "nothing/llms.txt"]) {
		const lost = await shop.GET(new Request(`https://shop.example/api/agent/${path}`));
		assert.deepEqual([lost.status, (await lost.json()).discovery.openapi], [404, "https://shop.example/openapi.json"], path);
	}
});

test("a document that was made for one reader is given to the next one as text", async (t) => {
	const shop = await import("../integrations/agentcash/routes/agent");
	const get = () => shop.GET(new Request("https://shop.example/api/agent/llms.txt"));
	const first = await (await get()).text();
	// Cloudflare's runtime refuses this for an answer another request made.
	t.mock.method(Response.prototype, "clone", () => assert.fail("the answer of another request is used"));
	for (let n = 0; n < 2; n++) {
		const res = await get();
		assert.deepEqual([res.status, res.headers.get("cache-control"), await res.text()], [200, "public, s-maxage=300, stale-while-revalidate=3600", first]);
	}
});

test("the text's own language is given back as it was and is not paid for, and what an order may be is said before anything is signed", async () => {
	const said = async (order: Row) => {
		const res = await ask(order);
		return res.status === 402 ? quoteOf(res).amount : errorOf(res);
	};
	const english = "Watch how we fix a leaking tap in ten minutes, step by step.";
	assert.equal(await said({ text: english, languages: ["en", "es", "fr"] }), "40000", "its language is found");
	assert.equal(await said({ text: "Nike Air Max", languages: ["es"] }), "source: Which language the text is in could not be told for certain. Name it here.");
	assert.equal(await said({ text: "Nike Air Max", source: "en", languages: ["es"] }), "20000");
	assert.equal(await said({ text: "👍 https://example.com", source: "en", languages: ["es"] }), "text: There is no word in this text to translate.");
	assert.equal(await said({ text: english, languages: ["en"] }), "languages: The text is in this language already. Name another one.");
	const long = "x".repeat(1_700);
	assert.equal(await said({ text: long, source: "en", languages: ["es", "fr", "en"] }), "40000", "3,400 characters are to be made");
	assert.equal(await said({ text: long, source: "en", languages: ["es", "fr", "it"] }), "text: This is 1,700 characters into 3 languages, and one order takes 5,000 characters in all. Order fewer languages at once.");
});

test("this site's own models translate on its machine: one price, no AI account, and the text is kept nowhere", async (t) => {
	t.mock.method(console, "warn", () => {});
	const shop = await import("../integrations/agentcash/routes/agent");
	const own = (over: Row = {}) => {
		sell(null, { translateMachine: 10_000 }, over, []);
		db.tables.ghl_workflow_backends.splice(0, 9, MACHINES);
	};
	own();
	const TRANSLATE = "https://shop.example/api/agent/runs/translate";
	const post = (body: unknown, payment?: string) => shop.POST(new Request(TRANSLATE, { method: "POST", headers: { "content-type": "application/json", ...(payment ? { "payment-signature": payment } : {}) }, body: JSON.stringify(body) }));
	const order = { text: "Good morning", source: "en", languages: ["fr", "en", "es"] };
	assert.equal((await post(order)).status, 503, "nothing of it is up, and nothing is rented for a buyer who waits");
	db.tables.worker_instances.push(RENTED());
	forgetWaySales();
	const quote = quoteOf(await post(order));
	assert.equal(quote.amount, "20000", "two languages, a cent each");
	const made = [{ language: "es", text: "Buenos días" }, { language: "fr", text: "Bonjour" }];
	const seen: Row[] = [];
	machineDoes = (job) => {
		seen.push({ ...job });
		assert.equal(rows().at(-1)?.job_id, job.id, "the run names its job before there is one");
		Object.assign(job, { status: "done", started_at: new Date().toISOString(), result: { results: made } });
	};
	const res = await post(order, signed(quote));
	const [row] = rows();
	assert.deepEqual([res.status, await res.json()], [200, { runId: row.id, results: [made[1], { language: "en", text: "Good morning" }, made[0]] }]);
	assert.deepEqual([seen.map((j) => [j.id, j.user_id, j.tool, (j.args as Row).languages]), db.tables.mcp_jobs], [[[row.id, row.id, "translate", ["fr", "es"]]], []]);
	assert.deepEqual([row.machine, row.ai, row.machine_on, row.ai_on, row.unit_micros, row.units, row.status, row.ran, row.job_id], [true, false, "clore", null, 10_000, 2, "charged", true, null]);
	assert.deepEqual(events, ["verify 20000", "held", "settle 20000"], "no AI account is asked");
	// The machine could not do it: nothing is paid, and that run counts as lost.
	machineDoes = (job) => void Object.assign(job, { status: "error", started_at: new Date().toISOString(), attempts: 9, error: "The text could not be translated." });
	const failed = await post(order, signed(quote));
	assert.deepEqual([failed.status, await errorOf(failed)], [503, "The text could not be translated. Nothing was charged."]);
	assert.deepEqual([rows()[1].status, rows()[1].ran, rows()[1].counts_for], ["released", true, "all"]);
	assert.equal(events.filter((e) => e.startsWith("settle")).length, 1);
	machineDoes = () => {};
	// The AI's price alone sells nothing while the site's own models write.
	sell(null, PRICES, {}, []);
	assert.equal((await post(order)).status, 404);
});

test("a run is made with the accounts that its owner keeps for this way of selling", async (t) => {
	t.mock.method(console, "warn", () => {});
	const [translate] = RUN_ROUTES;
	/** What a run answers when the only AI account is kept for one way. */
	const made = async (way: string) => {
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, ...ACCOUNT, workflowPaidPrices: PRICES, workflowPaidAccounts: { rules: { anthropic: { ways: [way] } } } });
		return ((await translate.make(db.client, "run-1", translate.order.parse(TEXT), new AbortController().signal)) as { refusal: string }).refusal;
	};
	const [not, asked] = [await made("highlevel"), await made("x402")];
	assert.notEqual(not, asked);
	assert.match(asked, /AI did not answer/, "its key cannot be opened in this test, so nothing is sent");
	sell(undefined);
});

test("the runs sold over x402 and the ones the shop can make are the same", () => {
	assert.deepEqual(RUNS.list, RUNS.way);
	for (const route of RUN_ROUTES) {
		assert.ok(route.order.safeParse(route.least).success, `the least order of ${route.run} fits`);
		assert.equal(route.units(route.least), 1, `${route.run}: its least order costs its price once`);
		assert.match(route.path, /^runs\/[a-z-]+$/);
	}
});

test("a run that is added to the list is quoted, described, sold and written down like the translation", async (t) => {
	t.mock.method(console, "error", () => {});
	t.mock.method(console, "warn", () => {});
	// The shop as the site serves it.
	const shop = await import("../integrations/agentcash/routes/agent");
	const MADE_UP = "/api/agent/runs/made-up";
	const post = (body: string, payment?: string) =>
		shop.POST(new Request(`https://shop.example${MADE_UP}`, { method: "POST", headers: { "content-type": "application/json", ...(payment ? { "payment-signature": payment } : {}) }, body }));
	const get = async (path: string) => (await shop.GET(new Request(`https://shop.example/api/agent/${path}`))).text();
	assert.equal((await post("")).status, 404, "it has no price");

	sell(null, PRICES, { voice: 1_000 });
	assert.equal((await post("")).status, 503, "it needs a machine");
	db.tables.ghl_workflow_backends.push({ ...MACHINES, details: { cap: "10", spendUsd: "10.4", spendMonth: new Date().toISOString().slice(0, 7) } });
	forgetWaySales();
	assert.equal((await post("")).status, 503, "the machines cost this month's cap already");
	db.tables.ghl_workflow_backends.splice(1, 1, MACHINES);
	forgetWaySales();
	assert.equal((await post("")).status, 503, "none of them is up, and none is rented for a buyer who waits for the answer");
	db.tables.worker_instances.push(RENTED());
	for (const [name, why] of [["WORKER_TOKEN_SECRET", "no machine could sign in at this site"], ["GHL_WORKFLOW_ACTION_SECRET", "no machine would be given such a job"]] as const) {
		const secret = process.env[name];
		delete process.env[name];
		forgetWaySales();
		assert.equal((await post("")).status, 503, why);
		process.env[name] = secret;
	}
	forgetWaySales();
	assert.equal(quoteOf(await post("")).amount, "1000", "no body: one word");
	assert.equal((await post('{"words":11}')).status, 400);
	const doc = JSON.parse(await get("openapi.json"));
	assert.deepEqual(doc.paths[MADE_UP].post["x-payment-info"].price, { mode: "dynamic", currency: "USD", min: "0.001", max: "0.01" });
	assert.match(await get("llms.txt"), /runs\/translate .*; POST \/api\/agent\/runs\/made-up \{ words \} makes that many up, for \$0\.001 USDC a word\. /);

	const three = JSON.stringify({ words: 3 });
	const quote = quoteOf(await post(three));
	const res = await post(three, signed(quote));
	const [row] = rows();
	assert.deepEqual([res.status, await res.json()], [200, { runId: row.id, said: "bla bla bla" }]);
	assert.deepEqual([row.action, row.machine, row.ai, row.unit_micros, row.units, row.status], ["narrate", true, false, 1_000, 3, "charged"]);
	// Its payment is sent, and then refused when it is asked for again.
	const answers = [() => no("settlement_pending", { transaction: "0xdef" }), () => no("insufficient_funds")];
	settle = () => (answers.shift() ?? assert.fail("asked once more"))();
	const payment = signed(quote);
	assert.equal((await post(three, payment)).status, 500);
	assert.equal(rows()[1].status, "sending");
	const again = await post(three, payment);
	assert.deepEqual([again.status, (await again.json()).payment], [409, "unknown"]);
});
