/**
 * The index of the cards of every file on this computer
 * (packages/actioneditor-editor/services/local-card-index.ts): built on the
 * first question from each file's saved record, kept in step by the writes
 * the store reports (a quiet card save included), a removed file taken out,
 * and never a request to a server. The store here is a map; IndexedDB
 * itself is covered by the browser check (test/browser/local-cross-file-links.spec.ts).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCards } from "../lib/cards/chunk";
import type { SavedCards } from "../lib/cards/tab-run";
import { readLocalCardsOf } from "../packages/actioneditor-editor/services/cards-work";
import { LocalCardIndex, type LocalCardIndexDeps, sourceStamp } from "../packages/actioneditor-editor/services/local-card-index";
import { type LocalSourceRecord, localTranscriptWords } from "../packages/actioneditor-editor/services/local-sources";

/** Lines said one after another, as a transcript the tab's transcriber saved. */
function transcriptOf(lines: string[]) {
	const words: Array<{ text: string; start: number; end: number }> = [];
	let at = 1;
	for (const line of lines) {
		for (const w of line.split(/\s+/)) {
			words.push({ text: w, start: at, end: at + 0.35 });
			at += 0.4;
		}
		at += 2.5;
	}
	return { text: lines.join(" "), words };
}

const record = (id: string, name: string, lines: string[] | null): LocalSourceRecord => ({
	id,
	name,
	size: 1000,
	type: "video/webm",
	addedAt: 1,
	transcript: lines ? transcriptOf(lines) : null,
});

const FACTORY = [
	"Welcome to the factory where we build foldable houses.",
	"Marco Bellini started this company to make housing cheaper.",
	"Every foldable house ships flat on a single truck and opens in a day.",
];
const VISIT = [
	"Today I am visiting a startup in Las Vegas.",
	"I met Marco Bellini who runs the factory floor.",
	"Next week we look at electric bikes.",
];

/** The files as a map, with the store's change hook and the tab's "shown again", and a count of what was read. */
function fakeStore(rows: LocalSourceRecord[], cut: "plain" | "cards-work" = "plain") {
	const files = new Map(rows.map((r) => [r.id, r]));
	const listeners = new Set<(ids: readonly string[] | null) => void>();
	const shown = new Set<() => void>();
	const calls = { list: 0, read: [] as string[], cut: [] as string[] };
	const deps: LocalCardIndexDeps = {
		listIds: async () => {
			calls.list += 1;
			return [...files.keys()];
		},
		readRecord: async (id) => {
			calls.read.push(id);
			return files.get(id) ?? null;
		},
		cardsOf: async (row) => {
			calls.cut.push(row.id);
			if (cut === "cards-work") return readLocalCardsOf(row);
			return buildCards({ provider: "Local", fileId: row.id }, localTranscriptWords(row), null);
		},
		subscribe: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		onShown: (listener) => {
			shown.add(listener);
			return () => shown.delete(listener);
		},
	};
	return {
		files,
		calls,
		deps,
		/** A file's record as the store holds it now. */
		row(id: string): LocalSourceRecord {
			const row = files.get(id);
			assert.ok(row, `the store holds ${id}`);
			return row;
		},
		/** What the store does after a write: tell the listeners which file. */
		write(row: LocalSourceRecord) {
			files.set(row.id, row);
			for (const l of listeners) l([row.id]);
		},
		remove(id: string) {
			files.delete(id);
			for (const l of listeners) l([id]);
		},
		changedSomewhere() {
			for (const l of listeners) l(null);
		},
		showTab() {
			for (const l of shown) l();
		},
		listening: () => listeners.size + shown.size,
	};
}

/** Every fetch fails the test: nothing here may ask a server. */
function noServer() {
	const real = globalThis.fetch;
	const asked: string[] = [];
	globalThis.fetch = (async (input: unknown) => {
		asked.push(String(input));
		throw new Error(`no request may leave the tab: ${String(input)}`);
	}) as typeof fetch;
	return {
		asked,
		restore: () => {
			globalThis.fetch = real;
		},
	};
}

/** The stretch of the speech card in the file that says `words`, as the file's cards are cut. */
const span = (store: ReturnType<typeof fakeStore>, fileId: string, words: string) => {
	const row = store.files.get(fileId);
	assert.ok(row, fileId);
	const card = buildCards({ provider: "Local", fileId }, localTranscriptWords(row), null).cards.find((c) => c.kind === "speech" && (c.text ?? "").includes(words));
	assert.ok(card, `a card in ${fileId} says "${words}"`);
	return { provider: "Local", fileId, t0: card.t0, t1: card.t1 };
};

