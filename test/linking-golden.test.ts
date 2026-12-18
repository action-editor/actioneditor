/**
 * What today's word, overlap, fusing and linking helpers answer for fixed
 * inputs, saved in test/fixtures/linking-golden.json. The linking kernel
 * replaces these helpers
 * one caller at a time; this file is what "no behaviour change" is checked
 * against. A deliberate change is recorded with GOLDEN_WRITE=1.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cardCandidates } from "../lib/cards/ideas";
import { ideasOverlapSubstantially, ideasTouch } from "../lib/clip/idea-finalize";
import { contentWords, cosine, keepTopLinks, looseLinks, topicHubs } from "../lib/clip/links/score";
import { type LinkNoteInfo, noteOverlap } from "../lib/clip/links/types";
import { fuseHits, tokenizeQuery } from "../lib/media/search/fuse";
import { anyWordTerms, cocoTermsFor, contentQuery, visualQuery } from "../lib/media/search/search";
import type { RawHit } from "../lib/media/search/types";

const FIXTURE = join(import.meta.dirname, "fixtures/linking-golden.json");

const TEXTS = [
	"two kinds of people",
	"How much does the house cost?",
	"The factory's running three shifts, building houses",
	"people talking, a person talks; they talked about pricing and prices",
	"Foldhome Casita — $60,000 (2024)",
	"it's the best, isn't it? Don't you think",
	"cars or trucks or a dog",
	"  ",
	"Ünïcödé café naïve résumé",
	"AI-generated B-roll, 16:9 and 9:16",
];

const note = (fileId: string, t0: number, t1: number, text: string, extra: Partial<LinkNoteInfo> = {}): LinkNoteInfo => ({
	provider: "SharedStorage",
	fileId,
	t0,
	t1,
	text,
	...extra,
});

const NOTES: LinkNoteInfo[] = [
	note("a", 0, 20, "The house costs sixty thousand dollars and ships folded on a truck", { speaker: "Paolo", score: 0.8, entities: ["Foldhome"] }),
	note("a", 15, 40, "We fold the house so it ships on a truck anywhere in the country", { speaker: "Paolo", score: 0.6 }),
	note("a", 120, 150, "The factory builds a house every ninety minutes on the line", { speaker: "Marco", score: 0.7, entities: ["Foldhome", "factory"] }),
	note("b", 5, 30, "People ask how much the house costs, and the answer is sixty thousand", { speaker: "Host", score: 0.9 }),
	note("b", 60, 95, "There are two kinds of people: those who rent and those who build", { score: 0.5 }),
	note("c", 0, 12, "Our factory line is the reason the price stays low", { speaker: "Marco", score: 0.4, entities: ["factory"] }),
	note("c", 30, 55, "A dog runs across the yard while the truck unloads", { score: 0.3 }),
];

const hit = (fileId: string, t0: number, t1: number, source: RawHit["source"], score: number, snippet: string): RawHit => ({
	provider: "SharedStorage",
	fileId,
	t0,
	t1,
	source,
	score,
	snippet,
});

const HITS: RawHit[] = [
	hit("a", 10, 14, "transcript", 0.9, "the house costs sixty"),
	hit("a", 12, 13, "ocr", 0.7, "$60,000"),
	hit("a", 15.5, 18, "caption", 0.5, "a man points at a house"),
	hit("a", 40, 44, "caption", 0.6, "a house on a truck"),
	hit("a", 300, 302, "object", 0.4, "truck"),
	hit("b", 0, 0, "name", 1, "house tour.mp4"),
	hit("b", 62, 66, "transcript", 0.8, "two kinds of people"),
	hit("b", 64, 70, "entity", 0.6, "Foldhome"),
	hit("c", 5, 9, "visual", 0.55, ""),
	hit("c", 7, 11, "transcript", 0.3, "the factory line"),
	hit("c", -3, 2, "caption", 1.4, "out of range values"),
];

const IDEAS = [
	{ start_sec: 0, end_sec: 30 },
	{ start_sec: 28, end_sec: 60 },
	{ start_sec: 10, end_sec: 20 },
	{ start_sec: 14, end_sec: 45 },
	{ start_sec: 60, end_sec: 90 },
];

const r4 = (n: number) => Math.round(n * 10_000) / 10_000;

function compute() {
	const words: Record<string, unknown> = {};
	for (const text of TEXTS) {
		const tokens = tokenizeQuery(text);
		words[text] = {
			tokenizeQuery: tokens,
			contentWords: contentWords(text),
			contentQuery: contentQuery(text),
			anyWordTerms: anyWordTerms(text),
			visualQuery: visualQuery(text),
			cocoTermsFor: cocoTermsFor(tokens),
		};
	}

	const overlaps: Record<string, unknown> = {};
	for (let i = 0; i < NOTES.length; i++) {
		for (let j = i + 1; j < NOTES.length; j++) {
			const o = noteOverlap(NOTES[i], NOTES[j]);
			if (o > 0) overlaps[`${i}-${j}`] = r4(o);
		}
	}
	const ideas: Record<string, unknown> = {};
	for (let i = 0; i < IDEAS.length; i++) {
		for (let j = i + 1; j < IDEAS.length; j++) {
			ideas[`${i}-${j}`] = { touch: ideasTouch(IDEAS[i], IDEAS[j]), same: ideasOverlapSubstantially(IDEAS[i], IDEAS[j]) };
		}
	}

	const fused = (windowSec?: number) =>
		fuseHits(HITS, windowSec ? { windowSec } : {}).map((m) => ({
			file: m.fileId,
			t0: r4(m.t0),
			t1: r4(m.t1),
			on: m.matchedOn,
			score: r4(m.score),
			snippet: m.snippet,
		}));

	const links = looseLinks(NOTES);
	const at = (n: { fileId: string; t0: number; t1: number }) => `${n.fileId}@${n.t0}-${n.t1}`;
	const linkRows = (list: typeof links) =>
		list.map((l) => ({ a: at(l.a), b: at(l.b), kind: l.kind, strength: r4(l.strength), why: l.why }));

	const speech = NOTES.filter((n) => n.fileId === "a").map((n, i) => ({
		kind: "speech" as const,
		t0: n.t0 + i * 30,
		t1: n.t1 + i * 30,
		label: `Card ${i + 1}`,
		summary: n.text ?? "",
		role: i === 0 ? "hook" : "body",
		speaker: n.speaker,
		signposts: [],
	}));
	const candidates = cardCandidates(speech as never, []).map((c) => ({
		cards: c.cards,
		spans: c.spans.map((s) => [r4(s.t0), r4(s.t1)]),
		joined: c.joined,
		link: c.link ?? null,
		score: r4(c.score),
		why: c.why,
	}));

	return {
		words,
		overlaps,
		ideas,
		fuse: { default: fused(), wide: fused(10) },
		cosine: [r4(cosine([1, 0, 0], [1, 0, 0])), r4(cosine([1, 2, 3], [3, 2, 1])), r4(cosine([1, 0], [0, 1])), r4(cosine(null, [1])), r4(cosine([0, 0], [0, 0]))],
		links: linkRows(links),
		kept: linkRows(keepTopLinks(links)),
		hubs: topicHubs(NOTES, { minNotes: 2 }).map((h) => ({ topic: h.topic, files: h.files, notes: h.notes.map(at) })),
		candidates,
	};
}

test("today's word, overlap, fusing and linking answers are unchanged", () => {
	const now = JSON.parse(JSON.stringify(compute()));
	if (process.env.GOLDEN_WRITE === "1" || !existsSync(FIXTURE)) {
		writeFileSync(FIXTURE, `${JSON.stringify(now, null, "\t")}\n`);
	}
	const saved = JSON.parse(readFileSync(FIXTURE, "utf8"));
	for (const part of Object.keys(now)) {
		assert.deepEqual(now[part], saved[part], `${part} changed; if that is intended, rerun with GOLDEN_WRITE=1`);
	}
	assert.deepEqual(Object.keys(saved).sort(), Object.keys(now).sort());
});

test("the fixed inputs exercise every helper", () => {
	const now = compute();
	assert.ok(Object.keys(now.overlaps).length > 0, "some notes overlap");
	assert.ok(now.fuse.default.length > 0 && now.fuse.default.length < HITS.length, "hits were fused into fewer moments");
	assert.ok(now.links.length > 0, "the notes link");
	assert.ok(now.hubs.length > 0, "the notes share a topic");
});
