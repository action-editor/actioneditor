import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { StructuredCompleteFn } from "../lib/ai-director/structured";
import type { CardWord } from "../lib/cards/chunk";
import { SEAM_BATCH } from "../lib/cards/refine";
import { cardsStamp, cardsWorkPlan, localCardSet, runAccountCards, runLocalCards, type SavedCards, seamBatches } from "../lib/cards/tab-run";
import type { Card } from "../lib/cards/types";

const FILE = { provider: "Local", fileId: "f1" };

function talk(): { words: CardWord[]; overview: { turns: Array<[number, number, number]> } } {
	const lines: Array<[number, string]> = [
		[0, "So how did you find your first ten customers for the product?"],
		[1, "We went door to door in the neighbourhood for three weeks. Nobody wanted to talk at first but by the end we had ten paying customers."],
		[0, "And what would you tell a founder who is starting today?"],
		[1, "You should talk to customers before you write any code. That one habit saved us about six months of wasted work."],
	];
	const words: CardWord[] = [];
	const turns: Array<[number, number, number]> = [];
	let at = 0;
	for (const [speaker, text] of lines) {
		const start = at;
		for (const w of text.split(/\s+/)) {
			words.push({ text: w, start: at, end: at + 0.35 });
			at += 0.4;
		}
		turns.push([speaker, start, at]);
		at += 0.6;
	}
	return { words, overview: { turns } };
}

