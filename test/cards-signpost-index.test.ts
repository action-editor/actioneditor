/**
 * The cross-file card index (lib/cards/signpost-index.ts): cards of many
 * files filed under their signposts and words, related across files by
 * relate() (lib/linking/relate.ts), answered in the server's shapes.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCards, type CardWord } from "../lib/cards/chunk";
import { cardWords, hubsAnswer, relatedAnswer, SignpostIndex } from "../lib/cards/signpost-index";
import type { ScopeSignpost } from "../lib/cards/store";
import type { Card, Signpost } from "../lib/cards/types";
import type { RelatedResult, scopeHubs } from "../lib/clip/links/store";
import { noteId } from "../lib/clip/links/types";
import { rarityOf } from "../lib/linking/relate";

/** Lines said one after another, with a pause between them, as a transcript's words. */
function wordsOf(lines: string[]): CardWord[] {
	const words: CardWord[] = [];
	let at = 1;
	for (const line of lines) {
		for (const w of line.split(/\s+/)) {
			words.push({ text: w, start: at, end: at + 0.35 });
			at += 0.4;
		}
		at += 2.5;
	}
	return words;
}

const A = { provider: "Local", fileId: "a", name: "factory-a.webm" };
const B = { provider: "Local", fileId: "b", name: "visit-b.webm" };

const LINES_A = [
	"Welcome to the factory where we build foldable houses.",
	"Marco Bellini started this company to make housing cheaper.",
	"Every foldable house ships flat on a single truck and opens in a day.",
	"The weather today is lovely and the coffee is great.",
];
const LINES_B = [
	"Today I am visiting a startup in Las Vegas.",
	"Their foldable houses ship flat on one truck and unfold on site in a day.",
	"I met Marco Bellini who runs the factory floor.",
	"Next week we look at electric bikes.",
];

const cardsOf = (file: typeof A, lines: string[]) => buildCards(file, wordsOf(lines), null).cards;
const speechOf = (cards: Card[]) => cards.filter((c) => c.kind === "speech");
const saying = (cards: Card[], words: string) => {
	const card = speechOf(cards).find((c) => (c.text ?? "").includes(words));
	assert.ok(card, `a card says "${words}"`);
	return card;
};

function twoFiles() {
	const index = new SignpostIndex();
	const a = cardsOf(A, LINES_A);
	const b = cardsOf(B, LINES_B);
	index.setFile(A, "a1", a);
	index.setFile(B, "b1", b);
	return { index, a, b };
}

test("a name said in two files links their cards, with the kernel's sentence", () => {
	const { index, a, b } = twoFiles();
	const asked = saying(a, "Marco Bellini started");
	const there = saying(b, "I met Marco Bellini");
	const related = index.related({ ...A, t0: asked.t0, t1: asked.t1 });
	const link = related.find((r) => r.note.fileId === "b" && r.note.t0 === there.t0);
	assert.ok(link, "the other file's card is related");
	assert.equal(link.kind, "topic");
	assert.equal(link.strength, 0.6);
	assert.equal(link.why, 'Both are about "Marco Bellini".');
	assert.equal(link.sameFile, false);
	assert.equal(link.outgoing, true);
	assert.deepEqual(
		{ id: link.note.id, provider: link.note.provider, fileName: link.note.fileName, t1: link.note.t1 },
		{ id: noteId({ ...B, t0: there.t0, t1: there.t1 }), provider: "Local", fileName: "visit-b.webm", t1: there.t1 },
	);
	assert.ok((link.note.text ?? "").startsWith("I met Marco Bellini"));
});

