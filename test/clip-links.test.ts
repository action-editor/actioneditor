import { ns } from "./helpers/store-account";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { addSlotOption, normalizeClipSlots, slotAlternateCount, spansFromSlots, swapClipSlot } from "../lib/bulk-generate/clip-slots";
import { normalizeClipSpans, spansKey } from "../lib/bulk-generate/clip-spans";
import { ideaClipId } from "../lib/bulk-generate/liked-clips";
import { contentWords, cosine, keepTopLinks, linksOf, looseLinks, meanVector, namedSpeaker, topicHubs } from "../lib/clip/links/score";
import {
	acceptTypedLinks,
	dominantVoice,
	filesInScope,
	ideaNotes,
	MAX_SCOPE_FILES,
	mergeRelated,
	pairsToType,
	rebuildFileLinks,
	storedLinksOfFile,
} from "../lib/clip/links/store";
import { typedLinkPrompt, typedLinksFromReply, typePairsWith } from "../lib/clip/links/typed";
import type { LinkNoteInfo, RelatedNote } from "../lib/clip/links/types";
import { noteId, noteKey, noteOverlap } from "../lib/clip/links/types";
import type { ReachableSet, ReachGap } from "../lib/media/search/reachable";
import { type ReachableKey, reachableKeyOf } from "../lib/media/search/types";
import { LOOK_NAMESPACE, putLookWindows } from "../lib/source/store/look";
import { putSpeakers, SPEAKER_NAMESPACE } from "../lib/source/store/people";
import { resetStoreBreaker, STORE_BREAKER_FAILURES, storeBreakerStatus, storeQuery } from "../lib/source/store/turbopuffer";
import { memoryDb, memoryStore, vectorAt, withStore } from "./helpers/look-store";

const note = (fileId: string, t0: number, t1: number, title: string, text: string, more: Partial<LinkNoteInfo> = {}): LinkNoteInfo => ({
	provider: "SharedStorage",
	fileId,
	t0,
	t1,
	title,
	text,
	...more,
});

const PRICING = note("a", 10, 40, "Why pricing pages fail", "most pricing pages hide the price and customers leave before the checkout");
const PRICING_2 = note("b", 100, 130, "Fixing the pricing page", "we put the price at the top of the pricing page and checkout went up");
const HIRING = note("b", 300, 330, "Hiring the first engineer", "the first engineer you hire sets the culture for the whole team");
const GARDEN = note("c", 5, 30, "Tomatoes", "water the tomato plants early before the afternoon heat arrives");

test("content words drop the filler and meet across plural and tense", () => {
	assert.deepEqual(contentWords("The customers were paying for payments"), ["customer", "pay", "payment"]);
	assert.deepEqual(contentWords("you know, like, really"), []);
	assert.ok(contentWords("it cost $40 in 2024").includes("$40"));
});

test("a topic link joins notes that share rare words, across files, and says which", () => {
	const links = looseLinks([PRICING], [PRICING_2, HIRING, GARDEN]);
	const topic = links.filter((l) => l.kind === "topic" || l.kind === "same_point");
	assert.equal(topic.length, 1);
	const other = linksOf(PRICING, topic)[0].other;
	assert.equal(other.fileId, "b");
	assert.equal(other.t0, 100);
	assert.match(topic[0].why, /pric|checkout/);
	assert.ok(topic[0].strength > 0 && topic[0].strength <= 1);
});

test("two stretches saying much the same thing are one point, not two topics", () => {
	const again = note("d", 50, 80, "Why pricing pages fail", "most pricing pages hide the price and customers leave before the checkout page");
	const links = looseLinks([PRICING], [again, GARDEN]);
	assert.deepEqual(links.map((l) => l.kind), ["same_point"]);
});

test("overlapping stretches of one file are the same moment and are not linked", () => {
	const inside = note("a", 15, 38, "Pricing pages", "pricing pages hide the price and customers leave the checkout");
	assert.ok(noteOverlap(PRICING, inside) > 0.9);
	assert.equal(looseLinks([PRICING], [inside]).length, 0);
});

test("people and products seen in both make an entity link; a named speaker links across files only", () => {
	const a = note("a", 0, 20, "", "", { entities: ["Acme", "Dana Lee"], speaker: "Dana Lee" });
	const b = note("b", 0, 20, "", "", { entities: ["acme"], speaker: "Dana Lee" });
	const sameFile = note("a", 100, 120, "", "", { speaker: "Dana Lee" });
	const kinds = looseLinks([a], [b, sameFile]).map((l) => `${l.kind}:${l.b.fileId}:${l.a.t0}-${l.b.t0}`);
	assert.deepEqual(kinds.sort(), ["entity:b:0-0", "speaker:b:0-0"]);
	assert.equal(namedSpeaker("Speaker 2"), null);
	assert.equal(namedSpeaker("host"), null);
	assert.equal(namedSpeaker("Dana Lee"), "Dana Lee");
});

test("a look link needs stretch vectors that are close", () => {
	const a = note("a", 0, 10, "", "", { embedding: [1, 0, 0] });
	const near = note("b", 0, 10, "", "", { embedding: [0.98, 0.1, 0] });
	const far = note("c", 0, 10, "", "", { embedding: [0, 1, 0] });
	assert.deepEqual(looseLinks([a], [near, far]).map((l) => `${l.kind}:${l.b.fileId}`), ["look:b"]);
	// Two different shots of one video sit near 0.85 with CLIP: not a look link.
	const otherShot = note("d", 0, 10, "", "", { embedding: [0.85, Math.sqrt(1 - 0.85 * 0.85), 0] });
	assert.deepEqual(looseLinks([a], [otherShot]), []);
	assert.equal(cosine([1, 0], [1, 0]), 1);
	assert.deepEqual(meanVector([[1, 3], [3, 5]]), [2, 4]);
	assert.equal(meanVector([]), null);
});