test("the first question builds the index from every file; a card links to a card in another file", async () => {
	const net = noServer();
	try {
		const store = fakeStore([record("a", "factory.webm", FACTORY), record("b", "visit.webm", VISIT), record("c", "untranscribed.webm", null)]);
		const index = new LocalCardIndex(store.deps);
		const note = span(store, "a", "Marco Bellini started");
		const answer = await index.related(note);
		const link = answer.related.find((r) => r.note.fileId === "b");
		assert.ok(link, JSON.stringify(answer.related.map((r) => [r.note.fileId, r.kind, r.why])));
		assert.equal(link.kind, "topic");
		assert.equal(link.why, 'Both are about "Marco Bellini".');
		assert.equal(link.note.fileName, "visit.webm");
		assert.equal(link.sameFile, false);
		assert.deepEqual({ files: answer.files, analysed: answer.analysed, truncated: answer.truncated }, { files: 3, analysed: 2, truncated: false });
		assert.ok(answer.hubs?.some((h) => h.topic === "Marco Bellini" && h.files === 2));
		assert.equal(store.calls.list, 1);
		assert.deepEqual([...store.calls.cut].sort(), ["a", "b", "c"]);
		assert.deepEqual(net.asked, []);
	} finally {
		net.restore();
	}
});

test("questions with no writes in between read nothing again; two at once share one build", async () => {
	const store = fakeStore([record("a", "factory.webm", FACTORY), record("b", "visit.webm", VISIT)]);
	const index = new LocalCardIndex(store.deps);
	await Promise.all([index.hubs(), index.hubs(), index.related({ provider: "Local", fileId: "a", t0: 0, t1: 5 })]);
	assert.equal(store.calls.list, 1);
	assert.equal(store.calls.read.length, 2);
	await index.hubs();
	await index.hubs();
	assert.equal(store.calls.list, 1);
	assert.equal(store.calls.read.length, 2);
	assert.equal(store.calls.cut.length, 2);
});

test("a write re-reads only that file, and cuts it again only when what its cards come from changed", async () => {
	const store = fakeStore([record("a", "factory.webm", FACTORY), record("b", "visit.webm", VISIT)]);
	const index = new LocalCardIndex(store.deps);
	const note = span(store, "a", "Marco Bellini started");
	assert.ok((await index.related(note)).related.some((r) => r.note.fileId === "b"));
	store.calls.read.length = 0;
	store.calls.cut.length = 0;

	// Clip ideas saved on b: read again, same stamp, not cut again.
	store.write({ ...store.row("b"), clipIdeas: [{ title: "an idea" }] });
	await index.hubs();
	assert.deepEqual(store.calls.read, ["b"]);
	assert.deepEqual(store.calls.cut, []);

	// The person edits b's words: the name is gone, and so is the link.
	const edited = transcriptOf(["Today I am visiting a startup in Las Vegas.", "I met the founder who runs the factory floor."]).words;
	store.write({ ...store.row("b"), transcriptEdits: edited });
	const after = await index.related(note);
	assert.deepEqual(store.calls.cut, ["b"]);
	assert.equal(after.related.filter((r) => r.note.fileId === "b" && r.why.includes("Marco Bellini")).length, 0);
	assert.equal(store.calls.list, 1, "a write by id never lists the files again");
});

test("a quiet save of a file's cards (a model's summaries) is taken in", async () => {
	const store = fakeStore([record("a", "factory.webm", FACTORY), record("b", "visit.webm", VISIT)]);
	const index = new LocalCardIndex(store.deps);
	await index.hubs();
	const row = store.row("b");
	const before = sourceStamp(row);
	const speech = buildCards({ provider: "Local", fileId: "b" }, localTranscriptWords(row), null).cards.filter((c) => c.kind === "speech");
	const cards: SavedCards = { stamp: "x", speech: speech.map((c) => ({ ...c, summary: "About the founder", labelled: true })), refined: false, links: [], updatedAt: 42 };
	store.calls.cut.length = 0;
	store.write({ ...row, cards });
	assert.notEqual(sourceStamp(store.row("b")), before);
	await index.hubs();
	assert.deepEqual(store.calls.cut, ["b"]);
});