test("shared words link cards across files; the card asked about and its own stretch are never related to themselves", () => {
	const { index, a, b } = twoFiles();
	const asked = saying(a, "Every foldable house ships flat");
	const there = saying(b, "Their foldable houses ship flat");
	const related = index.related({ ...A, t0: asked.t0, t1: asked.t1 });
	const cross = related.filter((r) => r.note.fileId === "b" && r.note.t0 === there.t0);
	assert.ok(cross.length > 0, "the other file's card about shipping flat is related");
	assert.ok(cross.some((r) => /^Both about /.test(r.why) || /^Says much the same: /.test(r.why)), cross.map((r) => r.why).join(" / "));
	assert.ok(related.every((r) => !(r.note.fileId === "a" && r.note.t0 < asked.t1 && r.note.t1 > asked.t0)));
	for (const r of related.filter((x) => x.note.fileId === "a")) assert.equal(r.sameFile, true);
	// The weather card shares nothing with anything.
	const weather = saying(a, "The weather today");
	assert.deepEqual(index.related({ ...A, t0: weather.t0, t1: weather.t1 }), []);
});

test("rarity is rarityOf's over the speech cards held", () => {
	const { index, a, b } = twoFiles();
	const speech = [...speechOf(a).map((c) => ({ ...c, ...A })), ...speechOf(b).map((c) => ({ ...c, ...B }))];
	const expected = rarityOf(speech);
	for (const w of new Set(speech.flatMap((c) => cardWords(c)))) assert.equal(index.rarity(w), expected(w), w);
	assert.equal(index.rarity("never-said"), expected("never-said"));
});

test("a file put in again replaces its cards; a removed file takes its links and hubs with it", () => {
	const { index, a } = twoFiles();
	const asked = saying(a, "Marco Bellini started");
	const note = { ...A, t0: asked.t0, t1: asked.t1 };
	const cardsBefore = index.cardCount;
	index.setFile(B, "b1", cardsOf(B, LINES_B));
	assert.equal(index.cardCount, cardsBefore, "the same cards again are not counted twice");
	assert.equal(index.stampOf("Local", "b"), "b1");
	assert.ok(index.related(note).some((r) => r.note.fileId === "b"));
	const marco = index.hubs().find((h) => h.label === "Marco Bellini");
	assert.ok(marco);
	assert.deepEqual(index.cardsUnder(marco.kind, marco.key).map((c) => c.fileId), ["a", "b"]);

	// The file's words change: the name is gone from it.
	index.setFile(B, "b2", cardsOf(B, ["Today I am visiting a startup in Las Vegas.", "Next week we look at electric bikes."]));
	assert.equal(index.stampOf("Local", "b"), "b2");
	assert.equal(
		index.related(note).filter((r) => r.note.fileId === "b" && r.why.includes("Marco Bellini")).length,
		0,
	);

	assert.equal(index.removeFile("Local", "b"), true);
	assert.equal(index.removeFile("Local", "b"), false);
	assert.equal(index.stampOf("Local", "b"), undefined);
	assert.ok(index.related(note).every((r) => r.note.fileId === "a"));
	assert.ok(index.hubs().every((h) => h.files === 1));
	assert.deepEqual(index.files().map((f) => f.fileId), ["a"]);
	assert.equal(index.cardCount, a.filter((c) => c.t1 > c.t0).length);
});

test("one file's many cards do not crowd out the rest; scope and kinds narrow the answer", () => {
	const { index, a } = twoFiles();
	const C = { provider: "Local", fileId: "c", name: "many-c.webm" };
	index.setFile(
		C,
		"c1",
		cardsOf(C, [
			"Marco Bellini on the first prototype.",
			"Marco Bellini on the second prototype.",
			"Marco Bellini on the third prototype.",
			"Marco Bellini on the fourth prototype.",
			"Marco Bellini on the fifth prototype.",
		]),
	);
	const asked = saying(a, "Marco Bellini started");
	const note = { ...A, t0: asked.t0, t1: asked.t1 };
	const cardsFrom = (rs: ReturnType<SignpostIndex["related"]>, fileId: string) => new Set(rs.filter((r) => r.note.fileId === fileId).map((r) => r.note.id)).size;

	const all = index.related(note, { perFile: 2, limit: 50 });
	assert.equal(cardsFrom(all, "c"), 2);
	assert.ok(cardsFrom(all, "b") >= 1, "the quieter file still shows");

	const noB = index.related(note, { limit: 50, inScope: (f) => f.fileId !== "b" });
	assert.equal(cardsFrom(noB, "b"), 0);
	assert.ok(cardsFrom(noB, "c") > 0);

	const onlyEntity = index.related(note, { kinds: ["entity"] });
	assert.ok(onlyEntity.every((r) => r.kind === "entity"));

	const few = index.related(note, { limit: 2 });
	assert.equal(few.length, 2);
	assert.ok(few[0].strength >= few[1].strength);
});