test("the strongest links are kept per note, counted apart for its own file and for others", () => {
	const base = note("a", 0, 30, "Pricing", "pricing page checkout price customers");
	const same = [1, 2, 3].map((i) => note("a", i * 100, i * 100 + 30, "Pricing", `pricing page checkout price customers part${i}`));
	const across = [1, 2, 3].map((i) => note(`x${i}`, 0, 30, "Pricing", `pricing page checkout price customers other${i}`));
	const kept = keepTopLinks(looseLinks([base], [...same, ...across]), { sameFile: 1, acrossFiles: 2, of: [base] });
	const fromBase = linksOf(base, kept);
	assert.equal(fromBase.filter((l) => l.other.fileId === "a").length, 1);
	assert.equal(fromBase.filter((l) => l.other.fileId !== "a").length, 2);
});

test("scopes: every reachable file, a pipeline is what it was given", () => {
	const keys: ReachableKey[] = [
		{ provider: "SharedStorage", fileId: "own1", sourceId: "box", via: "myfiles" },
		{ provider: "HighLevel", fileId: "own2", sourceId: "loc", via: "pipeline" },
	] as ReachableKey[];
	assert.deepEqual(filesInScope(keys, { kind: "account" }).map((f) => f.fileId), ["own1", "own2"]);
	assert.equal(filesInScope(keys, { kind: "pipeline", pipelineId: "p" }).length, 2);
});

test("a file's ideas become notes; joined ideas and the whole-file idea are not moments", () => {
	const notes = ideaNotes({ provider: "SharedStorage", fileId: "a", name: "talk.mp4" }, [
		{ start_sec: 10, end_sec: 40, title: "One", text: "words", score: 0.8 },
		{ start_sec: 50, end_sec: 90, title: "Joined", text: "x", spans: [{ startSec: 1, endSec: 3 }, { startSec: 50, endSec: 90 }] },
		{ start_sec: 0, end_sec: 600, title: "Full", isFullVideo: true },
		{ start_sec: 5, end_sec: 5.2, title: "Too short" },
		null,
	]);
	assert.equal(notes.length, 1);
	assert.deepEqual([notes[0].t0, notes[0].t1, notes[0].title, notes[0].fileName, notes[0].score], [10, 40, "One", "talk.mp4", 0.8]);
	assert.deepEqual(ideaNotes({ provider: "SharedStorage", fileId: "a" }, null), []);
});

test("related: one entry per other note and kind, typed links ahead of a similar topic", () => {
	const item = (fileId: string, kind: RelatedNote["kind"], strength: number): RelatedNote => ({
		note: { provider: "SharedStorage", fileId, t0: 0, t1: 10 },
		kind,
		strength,
		why: "",
		outgoing: true,
		sameFile: false,
	});
	const merged = mergeRelated([[item("b", "topic", 0.5), item("c", "claim_proof", 0.8)], [item("b", "topic", 0.7), item("d", "topic", 0.82)]], 10);
	assert.deepEqual(merged.map((m) => `${m.note.fileId}:${m.kind}:${m.strength}`), ["c:claim_proof:0.8", "d:topic:0.82", "b:topic:0.7"]);
	assert.equal(mergeRelated([[item("b", "topic", 0.5), item("c", "topic", 0.4)]], 1).length, 1);
});

test("pairs sent for typing: the strongest word links, then neighbours in the file", () => {
	const first = note("a", 0, 30, "Question", "how much does the pricing page matter for checkout");
	const second = note("a", 40, 70, "Answer", "the pricing page decides whether customers reach checkout");
	const third = note("a", 80, 110, "Other", "tomato plants need water");
	const loose = looseLinks([first, second, third], [PRICING_2]);
	const pairs = pairsToType([first, second, third], [PRICING_2], loose, 4);
	assert.ok(pairs.length >= 2 && pairs.length <= 4);
	const keys = pairs.map((p) => [noteKey(p.a), noteKey(p.b)].sort().join("|"));
	assert.equal(new Set(keys).size, keys.length, "no pair twice");
	assert.ok(keys.includes([noteKey(second), noteKey(third)].sort().join("|")), "neighbours are asked about");
});

test("typed links: a leads to b, 'none' and unknown pairs are dropped, an answer never precedes its question in a file", async () => {
	const q = note("a", 0, 10, "Q", "how long does setup take");
	const ans = note("a", 20, 50, "A", "setup takes about ten minutes");
	const proof = note("b", 0, 30, "Proof", "we set it up in nine minutes on the call");
	const pairs = [{ a: q, b: ans }, { a: proof, b: ans }, { a: ans, b: q }];
	assert.match(typedLinkPrompt(pairs), /PAIR 1[\s\S]*PAIR 3[\s\S]*question_answer/);
	const links = typedLinksFromReply(
		{
			links: [
				{ pair: 1, kind: "question_answer", first: "A" },
				{ pair: 2, kind: "claim_proof", first: "B" },
				{ pair: 3, kind: "question_answer", first: "A" },
				{ pair: 9, kind: "same_point", first: "A" },
				{ pair: 2, kind: "same_point", first: "A" },
			],
		},
		pairs,
	);
	assert.deepEqual(links.map((l) => `${l.kind}:${l.a.fileId}@${l.a.t0}>${l.b.fileId}@${l.b.t0}`), ["question_answer:a@0>a@20", "claim_proof:a@20>b@0"]);
	assert.throws(() => typedLinksFromReply({}, pairs), /links must be a list/);

	let calls = 0;
	const got = await typePairsWith(async () => {
		calls++;
		return JSON.stringify({ links: [{ pair: 1, kind: "none", first: "A" }] });
	}, pairs);
	assert.deepEqual(got, []);
	assert.equal(calls, 1);
	assert.deepEqual(await typePairsWith(async () => "not json", pairs), [], "an unreadable reply is no typed links");
	assert.deepEqual(await typePairsWith(async () => "{}", []), []);
});

const SLOTTED = {
	title: "Joined",
	start_sec: 100,
	end_sec: 130,
	text: "old",
	editedWords: [{ text: "old", start: 100, end: 101 }],
	spans: [{ startSec: 10, endSec: 14 }, { startSec: 100, endSec: 130 }, { startSec: 140, endSec: 145 }],
	slots: [
		{ role: "hook", chosen: 0, options: [{ startSec: 10, endSec: 14, text: "first hook" }, { startSec: 60, endSec: 64, text: "second hook" }, { startSec: 110, endSec: 113, text: "inside the body" }] },
		{ role: "body", chosen: 0, options: [{ startSec: 100, endSec: 130, text: "the body" }] },
		{ role: "payoff", chosen: 0, options: [{ startSec: 140, endSec: 145, text: "the payoff" }, { startSec: 150, endSec: 156, text: "another payoff" }] },
	],
};