/** A model that keeps every cut and labels every card it is shown. */
function model(log: string[] = []): StructuredCompleteFn {
	return async (opts) => {
		if (opts.prompt.startsWith("Seam ")) {
			log.push("seams");
			const count = (opts.prompt.match(/^Seam \d+/gm) ?? []).length;
			const cuts = [...opts.prompt.matchAll(/the second card starts at (\d+) now/g)].map((m) => Number(m[1]));
			return JSON.stringify({ seams: Array.from({ length: count }, (_, i) => ({ seam: i + 1, start: cuts[i] })) });
		}
		log.push("labels");
		const count = (opts.prompt.match(/^\d+(?: \[S\d+\])? \d+:\d\d: "/gm) ?? []).length;
		return JSON.stringify({
			cards: Array.from({ length: count }, (_, i) => ({ n: i + 1, summary: `Summary ${i + 1}`, role: "claim", topics: ["customers"] })),
			links: count > 1 ? [{ from: 1, to: 2, kind: "question_answer" }] : [],
		});
	};
}

test("a device-only file is cut, read and saved without a network call", async () => {
	const { words, overview } = talk();
	const before = localCardSet({ file: FILE, words, overview, saved: null });
	const speech = before.cards.filter((c) => c.kind === "speech");
	assert.equal(speech.length, 4);
	assert.equal(before.labelled, false);
	assert.equal(before.refined, false);

	const realFetch = globalThis.fetch;
	globalThis.fetch = (() => {
		throw new Error("a device-only run must not fetch");
	}) as typeof fetch;
	const saves: SavedCards[] = [];
	const steps: string[] = [];
	try {
		const out = await runLocalCards({ file: FILE, words, overview, saved: null }, model(), {
			save: async (cards) => void saves.push(structuredClone(cards)),
			onProgress: (p) => steps.push(`${p.step}:${p.done}/${p.total}`),
		});
		assert.deepEqual({ labelled: out.labelled, unread: out.unread, stopped: out.stopped }, { labelled: 4, unread: 0, stopped: false });
	} finally {
		globalThis.fetch = realFetch;
	}
	assert.ok(steps.includes("summaries:4/4"), steps.join(" "));
	const last = saves[saves.length - 1];
	assert.equal(last.refined, true);
	assert.equal(last.stamp, cardsStamp(words, overview));
	assert.ok(last.speech.every((c) => c.labelled && c.summary));
	assert.ok(last.links.some((l) => l.kind === "question_answer"));

	// What was saved is what the previewer shows the next time, with no model.
	const after = localCardSet({ file: FILE, words, overview, saved: last });
	assert.equal(after.labelled, true);
	assert.equal(after.refined, true);
	const first = after.cards.find((c) => c.kind === "speech") as Card;
	assert.equal(first.summary, "Summary 1");
	assert.ok(first.signposts.some((s) => s.kind === "topic" && s.label === "customers"));
	assert.ok(after.links.some((l) => l.kind === "question_answer"));
});

test("a second run asks nothing about cards already read, and new words start over", async () => {
	const { words, overview } = talk();
	let saved: SavedCards | null = null;
	await runLocalCards({ file: FILE, words, overview, saved }, model(), { save: async (c) => void (saved = structuredClone(c)) });
	const log: string[] = [];
	const again = await runLocalCards({ file: FILE, words, overview, saved }, model(log), { save: async () => {} });
	assert.deepEqual(log, []);
	assert.equal(again.labelled, 0);

	const more = [...words, { text: "Thanks.", start: 200, end: 200.4 }];
	const fresh = localCardSet({ file: FILE, words: more, overview, saved });
	assert.equal(fresh.labelled, false);
	assert.ok(fresh.cards.filter((c) => c.kind === "speech").every((c) => !c.labelled));
});

test("a stop keeps the batches already saved and reports it", async () => {
	const { words, overview } = talk();
	const ctl = new AbortController();
	const saves: SavedCards[] = [];
	const out = await runLocalCards({ file: FILE, words, overview, saved: null }, model(), {
		signal: ctl.signal,
		save: async (c) => {
			saves.push(structuredClone(c));
			// Stopped right after the cuts are saved.
			ctl.abort();
		},
	});
	assert.equal(out.stopped, true);
	assert.equal(out.labelled, 0);
	assert.equal(saves.length, 1);
	assert.equal(saves[0].refined, true);
});

test("an unreadable batch leaves its cards for the next run", async () => {
	const { words, overview } = talk();
	let saved: SavedCards | null = null;
	const bad: StructuredCompleteFn = async (opts) => (opts.prompt.startsWith("Seam ") ? model()(opts) : "not json");
	const out = await runLocalCards({ file: FILE, words, overview, saved }, bad, { save: async (c) => void (saved = structuredClone(c)) });
	assert.equal(out.labelled, 0);
	assert.equal(out.unread, 4);
	assert.equal(localCardSet({ file: FILE, words, overview, saved }).labelled, false);
});

test("a library file posts its cuts and each batch of summaries to the cards routes", async () => {
	const cards: Card[] = Array.from({ length: 35 }, (_, i) => ({ kind: "speech" as const, t0: i * 10, t1: i * 10 + 9, speaker: 0, text: `Point number ${i} about pricing.`, signposts: [] }));
	cards[0].labelled = true;
	cards[0].summary = "Already read";
	const calls: Array<{ url: string; body?: Record<string, unknown> }> = [];
	const fetcher = async (url: string, init?: RequestInit) => {
		const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
		calls.push({ url, body });
		if (url.startsWith("/api/cards/seams?")) return Response.json({ refined: false, seams: [{ lines: ["One.", "Two."], cut: 1 }] });
		if (url === "/api/cards/seams") return Response.json({ refined: true, moved: 1, joined: 0 });
		if (url.startsWith("/api/cards?")) return Response.json({ cards });
		return Response.json({ labelled: (body?.labels as unknown[]).length, links: 0 });
	};
	const out = await runAccountCards({ provider: "HighLevel", fileId: "b1", sourceId: "s1" }, model(), { fetch: fetcher });
	assert.equal(out.labelled, 34);
	assert.equal(out.moved, 1);
	const posts = calls.filter((c) => c.url === "/api/cards/label");
	assert.deepEqual(posts.map((c) => (c.body?.labels as unknown[]).length), [30, 4]);
	assert.equal(posts[0].body?.sourceId, "s1");
	assert.deepEqual(calls.find((c) => c.url === "/api/cards/seams")?.body?.answers, [{ seam: 1, start: 2 }]);
	assert.ok(calls[0].url.includes("sourceId=s1"));
});

test("a route that says no stops the run with its reason", async () => {
	const fetcher = async () => Response.json({ error: "Unauthorized" }, { status: 401 });
	await assert.rejects(runAccountCards({ provider: "HighLevel", fileId: "b1" }, model(), { fetch: fetcher }), /Unauthorized/);
});

test("seam questions stay under the batch size and the prompt limit", () => {
	const short = Array.from({ length: 40 }, () => ({ lines: ["A short line.", "Another one."], cut: 1 }));
	assert.deepEqual(seamBatches(short).map((b) => b.length), [SEAM_BATCH, SEAM_BATCH, 8]);
	const long = Array.from({ length: 16 }, () => ({ lines: Array.from({ length: 4 }, () => "x".repeat(260)), cut: 2 }));
	const batches = seamBatches(long);
	assert.ok(batches.length > 1);
	for (const batch of batches) assert.ok(batch.reduce((n, s) => n + s.lines.join("").length, 0) <= 8000);
	assert.equal(batches.flat().length, 16);
});

test("where the model runs, by device and by who is asking", () => {
	// A capable computer runs it itself for everyone, and nothing is sent.
	for (const guest of [true, false]) for (const local of [true, false]) assert.deepEqual(cardsWorkPlan({ fit: "gpu", guest, local }), { run: "here", slow: false });
	// No graphics card: a guest and a device-only file still run here; an account's library file tries the cloud first.
	assert.deepEqual(cardsWorkPlan({ fit: "cpu", guest: true, local: true }), { run: "here", slow: true });
	assert.deepEqual(cardsWorkPlan({ fit: "cpu", guest: false, local: true }), { run: "here", slow: true });
	assert.deepEqual(cardsWorkPlan({ fit: "cpu", guest: false, local: false }), { run: "cloud", orHere: true });
	// A phone: a guest signs up, an account goes to the cloud or is asked to upgrade.
	assert.deepEqual(cardsWorkPlan({ fit: "none", guest: true, local: true }), { run: "signup" });
	assert.deepEqual(cardsWorkPlan({ fit: "none", guest: false, local: true }), { run: "cloud", orHere: false });
	assert.deepEqual(cardsWorkPlan({ fit: "none", guest: false, local: false }), { run: "cloud", orHere: false });
});

test("the button is wired to this computer's model, the cloud and the prompts", () => {
	const work = readFileSync("packages/actioneditor-editor/services/cards-work.ts", "utf8");
	assert.match(work, /completeOnThisComputer\(/);
	assert.match(work, /completeOnCloud\(/);
	// A guest whose device holds no model is told so, with the cloud offered after the line.
	assert.match(work, /offerCloudToGuest\(line\);\s*throw new CardsNeedPlanError\(`\$\{line\} \$\{cloudOptionLine\(\)\}`\.trim\(\)\);/);
	assert.match(work, /requestUpgrade\(err\.upgrade\.feature/);
	assert.match(work, /setLocalSourceCards\(file\.fileId/);
	const explorer = readFileSync("packages/actioneditor-editor/editor/CardsExplorer.tsx", "utf8");
	assert.match(explorer, /readLocalCards/);
	assert.match(explorer, /<CardsWriter /);
	assert.doesNotMatch(explorer, /only on this device\./);
	// The cloud call for cards never spends a trial credit, so a Free account is told to upgrade.
	const cloud = readFileSync("lib/ai-director/director-complete.ts", "utf8");
	const fn = cloud.slice(cloud.indexOf("export async function completeOnCloud"), cloud.indexOf("/** Where the last Built In AI answer came from."));
	assert.doesNotMatch(fn, /trial:/);
	assert.match(fn, /CloudNotCoveredError/);
});