test("hubs: signposts in the most files first, labelled as most cards say them, notes taking turns between files", () => {
	const { index } = twoFiles();
	const hubs = index.hubs();
	const marco = hubs.find((h) => h.label === "Marco Bellini");
	assert.ok(marco, hubs.map((h) => h.label).join(", "));
	assert.deepEqual({ kind: marco.kind, label: marco.label, cards: marco.cards, files: marco.files }, { kind: "topic", label: "Marco Bellini", cards: 2, files: 2 });
	assert.deepEqual(marco.notes.map((n) => n.fileId), ["a", "b"]);
	assert.equal(marco.notes[1].fileName, "visit-b.webm");
	for (let i = 1; i < hubs.length; i++) assert.ok(hubs[i - 1].files >= hubs[i].files);
	assert.ok(hubs.every((h) => h.cards >= 2));
	assert.deepEqual(index.hubs({ notes: 1 }).find((h) => h.key === marco.key)?.notes.length, 1);
	// A name said once in each of two files is a hub only while both files are in the scope.
	assert.equal(index.hubs({ inScope: (f) => f.fileId === "a" }).find((h) => h.key === marco.key), undefined);
});

test("a voice nobody named is never a hub, and cards with no length are left out", () => {
	const index = new SignpostIndex();
	const voice: Signpost = { kind: "person", key: "voice:Local:v:0", label: "Speaker 1" };
	const named: Signpost = { kind: "person", key: "ada lovelace", label: "Ada Lovelace" };
	const card = (t0: number, t1: number, signposts: Signpost[]): Card => ({ kind: "speech", t0, t1, text: "hello there", signposts });
	index.setFile({ provider: "Local", fileId: "v" }, "v1", [card(0, 5, [voice, named]), card(10, 15, [voice, named]), card(20, 20, [named])]);
	assert.equal(index.cardCount, 2);
	assert.deepEqual(index.hubs().map((h) => h.key), ["ada lovelace"]);
});

test("answers have the server's shapes: GET /api/clip-links/related and /api/clip-links/hubs", () => {
	const { index, a } = twoFiles();
	const asked = saying(a, "Marco Bellini started");
	const related: RelatedResult = relatedAnswer(index, { ...A, t0: asked.t0, t1: asked.t1 }, { files: 5 });
	assert.equal(related.files, 5);
	assert.equal(related.analysed, 2);
	assert.equal(related.truncated, false);
	assert.ok(related.hubs?.some((h) => h.topic === "Marco Bellini" && h.count === 2 && h.files === 2));
	// The scope can never be smaller than the files that have cards.
	assert.equal(relatedAnswer(index, { ...A, t0: asked.t0, t1: asked.t1 }, { files: 0 }).files, 2);

	const hubs: Awaited<ReturnType<typeof scopeHubs>> = hubsAnswer(index, { files: 2 });
	const marco = hubs.hubs.find((h) => h.topic === "Marco Bellini");
	assert.ok(marco);
	assert.equal(marco.kind, "topic");
	assert.deepEqual(marco.notes.map((n) => n.fileId), ["a", "b"]);
	const post: ScopeSignpost[] = index.hubs();
	assert.ok(post.length > 0);
	assert.equal(hubsAnswer(index, { files: 2 }, { inScope: (f) => f.fileId === "a" }).analysed, 1);
});