test("slots: swapping an alternate in rewrites the spans, keeps the body's range and drops word edits", () => {
	const slots = normalizeClipSlots(SLOTTED.slots);
	assert.ok(slots);
	assert.equal(slotAlternateCount(slots), 3);
	assert.deepEqual(spansFromSlots(slots), SLOTTED.spans);

	const swap = swapClipSlot(SLOTTED, "hook", 1);
	assert.equal(swap.error, undefined);
	const idea = swap.idea as typeof SLOTTED;
	assert.deepEqual(idea.spans[0], { startSec: 60, endSec: 64 });
	assert.deepEqual([idea.start_sec, idea.end_sec], [100, 130]);
	assert.equal(idea.text, "second hook … the body … the payoff");
	assert.equal("editedWords" in idea, false);
	assert.equal(idea.slots[0].chosen, 1);
	// Swapping back restores the original stretches.
	assert.deepEqual((swapClipSlot(idea, 0, 0).idea as typeof SLOTTED).spans, SLOTTED.spans);
});

test("slots: a swap onto a moment another slot is playing, or to an option that is not there, is refused", () => {
	assert.match(swapClipSlot(SLOTTED, "hook", 2).error ?? "", /overlaps the body/);
	assert.match(swapClipSlot(SLOTTED, "hook", 7).error ?? "", /options 0–2/);
	assert.match(swapClipSlot(SLOTTED, "intro", 0).error ?? "", /Slots: hook, body, payoff/);
	assert.match(swapClipSlot({ title: "plain" }, "hook", 0).error ?? "", /no slots/);
	assert.equal(normalizeClipSlots([{ role: "hook", options: [{ startSec: 1, endSec: 3 }] }]), undefined, "one slot is not a joined clip");
});

// ─── Hubs, pins, the tab's typed links, voices, and moments from other files ─

test("topics are the words notes gather around, the ones that span files first", () => {
	const hubs = topicHubs([PRICING, PRICING_2, HIRING, GARDEN]);
	assert.ok(hubs.length > 0);
	assert.equal(hubs[0].files, 2, "a topic two files share leads");
	assert.ok(["pricing", "price", "page", "checkout"].includes(hubs[0].topic), hubs[0].topic);
	assert.deepEqual(new Set(hubs[0].notes.map((n) => n.fileId)), new Set(["a", "b"]));
	assert.ok(!hubs.some((h) => h.notes.some((n) => n.fileId === "c")), "a note alone on its subject is not a topic");
});

test("a note's id is the id its liked clip has, and a pinned link outranks a built one in a related list", () => {
	assert.equal(noteId(PRICING), "SharedStorage:a:10000-40000");
	assert.equal(ideaClipId("SharedStorage", "a", { start_sec: 10, end_sec: 40 }), noteId(PRICING));
	const built: RelatedNote = { note: PRICING_2, kind: "claim_proof", strength: 0.9, why: "x", outgoing: true, sameFile: false };
	const pinned: RelatedNote = { note: HIRING, kind: "topic", strength: 0.3, why: "Pinned.", outgoing: true, sameFile: false, pinned: true };
	assert.equal(mergeRelated([[built], [pinned]], 5)[0].pinned, true);
});

test("typed links from a tab are kept only for pairs the build proposed", () => {
	const pairs = [{ a: PRICING, b: PRICING_2 }];
	const end = (n: LinkNoteInfo) => ({ provider: n.provider, fileId: n.fileId, t0: n.t0, t1: n.t1 });
	const kept = acceptTypedLinks(pairs, [
		{ a: end(PRICING_2), b: end(PRICING), kind: "claim_proof", why: "  the second proves\n the first ", strength: 4 },
		{ a: end(PRICING), b: end(HIRING), kind: "question_answer", why: "not proposed" },
		{ a: end(PRICING), b: end(PRICING_2), kind: "topic", why: "loose kinds are not typed" },
		{ a: { provider: "SharedStorage" }, b: end(PRICING_2), kind: "same_point" },
	]);
	assert.equal(kept.length, 1);
	assert.equal(kept[0].kind, "claim_proof");
	assert.equal(noteKey(kept[0].a), noteKey(PRICING_2), "the direction the model gave is kept");
	assert.equal(kept[0].strength, 1);
	assert.equal(kept[0].why, "the second proves the first");
	assert.deepEqual(acceptTypedLinks(pairs, "nope"), []);
});

test("the voice of a stretch is the one that talks for most of it", () => {
	const turns = [
		{ voice: 0, start: 0, end: 12 },
		{ voice: 1, start: 12, end: 14 },
		{ voice: 0, start: 14, end: 30 },
	];
	assert.equal(dominantVoice(turns, 5, 20), 0);
	assert.equal(dominantVoice(turns, 12, 14), 1);
	assert.equal(dominantVoice(turns, 40, 50), null);
});