test("a removed file leaves the index: its links, its hubs and its count", async () => {
	const store = fakeStore([record("a", "factory.webm", FACTORY), record("b", "visit.webm", VISIT)]);
	const index = new LocalCardIndex(store.deps);
	const note = span(store, "a", "Marco Bellini started");
	store.remove("b");
	const answer = await index.related(note);
	assert.ok(answer.related.every((r) => r.note.fileId === "a"));
	assert.deepEqual({ files: answer.files, analysed: answer.analysed }, { files: 1, analysed: 1 });
	assert.equal((await index.hubs()).hubs.find((h) => h.topic === "Marco Bellini"), undefined);
});

test("a change the store cannot name, and the tab shown again, look at every file: new ones in, gone ones out", async () => {
	const store = fakeStore([record("a", "factory.webm", FACTORY)]);
	const index = new LocalCardIndex(store.deps);
	const note = span(store, "a", "Marco Bellini started");
	assert.equal((await index.related(note)).related.filter((r) => r.note.fileId === "b").length, 0);

	// Another tab added b: this tab hears nothing until it is shown again.
	store.files.set("b", record("b", "visit.webm", VISIT));
	assert.equal((await index.related(note)).related.filter((r) => r.note.fileId === "b").length, 0);
	store.showTab();
	assert.ok((await index.related(note)).related.some((r) => r.note.fileId === "b"));
	assert.equal(store.calls.list, 2);

	// Another tab removed b, then the store reopened (it says "something changed").
	store.files.delete("b");
	store.changedSomewhere();
	assert.equal((await index.related(note)).related.filter((r) => r.note.fileId === "b").length, 0);
	assert.equal(store.calls.list, 3);
});

test("a store that cannot be read answers from what is held and looks again next time; a file that fails to cut is retried", async () => {
	const store = fakeStore([record("a", "factory.webm", FACTORY), record("b", "visit.webm", VISIT)]);
	let failB = true;
	const cut = store.deps.cardsOf;
	const deps: LocalCardIndexDeps = {
		...store.deps,
		cardsOf: async (row) => {
			if (row.id === "b" && failB) throw new Error("cannot read b");
			return cut(row);
		},
	};
	const index = new LocalCardIndex(deps);
	const warn = console.warn;
	console.warn = () => {};
	try {
		const note = span(store, "a", "Marco Bellini started");
		assert.equal((await index.related(note)).related.filter((r) => r.note.fileId === "b").length, 0);
		failB = false;
		assert.ok((await index.related(note)).related.some((r) => r.note.fileId === "b"));
	} finally {
		console.warn = warn;
	}

	const offline = fakeStore([record("a", "factory.webm", FACTORY)]);
	let readable = false;
	const offlineIndex = new LocalCardIndex({ ...offline.deps, listIds: async () => (readable ? ["a"] : null) });
	assert.equal((await offlineIndex.hubs()).analysed, 0);
	readable = true;
	assert.equal((await offlineIndex.hubs()).analysed, 1);
});

test("the cards are the Cards view's own (cards-work readLocalCardsOf), and dispose stops listening", async () => {
	const net = noServer();
	try {
		const store = fakeStore([record("a", "factory.webm", FACTORY), record("b", "visit.webm", VISIT)], "cards-work");
		const index = new LocalCardIndex(store.deps);
		const note = span(store, "a", "Marco Bellini started");
		assert.ok((await index.related(note)).related.some((r) => r.note.fileId === "b" && r.why === 'Both are about "Marco Bellini".'));
		assert.equal(store.listening(), 2);
		index.dispose();
		assert.equal(store.listening(), 0);
		assert.deepEqual(net.asked, []);
	} finally {
		net.restore();
	}
});

test("the stamp follows the words as read, the vision rows and the saved cards, not other fields", () => {
	const row = record("a", "factory.webm", FACTORY);
	const stamp = sourceStamp(row);
	assert.equal(sourceStamp({ ...row, clipIdeas: [{}], mediaIds: ["m1"], transcriptPartial: null }), stamp);
	assert.notEqual(sourceStamp({ ...row, name: "renamed.webm" }), stamp);
	assert.notEqual(sourceStamp({ ...row, transcriptEdits: [{ text: "Hello", start: 0, end: 0.5 }] }), stamp);
	const vision = { status: "done" as const, updatedAt: 5, moments: [{ tSec: 1, kind: "scene" as const, caption: "a truck" }] };
	const seen = sourceStamp({ ...row, vision });
	assert.notEqual(seen, stamp);
	assert.notEqual(sourceStamp({ ...row, vision: { ...vision, moments: [{ tSec: 1, kind: "scene" as const, caption: "a house" }] } }), seen, "a caption written in place");
	assert.equal(sourceStamp({ ...row, vision: { ...vision } }), seen);
});
