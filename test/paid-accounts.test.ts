/**
 * Several accounts of this site's own for paid runs (lib/site/paid-accounts.ts): what of the setting is taken, how a
 * change is laid over it, the order they are tried in, and which machine account a run gets.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	ACCOUNT_RUNS_MAX,
	accountRef,
	accountsFor,
	accountTakes,
	chooseMachineAccount,
	inOrder,
	kindOfJob,
	kindOfProvider,
	type MachineAccountLoad,
	type OrderedAccount,
	ownAccountsOf,
	PAID_ACCOUNTS_MAX,
	parseAccountRef,
	parsePaidAccounts,
	waysOf,
	withJobOrder,
	withOrder,
	withoutAccount,
	withRule,
} from "../lib/site/paid-accounts";
import { WORKFLOW_PRICE_KEYS } from "../lib/site/workflow-paid";
import { WRITTEN_STEPS, workflowPriceLines } from "../lib/site/workflow-price-table";

const A = "aaaaaaaaaa";
const B = "bbbbbbbbbb";
const at = (provider: string, keyId: string | null = ""): OrderedAccount => ({ provider, keyId });
const names = (accounts: readonly OrderedAccount[]) => accounts.map((a) => accountRef(a.provider, a.keyId));

test("an account's name: the provider for its first, and its key's id with it for any further one", () => {
	for (const [provider, keyId, name] of [["clore", "", "clore"], ["clore", null, "clore"], ["huggingface", A, `huggingface:${A}`]] as const) {
		assert.equal(accountRef(provider, keyId), name);
		assert.deepEqual(parseAccountRef(name), { provider, keyId: keyId ?? "" });
	}
	for (const none of ["", "salad", `salad:${A}`, "clore:", "clore:short", `clore:${A}a`, `clore:${A.toUpperCase()}`, `clore:${A}\n`, "Clore", null, 5, ["clore"]]) assert.equal(parseAccountRef(none), null, JSON.stringify(none));
	assert.deepEqual(["clore", "huggingface", "anthropic", "openai", "gemini", "salad", ""].map(kindOfProvider), ["machine", "machine", "ai", "ai", "ai", null, null]);
});

test("every priced part of a step is done by one kind of account, and a kind is sold in the ways that need it", () => {
	// The column of the price list each part's price stands in.
	const lines = [WRITTEN_STEPS, []].flatMap((aiSteps) => workflowPriceLines(Object.fromEntries(WORKFLOW_PRICE_KEYS.map((key, n) => [key, n + 1])), aiSteps));
	WORKFLOW_PRICE_KEYS.forEach((key, n) => {
		const [inAi, inMachine] = [lines.some((l) => l.ai === n + 1), lines.some((l) => l.machine === n + 1)];
		assert.deepEqual([inAi, inMachine], kindOfJob(key) === "ai" ? [true, false] : [false, true], key);
	});
	assert.deepEqual([waysOf("machine").map((w) => w.id), waysOf("ai").map((w) => w.id)], [["highlevel", "x402"], ["highlevel", "x402"]]);
});

test("the setting is taken as a whole or not at all", () => {
	const saved = { order: ["huggingface", `clore:${A}`, "openai"], jobs: { render: ["clore"], translateAi: ["gemini"] }, rules: { clore: { off: true as const }, openai: { ways: ["x402"], runs: 500 } } };
	assert.deepEqual(parsePaidAccounts(saved), saved);
	assert.deepEqual(parsePaidAccounts({ order: ["clore", "clore"], rules: { clore: { ways: ["x402", "x402"] } } }), { order: ["clore"], rules: { clore: { ways: ["x402"] } } }, "each once");
	for (const nothing of [null, {}, { order: [] }, { jobs: {} }, { jobs: { render: [] } }, { rules: {} }, { rules: { clore: {} } }]) assert.equal(parsePaidAccounts(nothing), null, JSON.stringify(nothing));
	const many = Array.from({ length: PAID_ACCOUNTS_MAX + 1 }, (_, n) => `clore:${String(n).padStart(10, "0")}`);
	for (const wrong of [
		undefined, "clore", ["clore"], 5, { accounts: [] },
		{ order: "clore" }, { order: ["salad"] }, { order: [null] }, { order: many }, { order: null },
		{ jobs: [] }, { jobs: { renders: ["clore"] } }, { jobs: { render: "clore" } }, { jobs: { render: ["anthropic"] } }, { jobs: { translateAi: ["clore"] } },
		{ rules: [] }, { rules: { salad: { off: true } } }, { rules: { clore: null } }, { rules: { clore: { off: false } } }, { rules: { clore: { cap: 5 } } },
		{ rules: { clore: { ways: [] } } }, { rules: { clore: { ways: ["paypal"] } } }, { rules: { clore: { ways: "x402" } } },
		{ rules: { clore: { runs: 0 } } }, { rules: { clore: { runs: 1.5 } } }, { rules: { clore: { runs: "5" } } }, { rules: { clore: { runs: ACCOUNT_RUNS_MAX + 1 } } },
		{ rules: Object.fromEntries(many.map((ref) => [ref, { off: true }])) },
	]) assert.equal(parsePaidAccounts(wrong), undefined, JSON.stringify(wrong)?.slice(0, 80));
	assert.ok(parsePaidAccounts({ order: many.slice(1), rules: { clore: { runs: ACCOUNT_RUNS_MAX } } }));
});

test("a change is laid over what is saved, and what then says nothing is taken out", () => {
	const saved = { order: ["clore", "openai", "huggingface"], jobs: { render: ["clore"] }, rules: { clore: { runs: 5 } } };
	assert.deepEqual(withOrder(saved, "machine", ["huggingface", "clore"]), { ...saved, order: ["huggingface", "clore", "openai"] }, "the AI accounts keep theirs");
	assert.deepEqual(withOrder(saved, "ai", ["gemini", "openai"])?.order, ["gemini", "openai", "clore", "huggingface"]);
	assert.deepEqual(withOrder(null, "ai", ["gemini"]), { order: ["gemini"] });
	assert.deepEqual(withRule(saved, "clore", { off: true })?.rules, { clore: { runs: 5, off: true } });
	assert.deepEqual(withRule(saved, "clore", { runs: undefined }), { order: saved.order, jobs: saved.jobs });
	assert.deepEqual(withRule(saved, "openai", { ways: ["x402"] })?.rules, { clore: { runs: 5 }, openai: { ways: ["x402"] } });
	assert.deepEqual(withRule(null, "clore", { off: true }), { rules: { clore: { off: true } } });
	assert.deepEqual(withJobOrder(saved, "voice", ["huggingface"])?.jobs, { render: ["clore"], voice: ["huggingface"] });
	assert.deepEqual(withJobOrder(saved, "render", []), { order: saved.order, rules: saved.rules });
	// The next account that is connected first at its provider gets this one's name.
	assert.deepEqual(withoutAccount(saved, "clore"), { order: ["openai", "huggingface"] });
	assert.deepEqual([withoutAccount({ rules: { clore: { off: true } } }, "clore"), withoutAccount(null, "clore")], [null, null]);
});

test("the order: the owner's first, then Clore before Hugging Face, the first at each before its others, and else the oldest", () => {
	const all = [at("huggingface", B), at("gemini"), at("huggingface"), at("clore", A), at("anthropic"), at("clore"), at("huggingface", A)];
	const byItself = ["clore", `clore:${A}`, "huggingface", `huggingface:${B}`, `huggingface:${A}`];
	assert.deepEqual(names(inOrder("machine", all, undefined)), byItself);
	assert.deepEqual(names(inOrder("ai", all, [])), ["anthropic", "gemini"]);
	assert.deepEqual(names(inOrder("machine", all, [`huggingface:${A}`, "openai", "clore"])), [`huggingface:${A}`, "clore", `clore:${A}`, "huggingface", `huggingface:${B}`], "one it does not name is tried after those");
	assert.deepEqual(names(inOrder("machine", all, ["clore:gone012345", "huggingface"]))[0], "huggingface", "one that is gone counts for nothing");
	assert.deepEqual(names(all).length, 7, "the list it was given is left as it was");
	// One job on accounts of its own.
	const saved = { order: ["huggingface"], jobs: { render: [`clore:${A}`, "clore"], voice: ["clore:gone012345"], copyMachine: [`huggingface:${B}`, "clore:gone012345"] } };
	assert.deepEqual(names(accountsFor("render", all, saved)), [`clore:${A}`, "clore"], "and on no other");
	assert.deepEqual(names(accountsFor("transcribe", all, saved)), ["huggingface", "clore", `clore:${A}`, `huggingface:${B}`, `huggingface:${A}`]);
	assert.deepEqual(names(accountsFor("translateAi", all, saved)), ["anthropic", "gemini"]);
	assert.deepEqual([ownAccountsOf("copyMachine", all, saved), ownAccountsOf("voice", all, saved), ownAccountsOf("render", all, null)], [[`huggingface:${B}`], null, null]);
	assert.deepEqual(names(accountsFor("voice", all, saved)), names(accountsFor("transcribe", all, saved)), "all it kept to are gone: it goes by the order for all");
});

test("a switch and the ways an account is used for", () => {
	const saved = { rules: { clore: { off: true as const }, [`clore:${A}`]: { ways: ["x402"] }, huggingface: { runs: 5 } } };
	const takes = (a: OrderedAccount) => ["highlevel", "x402"].map((way) => accountTakes(a, way, saved));
	assert.deepEqual([takes(at("clore")), takes(at("clore", A)), takes(at("huggingface", null)), takes(at("openai"))], [[false, false], [false, true], [true, true], [true, true]]);
	assert.equal(accountTakes(at("clore"), "highlevel", null), true);
});

test("which machine account a run gets", () => {
	const load = (up: number, open = 0, stuck = false): MachineAccountLoad => ({ up, open, stuck });
	const choose = (...accounts: MachineAccountLoad[]) => {
		const chosen = chooseMachineAccount(accounts);
		return chosen && accounts.indexOf(chosen);
	};
	assert.equal(choose(), null);
	for (const [n, why, ...accounts] of [
		[0, "the first of two that have nothing to do", load(1), load(1)],
		[1, "the first is at work", load(1, 1), load(1)],
		[0, "a machine of the first has nothing to do", load(2, 1), load(1)],
		// The owner put it first: it costs a few minutes once, and is up for the next runs.
		[0, "none is up at the first, so one is started there", load(0), load(1)],
		[0, "nor is one started at the second then", load(1), load(0)],
		[0, "none is started elsewhere while the first is only at work", load(1, 1), load(0)],
		[2, "a free one after that", load(1, 1), load(0), load(1)],
		[1, "the shorter line, by machine", load(1, 3), load(2, 4)],
		[0, "of two equal lines the earlier", load(1, 2), load(2, 4)],
		[1, "one that is being started has its line too", load(0, 2), load(1, 1)],
		[1, "one could not start a machine", load(0, 0, true), load(1, 5)],
		[0, "none could: the first is tried again", load(0, 0, true), load(0, 0, true)],
	] as Array<[number, string, ...MachineAccountLoad[]]>) assert.equal(choose(...accounts), n, why);
});