test("a related moment becomes the hook or the payoff; one from another file keeps its file through spans and ids", () => {
	const plain: Record<string, unknown> = { start_sec: 20, end_sec: 50, text: "the body of the idea", title: "T" };
	const hooked = addSlotOption(plain, "hook", { startSec: 100, endSec: 105, text: "why does this matter" });
	assert.equal(hooked.error, undefined);
	const slots = normalizeClipSlots(hooked.idea.slots);
	assert.deepEqual(slots?.map((s) => s.role), ["hook", "body"]);
	assert.equal(hooked.idea.start_sec, 20, "the body still names the idea");

	const other = { startSec: 7, endSec: 12, text: "and that is the result", provider: "SharedStorage", fileId: "other", sourceUrl: "https://x/o.mp4", fileName: "Other.mp4" };
	const joined = addSlotOption(hooked.idea, "payoff", other);
	assert.equal(joined.error, undefined);
	const spans = normalizeClipSpans(joined.idea.spans);
	assert.equal(spans?.length, 3);
	assert.equal(spans?.[2].providerFileId, "other");
	assert.equal(spans?.[2].sourceUrl, "https://x/o.mp4");
	assert.equal(spans?.[0].providerFileId, undefined);
	assert.match(spansKey(spans ?? []), /@SharedStorage\.other$/);
	assert.notEqual(ideaClipId("SharedStorage", "a", joined.idea), ideaClipId("SharedStorage", "a", hooked.idea), "the swapped clip is a new liked clip");

	// The same seconds in another file do not clash with the body; the body itself stays in this file.
	const sameSeconds = addSlotOption(plain, "hook", { startSec: 25, endSec: 30, provider: "SharedStorage", fileId: "other" });
	assert.equal(sameSeconds.error, undefined);
	assert.match(addSlotOption(plain, "hook", { startSec: 25, endSec: 30 }).error ?? "", /overlaps/);
	assert.match(addSlotOption(plain, "body", other).error ?? "", /body stays/);

	// A slot that is full makes room, and the moment added is the one in play.
	let full: Record<string, unknown> = hooked.idea;
	for (let i = 0; i < 7; i++) full = addSlotOption(full, "hook", { startSec: 200 + i * 10, endSec: 204 + i * 10, text: `h${i}` }).idea;
	const hook = normalizeClipSlots(full.slots)?.find((s) => s.role === "hook");
	assert.equal(hook?.options.length, 6);
	assert.equal(hook?.options[hook.chosen].startSec, 260);
});

// ─── A rebuild while the source store does not answer ────────────────────────
//
// Look and speaker links are worked out from the source store. A rebuild the
// store does not answer leaves the file's saved links of that kind as they
// were, instead of removing them all and writing none back. The breaker is
// module state: every test that makes the store fail closes it again.

type Row = Record<string, unknown>;
const H = "HighLevel";
const FILE_A = { provider: H, fileId: "a" };
const unit512 = (i: number) => Array.from({ length: 512 }, (_, k) => (k === i ? 1 : 0));
const IDEAS_A = [
	{ start_sec: 0, end_sec: 10, title: "Why pricing pages fail", text: "most pricing pages hide the price and customers leave before the checkout", score: 0.8 },
	{ start_sec: 20, end_sec: 30, title: "Hiring the first engineer", text: "the first engineer you hire sets the culture for the whole team", score: 0.7 },
];
const IDEAS_B = [
	{ start_sec: 0, end_sec: 10, title: "Fixing the pricing page", text: "we put the price at the top of the pricing page and checkout went up", score: 0.9 },
	{ start_sec: 40, end_sec: 50, title: "Tomatoes", text: "water the tomato plants early before the afternoon heat arrives", score: 0.5 },
];
/** The table's unique key: a pair, its kind and its owner. */
const PAIR_COLUMNS = ["a_provider", "a_file_id", "a_t0_ms", "a_t1_ms", "b_provider", "b_file_id", "b_t0_ms", "b_t1_ms", "kind", "owner_id"];

/** A link as the table holds it; ends are [file, t0, t1]. */
const linkRow = (kind: string, a: [string, number, number], b: [string, number, number], more: Row = {}): Row => ({
	a_provider: H,
	a_file_id: a[0],
	a_t0_ms: a[1] * 1000,
	a_t1_ms: a[2] * 1000,
	b_provider: H,
	b_file_id: b[0],
	b_t0_ms: b[1] * 1000,
	b_t1_ms: b[2] * 1000,
	kind,
	strength: 0.7,
	why: "an earlier build",
	origin: "auto",
	owner_id: "",
	basis: "idea",
	...more,
});

/** Database calls a scene answers with an error: reads of one table, the links table's writes. Changed while a test runs. */
interface Refuse {
	read?: string;
	upsert?: boolean;
	delete?: boolean;
}

type Answer = { data: unknown; error: { message: string } | null };

/** The files the building user can reach, as the reach set lists them. Changed while a test runs. */
interface SceneReach {
	files?: string[];
	truncated?: boolean;
	gaps?: ReachGap[];
}

/**
 * File a's two ideas beside file b's, with the links an earlier build saved
 * for file a (all to file c, which nothing links to now), a pinned link and
 * one of file b's own. In the store: a's hiring stretch looks like b's
 * tomato stretch, and a's one voice has the face of b's. `tags` are file a's
 * entity tags, `rpc` answers the tag search (nothing found by default).
 * `reach` lists files b and c, whole, unless it says otherwise; `ideas` are
 * more files' saved ideas and `turns` replace the voices' turns; `capped`
 * answers every read with 1,000 rows at most, as PostgREST does.
 */
async function linkScene(
	o: { tags?: Row[]; rpc?: () => Promise<Answer>; refuse?: Refuse; reach?: SceneReach; ideas?: Row[]; turns?: Row[]; capped?: boolean } = {},
) {
	const store = memoryStore();
	const opts = { env: { TURBOPUFFER_API_KEY: "k" }, fetch: store.fetch };
	await putLookWindows(H, "a", [0, 5, 20, 25].map((t0) => ({ t0, t1: t0 + 5, embedding: unit512(t0 < 20 ? 1 : 7) })), opts);
	await putLookWindows(H, "b", [{ t0: 0, t1: 5, embedding: unit512(2) }, { t0: 40, t1: 45, embedding: unit512(7) }], opts);
	await putSpeakers(FILE_A, [{ voice: 0, embedding: unit512(0) }], { ...opts, model: "m" });
	await putSpeakers({ provider: H, fileId: "b" }, [{ voice: 0, embedding: vectorAt(unit512(0), 0.9, 3) }], { ...opts, model: "m" });
	const db = memoryDb({
		clip_links: [
			linkRow("topic", ["a", 0, 10], ["c", 100, 110]),
			linkRow("entity", ["a", 20, 30], ["c", 40, 50]),
			linkRow("look", ["a", 0, 10], ["c", 0, 10]),
			linkRow("speaker", ["a", 20, 30], ["c", 5, 15]),
			linkRow("claim_proof", ["a", 0, 10], ["a", 20, 30]),
			linkRow("look", ["a", 0, 10], ["c", 50, 60], { origin: "manual", owner_id: "u" }),
			linkRow("look", ["b", 0, 10], ["c", 0, 10]),
		].map((row, i) => ({ id: `old-${i}`, ...row })),
		external_media_transcripts: [
			{ provider: H, provider_file_id: "b", filename: "b.mp4", clip_analysis_status: "done", clip_analysis_json: IDEAS_B },
			...(o.ideas ?? []),
		],
		source_entity_tags: o.tags ?? [],
		source_vision_index: ["a", "b"].map((id) => ({ provider: H, provider_file_id: id, speakers_status: "done", speakers_store_at: "2026-11-16T00:00:00Z" })),
		source_speaker_turns: o.turns ?? [
			{ provider: H, provider_file_id: "a", voice: 0, start_sec: 0, end_sec: 30 },
			{ provider: H, provider_file_id: "b", voice: 0, start_sec: 0, end_sec: 50 },
		],
	});
	const refused: Answer = { data: null, error: { message: "canceling statement due to statement timeout" } };
	const answer = (a: Answer) => (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(a).then(ok, bad);
	let made = 0;
	const from = (table: string) => {
		const builder = (db.client as { from: (t: string) => Row }).from(table);
		if (o.capped) {
			const then = builder.then as (ok: (res: Answer) => unknown) => Promise<unknown>;
			// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable.
			builder.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
				then((res) => (Array.isArray(res.data) && res.data.length > 1000 ? { ...res, data: res.data.slice(0, 1000) } : res)).then(ok, bad);
		}
		if (o.refuse?.read === table) {
			// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable.
			builder.then = answer(refused);
			builder.maybeSingle = async () => refused;
		}
		// The links table is written with an upsert: a pair already there is
		// updated where it is (keeping its id), or skipped with ignoreDuplicates.
		builder.upsert = async (rows: Row[], u: { ignoreDuplicates?: boolean } = {}) => {
			if (o.refuse?.upsert) return refused;
			for (const row of rows) {
				const at = db.tables[table].find((r) => PAIR_COLUMNS.every((k) => r[k] === row[k]));
				if (!at) db.tables[table].push({ id: `new-${++made}`, ...row });
				else if (!u.ignoreDuplicates) Object.assign(at, row);
			}
			return { data: null, error: null };
		};
		const remove = builder.delete as () => Row;
		builder.delete = () => {
			const query = remove();
			// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable.
			if (o.refuse?.delete) query.then = answer(refused);
			return query;
		};
		return builder;
	};
	const client = { from, rpc: o.rpc ?? (async () => ({ data: [], error: null })) } as unknown as SupabaseClient;
	const reach = async () =>
		({
			keys: new Map((o.reach?.files ?? ["b", "c"]).map((fileId) => [reachableKeyOf(H, fileId), { provider: H, fileId, sourceId: "loc", via: "pipeline" }])),
			providers: [],
			fileIds: [],
			truncated: o.reach?.truncated ?? false,
			names: new Map(),
			...(o.reach?.gaps ? { gaps: o.reach.gaps } : {}),
		}) as unknown as ReachableSet;
	const build = (fetch: (url: string, init: RequestInit) => Promise<Response>, opts: Parameters<typeof rebuildFileLinks>[3] = {}) =>
		withStore(fetch, () => rebuildFileLinks(client, "u", FILE_A, { ideas: IDEAS_A, ...opts }, { listReachableKeys: reach }));
	/** File a's built links, as "kind a-end b-end". */
	const builtOfA = () =>
		db.tables.clip_links
			.filter((r) => r.origin === "auto" && (r.a_file_id === "a" || r.b_file_id === "a"))
			.map((r) => `${r.kind} ${r.a_file_id}@${Number(r.a_t0_ms) / 1000} ${r.b_file_id}@${Number(r.b_t0_ms) / 1000}`)
			.sort();
	/** The pinned link and file b's own are never a build of file a's to change. */
	const untouched = () => db.tables.clip_links.filter((r) => r.origin === "manual" || r.a_file_id === "b").length;
	return { store, db, client, build, builtOfA, untouched };
}

/** File a's links as the scene saved them, before any build. */
const EARLIER = ["claim_proof a@0 a@20", "entity a@20 c@40", "look a@0 c@0", "speaker a@20 c@5", "topic a@0 c@100"];

/** The store, with the requests `fails` picks answered by `how` instead. */
function failing(
	fetch: (url: string, init: RequestInit) => Promise<Response>,
	fails: (namespace: string, body: string) => boolean,
	how: "503" | "timeout",
) {
	let failed = 0;
	const wrapped = async (url: string, init: RequestInit) => {
		// Every request names the account's own namespace (helpers/store-account.ts); `fails` is asked by the name the code gave.
		const sent = /\/v2\/namespaces\/([^/?]+)/.exec(url)?.[1] ?? "";
		const namespace = sent.replace(/^a[0-9a-f]{24}-/, "");
		assert.equal(sent, ns(namespace), "a request to a shared namespace");
		if (!fails(namespace, String(init.body ?? ""))) return fetch(url, init);
		failed += 1;
		if (how === "timeout") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
		return new Response("unavailable", { status: 503 });
	};
	return { fetch: wrapped, failed: () => failed };
}

/** What a rebuild that every pass answered leaves for file a. */
const REBUILT = ["look a@20 b@40", "speaker a@0 b@0", "speaker a@0 b@40", "speaker a@20 b@0", "speaker a@20 b@40", "topic a@0 b@0"];

test("a rebuild the store answers replaces the file's look, speaker and topic links, and keeps the typed ones without a model", async () => {
	resetStoreBreaker();
	const scene = await linkScene();
	const out = await scene.build(scene.store.fetch);
	assert.deepEqual(out, { notes: 2, candidates: 2, links: 6, typed: 0 });
	assert.deepEqual(scene.builtOfA(), ["claim_proof a@0 a@20", ...REBUILT].sort(), "every link to file c is gone; the typed one took a model and stays");
	assert.equal(scene.untouched(), 2);

	// A model that types the pairs replaces the typed links too; one that fails leaves them.
	const failed = await scene.build(scene.store.fetch, {
		typePairs: async () => {
			throw new Error("the model is not reachable");
		},
	});
	assert.deepEqual(failed.unchanged, ["typed"]);
	assert.deepEqual(scene.builtOfA(), ["claim_proof a@0 a@20", ...REBUILT].sort());
	const typed = await scene.build(scene.store.fetch, { typePairs: async () => [] });
	assert.equal(typed.unchanged, undefined);
	assert.deepEqual(scene.builtOfA(), REBUILT);

	// A file with no ideas left has no built links at all.
	assert.deepEqual(await scene.build(scene.store.fetch, { ideas: [] }), { notes: 0, candidates: 0, links: 0, typed: 0 });
	assert.deepEqual(scene.builtOfA(), []);
	assert.equal(scene.untouched(), 2);
	assert.equal(storeBreakerStatus().state, "closed");
});

test("the store not answering for look links (vectors not read, or a search timed out) keeps the file's look links and replaces the rest", async () => {
	resetStoreBreaker();
	try {
		// The window vectors are refused: no note has a vector, and no search is sent.
		const refused = await linkScene();
		const down = failing(refused.store.fetch, (namespace) => namespace === LOOK_NAMESPACE, "503");
		const out = await refused.build(down.fetch);
		assert.deepEqual(out.unchanged, ["look"]);
		assert.equal(down.failed(), 1);
		assert.deepEqual(
			refused.builtOfA(),
			["claim_proof a@0 a@20", "look a@0 c@0", "speaker a@0 b@0", "speaker a@0 b@40", "speaker a@20 b@0", "speaker a@20 b@40", "topic a@0 b@0"],
			"the earlier look link stays and no new one is written; topic and speaker links are worked out again",
		);
		assert.equal(refused.untouched(), 2);

		// The vectors are read, then the first look-alike search times out: the pass stops there.
		resetStoreBreaker();
		const slow = await linkScene();
		const late = failing(slow.store.fetch, (namespace, body) => namespace === LOOK_NAMESPACE && body.includes('"ANN"'), "timeout");
		assert.deepEqual((await slow.build(late.fetch)).unchanged, ["look"]);
		assert.equal(late.failed(), 1, "no second search after the first one failed");
		assert.deepEqual(slow.builtOfA(), refused.builtOfA());
	} finally {
		resetStoreBreaker();
	}
});

test("the store not answering for voices keeps the file's speaker links and replaces the rest", async () => {
	resetStoreBreaker();
	try {
		const scene = await linkScene();
		const down = failing(scene.store.fetch, (namespace) => namespace === SPEAKER_NAMESPACE, "503");
		const out = await scene.build(down.fetch);
		assert.deepEqual(out.unchanged, ["speaker"]);
		assert.ok(down.failed() >= 1);
		assert.deepEqual(scene.builtOfA(), ["claim_proof a@0 a@20", "look a@20 b@40", "speaker a@20 c@5", "topic a@0 b@0"]);
		assert.equal(scene.untouched(), 2);
	} finally {
		resetStoreBreaker();
	}
});

test("with the breaker holding every read, a rebuild sends nothing to the store and keeps both look and speaker links", async () => {
	resetStoreBreaker();
	try {
		const scene = await linkScene();
		const refuse = async () => new Response("unavailable", { status: 503 });
		for (let i = 0; i < STORE_BREAKER_FAILURES; i++) {
			await assert.rejects(storeQuery("ns", [{ rank_by: ["id", "asc"], limit: 1 }], { env: { TURBOPUFFER_API_KEY: "k" }, fetch: refuse }));
		}
		assert.equal(storeBreakerStatus().state, "open");
		const sent = scene.store.requests.length;
		const out = await scene.build(scene.store.fetch);
		assert.equal(scene.store.requests.length, sent, "every read failed at once");
		assert.deepEqual(out.unchanged, ["look", "speaker"]);
		assert.deepEqual(scene.builtOfA(), ["claim_proof a@0 a@20", "look a@0 c@0", "speaker a@20 c@5", "topic a@0 b@0"], "only the topic link, which needs no store, is replaced");
		assert.equal(scene.untouched(), 2);
	} finally {
		resetStoreBreaker();
	}
});

// ─── A rebuild while the database does not answer ────────────────────────────

/** Every pass of a build without a model, as `unchanged` names them. */
const EVERY_PASS = ["topic", "entity", "look", "speaker"];

test("entity links stay as they were when the file's tags or the tag search are not read, and are replaced when both answer", async () => {
	resetStoreBreaker();
	const tags = [{ provider: H, provider_file_id: "a", t_sec: 25, label: "Acme" }];
	const found = async () => ({ data: [{ provider: H, file_id: "b", t_sec: 45, label: "Acme" }], error: null });
	const answered = await linkScene({ tags, rpc: found });
	assert.equal((await answered.build(answered.store.fetch)).unchanged, undefined);
	assert.deepEqual(answered.builtOfA(), ["claim_proof a@0 a@20", "entity a@20 b@40", ...REBUILT].sort());

	const noSearch = await linkScene({ tags, rpc: async () => ({ data: null, error: { message: "canceling statement due to statement timeout" } }) });
	assert.deepEqual((await noSearch.build(noSearch.store.fetch)).unchanged, ["entity"]);
	assert.deepEqual(noSearch.builtOfA(), ["claim_proof a@0 a@20", "entity a@20 c@40", ...REBUILT].sort(), "the earlier entity link stays; the rest are replaced");

	const noTags = await linkScene({ tags, rpc: found, refuse: { read: "source_entity_tags" } });
	assert.deepEqual((await noTags.build(noTags.store.fetch)).unchanged, ["entity"]);
	assert.deepEqual(noTags.builtOfA(), noSearch.builtOfA());
	assert.equal(noTags.untouched(), 2);
});

test("speaker links stay as they were when the voices' turns are not read", async () => {
	resetStoreBreaker();
	const scene = await linkScene({ refuse: { read: "source_speaker_turns" } });
	assert.deepEqual((await scene.build(scene.store.fetch)).unchanged, ["speaker"]);
	assert.deepEqual(scene.builtOfA(), ["claim_proof a@0 a@20", "look a@20 b@40", "speaker a@20 c@5", "topic a@0 b@0"], "a turn read that failed is not nobody talking");
});

test("a build that cannot read the file's ideas, or all of the other files' ideas, changes nothing and names every pass", async () => {
	resetStoreBreaker();
	// The file's own ideas, read when the caller passes none: not read is not "no ideas", which removes every link.
	const own = await linkScene({ refuse: { read: "external_media_transcripts" } });
	assert.deepEqual(await own.build(own.store.fetch, { ideas: undefined }), { notes: 0, candidates: 0, links: 0, typed: 0, unchanged: EVERY_PASS });
	assert.deepEqual(own.builtOfA(), EARLIER);
	// The other files' ideas: every pass links to them, and the links to a file left out would go.
	const others = await linkScene({ refuse: { read: "external_media_transcripts" } });
	let typed = 0;
	const out = await others.build(others.store.fetch, {
		typePairs: async () => {
			typed += 1;
			return [];
		},
	});
	assert.deepEqual(out, { notes: 2, candidates: 0, links: 0, typed: 0, unchanged: [...EVERY_PASS, "typed"] });
	assert.equal(typed, 0, "no pairs are typed");
	assert.deepEqual(others.builtOfA(), EARLIER);
	assert.equal(others.untouched(), 2);
});

test("a rebuild writes the new links before it removes the earlier ones: a write that fails leaves every earlier link, a removal that fails leaves both until the next build", async () => {
	resetStoreBreaker();
	const refuse: Refuse = { upsert: true };
	const scene = await linkScene({ refuse });
	assert.deepEqual(await scene.build(scene.store.fetch), { notes: 0, candidates: 0, links: 0, typed: 0, unchanged: EVERY_PASS });
	assert.deepEqual(scene.builtOfA(), EARLIER, "nothing was written, and nothing removed");

	refuse.upsert = false;
	refuse.delete = true;
	assert.deepEqual((await scene.build(scene.store.fetch)).unchanged, EVERY_PASS);
	assert.deepEqual(scene.builtOfA(), [...EARLIER, ...REBUILT].sort(), "the new links stand beside the earlier ones: never fewer than before");
	assert.equal(scene.untouched(), 2);

	// The next build removes the earlier ones, and a pair it saved before is updated where it is.
	refuse.delete = false;
	const written = scene.db.tables.clip_links.filter((r) => String(r.id).startsWith("new-"));
	assert.equal(written.length, REBUILT.length);
	written[0].why = "an older build's words";
	assert.deepEqual(await scene.build(scene.store.fetch), { notes: 2, candidates: 2, links: 6, typed: 0 });
	assert.deepEqual(scene.builtOfA(), ["claim_proof a@0 a@20", ...REBUILT].sort());
	assert.deepEqual(
		scene.db.tables.clip_links.filter((r) => String(r.id).startsWith("new-")).map((r) => r.id),
		written.map((r) => r.id),
		"no pair is written twice",
	);
	assert.notEqual(written[0].why, "an older build's words");
	assert.equal(scene.untouched(), 2);
});

// ─── A rebuild while the list of the user's files is not whole ───────────────
//
// A link is stale only when the build looked at its other end. The reach set
// says which of its sources failed or were cut (reachable.ts `gaps`); a file
// past the build's own limits was not looked at either.

/** File a's earlier links to file c, which these tests leave off the list or uncompared. */
const EARLIER_TO_C = EARLIER.filter((l) => l.includes(" c@"));
const MY_FILES_FAILED: ReachGap = { source: "myfiles", how: "failed", reason: "My Files: a folder could not be listed: GHL files listing failed (429)" };

test("a source of the user's files that failed: the new links are written, no earlier one is removed, and the result says why", async () => {
	resetStoreBreaker();
	const reach: SceneReach = { gaps: [MY_FILES_FAILED] };
	const scene = await linkScene({ reach });
	assert.deepEqual(await scene.build(scene.store.fetch), {
		notes: 2,
		candidates: 2,
		links: 6,
		typed: 0,
		unchanged: EVERY_PASS,
		reachGaps: [MY_FILES_FAILED],
		held: EARLIER_TO_C.length,
	});
	assert.deepEqual(scene.builtOfA(), [...EARLIER, ...REBUILT].sort(), "the links to file c stand beside the new ones");

	// File c off the list as well: still nothing goes while a source has failed.
	reach.files = ["b"];
	assert.equal((await scene.build(scene.store.fetch)).held, EARLIER_TO_C.length);
	assert.deepEqual(scene.builtOfA(), [...EARLIER, ...REBUILT].sort());

	// With a model, the typed link is kept too, and every pass is named.
	const typed = await scene.build(scene.store.fetch, { typePairs: async () => [] });
	assert.deepEqual(typed.unchanged, [...EVERY_PASS, "typed"]);
	assert.equal(typed.held, EARLIER_TO_C.length + 1);
	assert.deepEqual(scene.builtOfA(), [...EARLIER, ...REBUILT].sort());
	assert.equal(scene.untouched(), 2);

	// The list whole again: the next build removes what it did not make again.
	reach.gaps = undefined;
	reach.files = undefined;
	assert.deepEqual(await scene.build(scene.store.fetch), { notes: 2, candidates: 2, links: 6, typed: 0 });
	assert.deepEqual(scene.builtOfA(), ["claim_proof a@0 a@20", ...REBUILT].sort());
});

test("a cut list keeps the links to files left off it and replaces the rest; a whole list removes links to a file it no longer has", async () => {
	resetStoreBreaker();
	const cut: ReachGap = { source: "indexed", how: "cut", reason: "more than 20000 indexed files" };
	const reach: SceneReach = { files: ["b"], truncated: true, gaps: [cut] };
	const scene = await linkScene({ reach });
	assert.deepEqual(await scene.build(scene.store.fetch), {
		notes: 2,
		candidates: 2,
		links: 6,
		typed: 0,
		reachGaps: [cut],
		held: EARLIER_TO_C.length,
	});
	assert.deepEqual(scene.builtOfA(), [...EARLIER, ...REBUILT].sort(), "file c may be in the part left off");

	// A list cut without saying where counts as cut.
	reach.gaps = undefined;
	const bare = await scene.build(scene.store.fetch);
	assert.deepEqual(bare.reachGaps?.map((g) => [g.source, g.how]), [["set", "cut"]]);
	assert.equal(bare.held, EARLIER_TO_C.length);
	assert.equal(bare.unchanged, undefined, "every pass answered and replaced its links to the files it looked at");

	// File c on the cut list: the build looked at it (no ideas, nothing tagged or alike), so its links go.
	reach.files = ["b", "c"];
	assert.equal((await scene.build(scene.store.fetch)).held, undefined);
	assert.deepEqual(scene.builtOfA(), ["claim_proof a@0 a@20", ...REBUILT].sort());

	// A whole list without file c: no longer theirs, so the links to it go.
	const gone = await linkScene({ reach: { files: ["b"] } });
	assert.deepEqual(await gone.build(gone.store.fetch), { notes: 2, candidates: 2, links: 6, typed: 0 });
	assert.deepEqual(gone.builtOfA(), ["claim_proof a@0 a@20", ...REBUILT].sort());
});

test("links to a file past the files a build compares stay, unless this file's note is no longer an idea", async () => {
	resetStoreBreaker();
	// File b and the files after it fill the files compared; file c, with ideas too, comes after them.
	const filler = Array.from({ length: MAX_SCOPE_FILES - 1 }, (_, i) => `f${String(i).padStart(3, "0")}`);
	const ideasOf = (fileId: string, text: string): Row => ({
		provider: H,
		provider_file_id: fileId,
		filename: `${fileId}.mp4`,
		clip_analysis_status: "done",
		clip_analysis_json: [{ start_sec: 0, end_sec: 10, title: text, text }],
	});
	const scene = await linkScene({
		reach: { files: ["b", ...filler, "c"] },
		ideas: [...filler.map((id, i) => ideasOf(id, `quokka${i} zither${i} marimba${i}`)), ideasOf("c", "tomato plants want water")],
	});
	const out = await scene.build(scene.store.fetch);
	assert.equal(out.held, EARLIER_TO_C.length);
	assert.equal(out.reachGaps, undefined, "the list was whole: the build's own limit left c out");
	assert.equal(out.unchanged, undefined);
	assert.deepEqual(scene.builtOfA(), [...EARLIER, ...REBUILT].sort(), "the links to c stay; the rest are made again");

	// File a's first idea is gone: the links at that stretch go, wherever their other end is.
	await scene.build(scene.store.fetch, { ideas: [IDEAS_A[1]] });
	assert.deepEqual(
		scene.builtOfA().filter((l) => l.includes(" c@")),
		["entity a@20 c@40", "speaker a@20 c@5"],
		"the second idea's links to c are still not looked at, and stay",
	);
	assert.equal(scene.untouched(), 2);
});

test("a rebuild reads every tag and turn of a file, past the 1,000 rows one read answers with", async () => {
	resetStoreBreaker();
	const n = (i: number) => String(i).padStart(4, "0");
	// The tag and the turns that matter come after 1,200 others, in insert order and in id order.
	const tags = [
		...Array.from({ length: 1200 }, (_, i) => ({ id: `tag-${n(i)}`, provider: H, provider_file_id: "a", t_sec: 1000 + i, label: "Background" })),
		{ id: "tag-9999", provider: H, provider_file_id: "a", t_sec: 25, label: "Acme" },
	];
	const turns = ["a", "b"].flatMap((fileId) => [
		...Array.from({ length: 1200 }, (_, i) => ({ id: `turn-${fileId}-${n(i)}`, provider: H, provider_file_id: fileId, voice: 1, start_sec: 1000 + i, end_sec: 1000.5 + i })),
		{ id: `turn-${fileId}-9999`, provider: H, provider_file_id: fileId, voice: 0, start_sec: 0, end_sec: fileId === "a" ? 30 : 50 },
	]);
	const found = async () => ({ data: [{ provider: H, file_id: "b", t_sec: 45, label: "Acme" }], error: null });
	const scene = await linkScene({ tags, turns, rpc: found, capped: true });
	assert.deepEqual(await scene.build(scene.store.fetch), { notes: 2, candidates: 2, links: 7, typed: 0 });
	assert.deepEqual(
		scene.builtOfA(),
		["claim_proof a@0 a@20", "entity a@20 b@40", ...REBUILT].sort(),
		"the Acme tag and both files' voices are read though each sits past the first 1,000 rows",
	);
});

test("a file's saved links are read past the 1,000 rows one read answers with, up to 2,000 at each end", async () => {
	const n = (i: number) => String(i).padStart(4, "0");
	const db = memoryDb({
		clip_links: [
			...Array.from({ length: 1500 }, (_, i) => ({ id: `in-${n(i)}`, ...linkRow("topic", [`f${i}`, 0, 10], ["x", 0, 10]) })),
			{ id: "hidden", ...linkRow("topic", ["x", 0, 10], ["g", 0, 10], { origin: "hidden", owner_id: "u", strength: 1 }) },
			{ id: "theirs", ...linkRow("topic", ["x", 0, 10], ["g", 20, 30], { origin: "manual", owner_id: "someone-else", strength: 1 }) },
		],
	});
	const capped = {
		from: (table: string) => {
			const query = (db.client as { from: (t: string) => Row }).from(table);
			const then = query.then as (ok: (res: Answer) => unknown) => Promise<unknown>;
			// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable.
			query.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
				then((res) => (Array.isArray(res.data) && res.data.length > 1000 ? { ...res, data: res.data.slice(0, 1000) } : res)).then(ok, bad);
			return query;
		},
	} as unknown as SupabaseClient;
	const stored = await storedLinksOfFile(capped, "u", { provider: H, fileId: "x" });
	assert.equal(stored.length, 1501, "every link at the b end and the hidden one at the a end; another user's pin is not read");
	assert.ok(stored.some((s) => s.origin === "hidden"));

	// Past 2,000 at one end, the rest are left out.
	db.tables.clip_links.push(...Array.from({ length: 1000 }, (_, i) => ({ id: `more-${n(i)}`, ...linkRow("look", [`h${i}`, 0, 10], ["x", 0, 10]) })));
	assert.equal((await storedLinksOfFile(capped, "u", { provider: H, fileId: "x" })).length, 2001);
});
