/**
 * The stored link model:
 * clip_links has a subject in its unique rule and evidence
 * (supabase/schema.sql), the
 * writers fill both (lib/clip/links/facts.ts, from relate() for the links
 * worked out from words and looks), no link is saved without a sentence,
 * the code writes the table before and after the migration
 * (lib/clip/links/table.ts), and the clip_links tool's op why answers every
 * link between two moments, one per reason (lib/clip/links/why.ts).
 */
import "./helpers/store-account";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { acceptCardLabels } from "../lib/cards/store";
import { addLooseFacts, looseFacts, relatableNote, sequenceFacts, tagFacts, tagSubject, typedFacts } from "../lib/clip/links/facts";
import { keepTopLinks, looseLinks } from "../lib/clip/links/score";
import { acceptTypedLinks, planLinkReplace, rebuildFileLinks, type TypedPair } from "../lib/clip/links/store";
import {
	COLUMNS_RECHECK_MS,
	keyInShape,
	learnLinkTableShape,
	linkTableShape,
	PAIR_KEY,
	resetLinkTableShape,
	rowInShape,
	SUBJECT_KEY,
	upsertLinkRows,
} from "../lib/clip/links/table";
import type { LinkNoteInfo } from "../lib/clip/links/types";
import { noteId } from "../lib/clip/links/types";
import { keptReason, linksBetween, relatableMoment } from "../lib/clip/links/why";
import { LINKS } from "../lib/linking/registry";
import { rarityOf, relate } from "../lib/linking/relate";
import { hasSentence, type LinkReason, linkReasons, NO_SUBJECT, reasonsSentence, signpostSubject, wordsSubject } from "../lib/linking/stored";
import type { ReachableSet } from "../lib/media/search/reachable";
import { reachableKeyOf } from "../lib/media/search/types";
import { clipTools } from "../lib/mcp/tools/clips";
import { memoryDb, memoryStore, withStore } from "./helpers/look-store";
import { schemaColumn, schemaIndex, schemaTableStatements } from "./helpers/schema-sql";

type Row = Record<string, unknown>;
type DbError = { code?: string; message: string };
const H = "HighLevel";

// ─── The table ───────────────────────────────────────────────────────────────

test("clip_links has subject and evidence, and its one unique rule takes the subject", () => {
	assert.equal(schemaColumn("clip_links", "subject"), `"subject" "text" DEFAULT ''::"text" NOT NULL`, "a row without one gets the neutral subject");
	assert.equal(schemaColumn("clip_links", "evidence"), '"evidence" "jsonb"', "evidence may be null");
	const created = /^CREATE UNIQUE INDEX "clip_links_pair_kind_subject_owner_key" ON "public"\."clip_links" USING "btree" \(([^)]+)\);$/.exec(
		schemaIndex("clip_links_pair_kind_subject_owner_key"),
	);
	assert.ok(created, "the unique index");
	assert.equal(created[1].replace(/[\s"]+/g, ""), SUBJECT_KEY, "its columns are the rule the code upserts on");
	// The rule without the subject is gone: the table has this one unique index.
	assert.deepEqual(schemaTableStatements("clip_links").match(/CREATE UNIQUE INDEX "[^"]+"/g), [
		'CREATE UNIQUE INDEX "clip_links_pair_kind_subject_owner_key"',
	]);
});

// ─── The table's shape ───────────────────────────────────────────────────────

const MISSING_COLUMN: DbError = { code: "PGRST204", message: "Could not find the 'evidence' column of 'clip_links' in the schema cache" };
const MISSING_SELECT: DbError = { code: "42703", message: "column clip_links.subject does not exist" };
const NO_RULE: DbError = { code: "42P10", message: "there is no unique or exclusion constraint matching the ON CONFLICT specification" };

test("the table's shape is learned from what it refuses: columns rechecked after five minutes, the subject rule kept", () => {
	resetLinkTableShape();
	const now = 1_000_000;
	assert.deepEqual(linkTableShape(now), { columns: true, key: "pair" }, "until refused, the columns are named and the old rule used");
	assert.deepEqual(learnLinkTableShape(MISSING_COLUMN, { columns: true, key: "pair" }, now), { columns: false, key: "pair" });
	assert.deepEqual(linkTableShape(now + 1), { columns: false, key: "pair" });
	assert.deepEqual(linkTableShape(now + COLUMNS_RECHECK_MS), { columns: true, key: "pair" }, "tried again later");
	assert.deepEqual(learnLinkTableShape(MISSING_SELECT, { columns: true, key: "pair" }, now), { columns: false, key: "pair" });
	// The old rule refused: the migration is in, columns and all.
	assert.deepEqual(learnLinkTableShape(NO_RULE, { columns: false, key: "pair" }, now), { columns: true, key: "subject" });
	assert.deepEqual(linkTableShape(now + 1), { columns: true, key: "subject" });
	assert.deepEqual(learnLinkTableShape(NO_RULE, { columns: true, key: "subject" }, now), { columns: true, key: "pair" });
	assert.equal(learnLinkTableShape({ code: "57014", message: "canceling statement due to statement timeout" }, { columns: true, key: "pair" }, now), null);
	assert.equal(learnLinkTableShape({ code: "42703", message: "column clip_links.basis does not exist" }, { columns: true, key: "pair" }, now), null, "another column is not these");
	assert.equal(learnLinkTableShape(null, { columns: true, key: "pair" }, now), null);
	resetLinkTableShape();

	// With the columns every row of a batch carries both (a row without one would write null into it); without, neither.
	const bare = { kind: "topic", why: "x" };
	assert.deepEqual(rowInShape(bare, { columns: true, key: "pair" }), { kind: "topic", why: "x", subject: NO_SUBJECT, evidence: null });
	assert.deepEqual(rowInShape({ ...bare, subject: "look", evidence: { cosine: 0.95 } }, { columns: true, key: "subject" }), {
		...bare,
		subject: "look",
		evidence: { cosine: 0.95 },
	});
	assert.deepEqual(rowInShape({ ...bare, subject: "look", evidence: { cosine: 0.95 } }, { columns: false, key: "pair" }), bare);
	const one = { a_provider: H, a_file_id: "a", a_t0_ms: 0, a_t1_ms: 1, b_provider: H, b_file_id: "b", b_t0_ms: 0, b_t1_ms: 1, kind: "entity", owner_id: "" };
	assert.equal(keyInShape({ ...one, subject: "logo:acme" }, { key: "pair" }), keyInShape({ ...one, subject: "product:mug" }, { key: "pair" }));
	assert.notEqual(keyInShape({ ...one, subject: "logo:acme" }, { key: "subject" }), keyInShape({ ...one, subject: "product:mug" }, { key: "subject" }));
	assert.equal(keyInShape(one, { key: "subject" }), keyInShape({ ...one, subject: "" }, { key: "subject" }), "a row read without a subject has the neutral one");
});

/**
 * memoryDb with clip_links in one of its shapes: "before" the migration (no
 * subject or evidence, the old rule), "between" (the columns added by hand,
 * the old rule still there) or "after" (both columns, only the new rule).
 */
function shapedDb(shape: "before" | "between" | "after", tables: Record<string, Row[]>) {
	const db = memoryDb(tables);
	const refusals: string[] = [];
	let made = 0;
	const from = (table: string) => {
		const b = (db.client as { from: (t: string) => Row }).from(table);
		if (table !== "clip_links") return b;
		let refusal: DbError | null = null;
		const select = b.select as (c?: string, o?: unknown) => Row;
		const upsert = b.upsert as (rows: Row | Row[], o?: { onConflict?: string; ignoreDuplicates?: boolean }) => Row;
		const then = b.then as (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise<unknown>;
		b.select = (columns?: string, o?: unknown) => {
			if (shape === "before" && columns && /\b(subject|evidence)\b/.test(columns)) refusal = MISSING_SELECT;
			return select(columns, o);
		};
		b.upsert = (rows: Row | Row[], o?: { onConflict?: string; ignoreDuplicates?: boolean }) => {
			const list = Array.isArray(rows) ? rows : [rows];
			const rule = shape === "after" ? SUBJECT_KEY : PAIR_KEY;
			if (shape === "before" && list.some((r) => "subject" in r || "evidence" in r)) refusal = MISSING_COLUMN;
			else if (o?.onConflict !== rule) refusal = NO_RULE;
			// The column defaults, as the table fills them.
			return upsert(shape === "before" ? list : list.map((r) => ({ subject: "", evidence: null, ...r })), o);
		};
		// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable.
		b.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => {
			if (refusal) {
				refusals.push(refusal.code ?? "");
				return Promise.resolve({ data: null, error: refusal }).then(ok, bad);
			}
			return then((res) => {
				// A row added gets its id, as the table gives one.
				for (const row of db.tables.clip_links) if (row.id == null) row.id = `new-${++made}`;
				return ok(res);
			}, bad);
		};
		return b;
	};
	return { db, client: { from, rpc: async () => ({ data: [], error: null }) } as unknown as SupabaseClient, refusals };
}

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

test("upsertLinkRows writes on whichever rule the table has, with or without the columns", async () => {
	const row = { ...linkRow("look", ["a", 0, 10], ["b", 0, 10]), subject: "look", evidence: { cosine: 0.95 } };
	for (const shape of ["before", "between", "after"] as const) {
		resetLinkTableShape();
		const scene = shapedDb(shape, { clip_links: [] });
		assert.deepEqual(await upsertLinkRows(scene.client, [row]), { error: null }, shape);
		const saved = scene.db.tables.clip_links;
		assert.equal(saved.length, 1, shape);
		if (shape === "before") {
			assert.deepEqual(scene.refusals, ["PGRST204"]);
			assert.ok(!("subject" in saved[0]) && !("evidence" in saved[0]), "written without the columns");
			assert.deepEqual(linkTableShape(), { columns: false, key: "pair" });
		} else {
			assert.deepEqual(scene.refusals, shape === "after" ? ["42P10"] : []);
			assert.equal(saved[0].subject, "look");
			assert.deepEqual(saved[0].evidence, { cosine: 0.95 });
			assert.deepEqual(linkTableShape(), { columns: true, key: shape === "after" ? "subject" : "pair" });
		}
		// A second write goes straight to the shape learned.
		assert.deepEqual(await upsertLinkRows(scene.client, [{ ...row, why: "again" }]), { error: null });
		assert.equal(scene.refusals.length, shape === "between" ? 0 : 1, `${shape}: one refusal at most`);
		assert.equal(scene.db.tables.clip_links.length, 1);
		assert.equal(scene.db.tables.clip_links[0].why, "again");
	}
	resetLinkTableShape();
	const timeout = { from: () => ({ upsert: async () => ({ error: { code: "57014", message: "canceling statement due to statement timeout" } }) }) };
	assert.match((await upsertLinkRows(timeout as unknown as SupabaseClient, [row])).error?.message ?? "", /timeout/, "any other error is answered");
	assert.deepEqual(linkTableShape(), { columns: true, key: "pair" }, "and teaches nothing");
	resetLinkTableShape();
});

test("planLinkReplace: under the subject rule a pair and kind made again replaces its rows of another subject", () => {
	const old = (id: string, subject?: string, more: Row = {}) => ({ id, ...linkRow("topic", ["a", 0, 10], ["b", 0, 10]), ...(subject === undefined ? {} : { subject }), ...more });
	const fresh = { ...linkRow("topic", ["a", 0, 10], ["b", 0, 10]), subject: "words:price page checkout" };
	const other = { id: "other", ...linkRow("look", ["a", 0, 10], ["c", 0, 10]), subject: "look" };
	const never = () => false;
	// Before the migration a row has no subject: the pair is the link, updated where it is.
	assert.deepEqual(planLinkReplace([fresh], [old("1"), other], { key: "pair" }, never), { again: [fresh], fresh: [], stale: [], held: 1 });
	// After it, the neutral row the build made again goes even when nothing else may.
	assert.deepEqual(planLinkReplace([fresh], [old("1", ""), other], { key: "subject" }, never), { again: [], fresh: [fresh], stale: ["1"], held: 1 });
	// So does a word link whose words changed; the same subject is updated where it is.
	assert.deepEqual(planLinkReplace([fresh], [old("2", "words:price page trial")], { key: "subject" }, never), { again: [], fresh: [fresh], stale: ["2"], held: 0 });
	assert.deepEqual(planLinkReplace([fresh], [old("3", "words:price page checkout")], { key: "subject" }, never), { again: [fresh], fresh: [], stale: [], held: 0 });
	// mayRemove still decides for a link not made again.
	assert.deepEqual(planLinkReplace([], [other], { key: "subject" }), { again: [], fresh: [], stale: ["other"], held: 0 });
});

// ─── A rebuild before, between and after the migration ───────────────────────

const IDEAS_A = [
	{ start_sec: 0, end_sec: 10, title: "Why pricing pages fail", text: "most pricing pages hide the price and customers leave before the checkout", score: 0.8 },
	{ start_sec: 20, end_sec: 30, title: "Hiring the first engineer", text: "the first engineer you hire sets the culture for the whole team", score: 0.7 },
];
const IDEAS_B = [
	{ start_sec: 0, end_sec: 10, title: "Fixing the pricing page", text: "we put the price at the top of the pricing page and checkout went up", score: 0.9 },
	{ start_sec: 40, end_sec: 50, title: "Tomatoes", text: "water the tomato plants early before the afternoon heat arrives", score: 0.5 },
];

function rebuildScene(shape: "before" | "between" | "after", earlier: Row[] = []) {
	const scene = shapedDb(shape, {
		clip_links: earlier,
		external_media_transcripts: [{ provider: H, provider_file_id: "b", filename: "b.mp4", clip_analysis_status: "done", clip_analysis_json: IDEAS_B }],
		source_entity_tags: [],
	});
	const reach = async () =>
		({
			keys: new Map(["b"].map((fileId) => [reachableKeyOf(H, fileId), { provider: H, fileId, sourceId: "loc", via: "pipeline" }])),
			providers: [],
			fileIds: [],
			truncated: false,
			names: new Map(),
		}) as unknown as ReachableSet;
	const store = memoryStore();
	const build = (opts: Parameters<typeof rebuildFileLinks>[3] = {}) =>
		withStore(store.fetch, () => rebuildFileLinks(scene.client, "u", { provider: H, fileId: "a" }, { ideas: IDEAS_A, ...opts }, { listReachableKeys: reach }));
	const topic = () => scene.db.tables.clip_links.filter((r) => r.kind === "topic" && r.origin === "auto");
	return { ...scene, build, topic };
}

/** The topic link between the two pricing ideas, as the build finds it: looseLinks, then relate() for its facts. */
function expectedTopic() {
	const note = (fileId: string, idea: (typeof IDEAS_A)[number]): LinkNoteInfo => ({
		provider: H,
		fileId,
		t0: idea.start_sec,
		t1: idea.end_sec,
		title: idea.title,
		text: idea.text,
		score: idea.score,
	});
	const notes = IDEAS_A.map((i) => note("a", i));
	const others = IDEAS_B.map((i) => note("b", i));
	const links = looseLinks(notes, others).filter((l) => l.kind === "topic" || l.kind === "same_point");
	assert.equal(links.length, 1);
	const rel = relate(relatableNote(notes[0]), relatableNote(others[0]), { rarity: rarityOf([...notes, ...others].map(relatableNote)) }).find(
		(r) => r.kind === links[0].kind,
	);
	assert.ok(rel, "relate finds the link looseLinks made");
	return { link: links[0], relation: rel };
}

test("a rebuild before the migration writes the links it always did, without the columns", async () => {
	resetLinkTableShape();
	const scene = rebuildScene("before", [{ id: "old-1", ...linkRow("topic", ["a", 0, 10], ["c", 100, 110]) }]);
	const out = await scene.build();
	assert.equal(out.links, 1);
	assert.deepEqual(
		scene.topic().map((r) => `${r.a_file_id}@${Number(r.a_t0_ms) / 1000} ${r.b_file_id}@${Number(r.b_t0_ms) / 1000}`),
		["a@0 b@0"],
		"the link to file c, made no more, is gone",
	);
	const [row] = scene.topic();
	assert.ok(!("subject" in row) && !("evidence" in row));
	assert.equal(row.why, expectedTopic().link.why, "the sentence is looseLinks' own");
	assert.ok(scene.refusals.length >= 1 && scene.refusals.every((c) => c === "42703" || c === "PGRST204"));
	resetLinkTableShape();
});

test("a rebuild after the migration gives each link its subject and evidence from relate(), and replaces the neutral row it stands for", async () => {
	for (const shape of ["between", "after"] as const) {
		resetLinkTableShape();
		// A row of the same pair and kind kept before links had subjects, and one to file c.
		const scene = rebuildScene(shape, [
			{ id: "old-1", ...linkRow("topic", ["a", 0, 10], ["b", 0, 10]), subject: "", evidence: null },
			{ id: "old-2", ...linkRow("topic", ["a", 0, 10], ["c", 100, 110]), subject: "", evidence: null },
		]);
		await scene.build();
		const { link, relation } = expectedTopic();
		const rows = scene.topic();
		assert.equal(rows.length, 1, `${shape}: one topic row, the earlier neutral one replaced or updated`);
		const [row] = rows;
		assert.equal(row.kind, link.kind);
		assert.equal(row.why, link.why, "the sentence and strength are looseLinks' own");
		assert.equal(row.strength, Math.round(link.strength * 1000) / 1000);
		assert.equal(row.subject, relation.subject, "the subject is relate()'s");
		assert.deepEqual(row.evidence, relation.evidence);
		assert.match(String(row.subject), /^words:/);
		assert.deepEqual(linkTableShape(), { columns: true, key: shape === "after" ? "subject" : "pair" });
		// Built again: the same row, nothing refused.
		const refused = scene.refusals.length;
		await scene.build();
		assert.equal(scene.topic().length, 1);
		assert.equal(scene.refusals.length, refused);
	}
	resetLinkTableShape();
});

test("a typed link without a sentence is not saved; one with a sentence is the model's reading of the pair", async () => {
	resetLinkTableShape();
	const scene = rebuildScene("after");
	const a = { provider: H, fileId: "a", t0: 0, t1: 10 };
	const b = { provider: H, fileId: "b", t0: 0, t1: 10 };
	const hiring = { provider: H, fileId: "a", t0: 20, t1: 30 };
	await scene.build({
		typePairs: async () => [
			{ a, b, kind: "claim_proof", strength: 0.8, why: "" },
			{ a, b: hiring, kind: "setup_payoff", strength: 0.8, why: "   " },
			{ a: b, b: a, kind: "question_answer", strength: 0.8, why: LINKS.question_answer.fromFirst ?? "" },
		],
	});
	const typed = scene.db.tables.clip_links.filter((r) => r.kind !== "topic");
	assert.deepEqual(
		typed.map((r) => r.kind),
		["question_answer"],
		"the two without a sentence are left out",
	);
	assert.equal(typed[0].subject, NO_SUBJECT);
	assert.deepEqual(typed[0].evidence, { model: true });
	assert.ok(scene.db.tables.clip_links.every((r) => hasSentence(r.why)));
	resetLinkTableShape();
});

// ─── Facts ───────────────────────────────────────────────────────────────────

test("facts: loose links take relate()'s subjects; strengths, sentences and which links there are do not change", () => {
	const note = (fileId: string, t0: number, title: string, text: string, more: Partial<LinkNoteInfo> = {}): LinkNoteInfo => ({
		provider: H,
		fileId,
		t0,
		t1: t0 + 10,
		title,
		text,
		score: 0.5,
		...more,
	});
	const notes = [
		note("a", 0, "Why pricing pages fail", "most pricing pages hide the price and customers leave before the checkout", {
			entities: ["Acme", "Mug"],
			entityKinds: { acme: "logo", mug: "product" },
			speaker: "Dana",
		}),
	];
	const others = [
		note("b", 0, "Fixing the pricing page", "we put the price at the top of the pricing page and checkout went up", { entities: ["acme"], speaker: "Dana" }),
		note("c", 0, "Tomatoes", "water the tomato plants early before the afternoon heat arrives", { entities: ["Mug"] }),
	];
	const links = keepTopLinks(looseLinks(notes, others), { of: notes });
	const before = JSON.stringify(links.map(({ a, b, kind, strength, why }) => ({ a, b, kind, strength, why })));
	addLooseFacts(links, [...notes, ...others]);
	assert.equal(JSON.stringify(links.map(({ a, b, kind, strength, why }) => ({ a, b, kind, strength, why }))), before);
	const byKind = (kind: string, fileId: string) => links.find((l) => l.kind === kind && (l.a.fileId === fileId || l.b.fileId === fileId));
	const words = byKind("topic", "b") ?? byKind("same_point", "b");
	assert.ok(words?.subject?.startsWith("words:"));
	assert.ok(Array.isArray(words?.evidence?.words) && typeof words?.evidence?.score === "number");
	assert.equal(byKind("entity", "b")?.subject, signpostSubject("logo", "acme"), "a tag seen as a logo is the logo signpost");
	assert.deepEqual(byKind("entity", "b")?.evidence, { tags: [{ kind: "logo", label: "Acme" }] });
	assert.equal(byKind("entity", "c")?.subject, "product:mug");
	assert.equal(byKind("speaker", "b")?.subject, "speaker:dana");
	for (const l of links) assert.equal(typeof l.subject, "string", `${l.kind} has a subject`);

	// The vocabulary.
	assert.equal(tagSubject("Acme  Corp", "logo"), "logo:acme corp");
	assert.equal(tagSubject("Acme", "object"), "object:acme");
	assert.equal(tagSubject("Acme"), "tag:acme");
	assert.deepEqual(tagFacts([{ label: "Mug", kind: "product" }, { label: "Acme", kind: "logo" }]).subject, "logo:acme + product:mug");
	assert.deepEqual(typedFacts(), { subject: NO_SUBJECT, evidence: { model: true } });
	assert.deepEqual(sequenceFacts({ t1: 10, speaker: 0 }, { t0: 10.4, speaker: 1 }), { subject: NO_SUBJECT, evidence: { speakers: [0, 1], gap: 0.4 } });
	assert.equal(wordsSubject(["price", "page", "checkout", "trial"]), "words:price page checkout");
	assert.deepEqual(looseFacts({ kind: "look" }, notes[0], others[0]), { subject: "look", evidence: null }, "no vectors: the look subject, no evidence");
});

test("the accept paths give a link sent without a sentence the one the server's own model call writes", async () => {
	const ideaA = { provider: H, fileId: "a", t0: 0, t1: 10 };
	const ideaB = { provider: H, fileId: "b", t0: 0, t1: 10 };
	const pairs: TypedPair[] = [{ a: ideaA, b: ideaB } as unknown as TypedPair];
	const typed = acceptTypedLinks(pairs, [
		{ a: ideaA, b: ideaB, kind: "claim_proof", why: "  " },
		{ a: ideaB, b: ideaA, kind: "setup_payoff" },
		{ a: ideaA, b: ideaB, kind: "contradiction", why: "Says the price went up, then that it fell." },
	]);
	assert.deepEqual(
		typed.map((l) => [l.kind, l.why]),
		[
			["claim_proof", LINKS.claim_proof.fromFirst],
			["setup_payoff", LINKS.setup_payoff.fromFirst],
			["contradiction", "Says the price went up, then that it fell."],
		],
	);

	// A tab's card links: kept between two speech cards, with the registry's sentence when none came.
	resetLinkTableShape();
	const card = (id: string, t0: number, t1: number, speaker: number) => ({
		id,
		provider: H,
		provider_file_id: "a",
		kind: "speech",
		t0_ms: t0 * 1000,
		t1_ms: t1 * 1000,
		speaker,
		label: "",
		text: `words ${id}`,
		labelled: true,
	});
	const scene = shapedDb("after", { source_cards: [card("c1", 0, 10, 0), card("c2", 12, 20, 1)], source_card_signposts: [], source_card_builds: [], clip_links: [] });
	const out = await acceptCardLabels(scene.client, { provider: H, fileId: "a" }, [], [{ a: { t0: 0, t1: 10 }, b: { t0: 12, t1: 20 }, kind: "claim_proof", why: "" }]);
	assert.equal(out.links, 1);
	const [row] = scene.db.tables.clip_links;
	assert.equal(row.why, LINKS.claim_proof.ofBoth);
	assert.equal(row.basis, "card");
	assert.equal(row.subject, NO_SUBJECT);
	assert.deepEqual(row.evidence, { model: true });
	resetLinkTableShape();
});

// ─── Every link between two moments ──────────────────────────────────────────

const reason = (r: Partial<LinkReason> & Pick<LinkReason, "kind" | "origin">): LinkReason => ({
	subject: NO_SUBJECT,
	sentence: "s",
	evidence: null,
	strength: 0.6,
	...r,
});

test("linkReasons: one per reason, what is kept wins, a person's say first", () => {
	const liveWords = reason({ kind: "same_point", origin: "live", subject: "words:price page checkout", evidence: { words: ["price"], score: 0.7 }, strength: 0.7 });
	const liveTopic = reason({ kind: "topic", origin: "live", subject: "topic:pricing", evidence: { signpost: { kind: "topic", key: "pricing", label: "Pricing" } } });
	const builtOld = reason({ kind: "topic", origin: "built", sentence: 'Both about "price".', strength: 0.5 });
	const model = reason({ kind: "same_point", origin: "built", sentence: LINKS.same_point.ofBoth ?? "", evidence: { model: true }, strength: 0.8 });
	const pin = reason({ kind: "topic", origin: "pinned", sentence: "Pinned.", strength: 1 });
	const hide = reason({ kind: "topic", origin: "hidden", sentence: "Marked as not related.", strength: 1 });

	// A word link kept before subjects is the words reason, and takes the subject and evidence worked out now.
	const merged = linkReasons([builtOld], [liveWords, liveTopic]);
	assert.deepEqual(
		merged.map((r) => [r.origin, r.kind, r.subject, r.strength]),
		[
			["live", "topic", "topic:pricing", 0.6],
			["built", "topic", "words:price page checkout", 0.5],
		],
		"strongest first; the kept word link keeps its own strength",
	);
	assert.deepEqual(merged[1].evidence, liveWords.evidence);
	assert.equal(merged[1].sentence, builtOld.sentence, "the kept sentence");

	// A model's reading is its own reason beside the words; a pin and a hide come first.
	const all = linkReasons([model, pin, hide, builtOld], [liveWords, liveTopic]);
	assert.deepEqual(
		all.map((r) => `${r.origin} ${r.kind}`),
		["hidden topic", "pinned topic", "built same_point", "live topic", "built topic"],
	);
	assert.equal(reasonsSentence(all).split(". ").length >= 3, true);

	// kind narrows; a hide is always given.
	assert.deepEqual(
		linkReasons([model, hide], [liveWords, liveTopic], { kind: "same_point" }).map((r) => `${r.origin} ${r.subject}`),
		["hidden ", "built ", "live words:price page checkout"],
		"the model's reading and the shared words are two reasons",
	);
	// Of two kept links that give one reason, the stronger.
	const weak = reason({ kind: "entity", origin: "built", subject: "logo:acme", strength: 0.4 });
	const strong = { ...weak, strength: 0.6, sentence: "Both show Acme." };
	assert.deepEqual(linkReasons([weak, strong], []), [strong]);
});

test("keptReason reads a row of either shape, both ways round, and names which end leads", () => {
	const from = { provider: H, fileId: "a", t0: 0, t1: 10 };
	const to = { provider: H, fileId: "b", t0: 20, t1: 30 };
	const old = keptReason(linkRow("question_answer", ["b", 20, 30], ["a", 0, 10.5], { why: "" }), from, to);
	assert.deepEqual(old, {
		kind: "question_answer",
		subject: NO_SUBJECT,
		sentence: LINKS.question_answer.ofBoth,
		evidence: null,
		strength: 0.7,
		origin: "built",
		leads: "to",
		basis: "idea",
	});
	const pinned = keptReason(linkRow("look", ["a", 0, 10], ["b", 20, 30], { origin: "manual", owner_id: "u", subject: "look", evidence: { cosine: 0.97 } }), from, to);
	assert.equal(pinned?.origin, "pinned");
	assert.equal(pinned?.subject, "look");
	assert.deepEqual(pinned?.evidence, { cosine: 0.97 });
	assert.equal(keptReason(linkRow("topic", ["a", 0, 30], ["b", 20, 30]), from, to), null, "an end three times as long is another moment");
});

test("relatableMoment reads a moment's words from its idea or its speech cards, and its signposts as the user sees them", () => {
	const moment = { provider: H, fileId: "a", t0: 0, t1: 10 };
	const cards = [
		{ kind: "speech" as const, t0: 0, t1: 6, text: "the price", signposts: [{ kind: "topic" as const, key: "pric", label: "Pricing" }] },
		{ kind: "speech" as const, t0: 6, t1: 10, text: "went up", signposts: [{ kind: "person" as const, key: "dana", label: "Dana" }] },
		{ kind: "appearance" as const, t0: 2, t1: 4, label: "Acme", signposts: [{ kind: "logo" as const, key: "acme", label: "Acme" }] },
		{ kind: "speech" as const, t0: 30, t1: 40, text: "far away", signposts: [{ kind: "topic" as const, key: "garden", label: "Garden" }] },
	];
	const aliases = new Map([["dana", { avatarId: "av1", name: "Dana Smith" }]]) as unknown as Parameters<typeof relatableMoment>[3];
	const card = relatableMoment(moment, [], cards, aliases);
	assert.equal(card.text, "the price went up");
	assert.deepEqual(
		card.signposts?.map((s) => `${s.kind}:${s.key}`),
		["topic:pric", "person:avatar:av1", "logo:acme"],
	);
	const idea = { provider: H, fileId: "a", t0: 0, t1: 10, title: "Prices", text: "why the price went up", score: 0.5 };
	assert.deepEqual([relatableMoment(moment, [idea], cards, null).summary, relatableMoment(moment, [idea], cards, null).text], ["Prices", "why the price went up"]);
});

test("linksBetween answers every link between two moments, one per reason, each with subject, sentence and evidence", async () => {
	for (const shape of ["before", "after"] as const) {
		resetLinkTableShape();
		const card = (id: string, fileId: string, t0: number, t1: number, text: string) => ({
			id,
			provider: H,
			provider_file_id: fileId,
			kind: "speech",
			t0_ms: t0 * 1000,
			t1_ms: t1 * 1000,
			label: "",
			text,
			labelled: true,
		});
		const post = (cardId: string, fileId: string, kind: string, key: string, label: string) => ({ card_id: cardId, provider: H, provider_file_id: fileId, kind, key, label });
		const extra = shape === "after" ? { subject: "logo:acme", evidence: { tags: [{ kind: "logo", label: "Acme" }] } } : {};
		const scene = shapedDb(shape, {
			source_cards: [
				card("a1", "a", 0, 10, "most pricing pages hide the price before the checkout"),
				card("b1", "b", 20, 30, "we put the price at the top of the pricing page and checkout went up"),
			],
			source_card_signposts: [post("a1", "a", "topic", "pric", "Pricing"), post("b1", "b", "topic", "pric", "Pricing")],
			external_media_transcripts: [],
			clip_links: [
				{ id: "l1", ...linkRow("entity", ["a", 0, 10], ["b", 20, 30], { why: "Both show Acme.", strength: 0.6, ...extra }) },
				{ id: "l2", ...linkRow("topic", ["b", 20, 30], ["a", 0, 10], { origin: "manual", owner_id: "u", why: "Pinned." }) },
				{ id: "l3", ...linkRow("topic", ["a", 0, 10], ["b", 20, 30], { origin: "manual", owner_id: "someone-else", why: "Theirs." }) },
				{ id: "l4", ...linkRow("look", ["a", 40, 50], ["b", 20, 30]) },
			],
		});
		const from = { provider: H, fileId: "a", t0: 0, t1: 10 };
		const to = { provider: H, fileId: "b", t0: 20, t1: 30 };
		const out = await withStore(memoryStore().fetch, () => linksBetween(scene.client, "u", from, to));
		const said = out.links.map((l) => `${l.origin} ${l.kind} ${l.subject}`);
		assert.equal(said[0], `pinned topic ${NO_SUBJECT}`, `${shape}: the user's pin first`);
		assert.ok(said.includes(`built entity ${shape === "after" ? "logo:acme" : NO_SUBJECT}`), `${shape}: the kept tag link (${said.join(" | ")})`);
		assert.ok(said.includes("live topic topic:pric"), "the topic both are filed under");
		assert.ok(out.links.some((l) => l.origin === "live" && l.subject.startsWith("words:")), "and the words they share");
		assert.equal(out.links.length, 4, said.join(" | "));
		assert.ok(!out.links.some((l) => l.sentence === "Theirs."), "another user's pin is not read");
		assert.ok(!out.links.some((l) => l.kind === "look"), "a link from another moment is not between these two");
		for (const l of out.links) assert.ok(hasSentence(l.sentence), `${l.kind} says why`);
		const topic = out.links.find((l) => l.subject === "topic:pric");
		assert.deepEqual(topic?.evidence, { signpost: { kind: "topic", key: "pric", label: "Pricing" } });
		assert.equal(out.sentence, out.links.map((l) => l.sentence).join(" "));
		assert.equal(out.hidden, false);
		assert.deepEqual(out.notRead, []);
		// Narrowed to one kind.
		const only = await withStore(memoryStore().fetch, () => linksBetween(scene.client, "u", from, to, { kind: "entity" }));
		assert.deepEqual(
			only.links.map((l) => l.kind),
			["entity"],
		);
	}
	resetLinkTableShape();
});

test("the clip_links tool has the why op, and the moment ids it takes", () => {
	const tool = clipTools.find((t) => t.name === "clip_links");
	assert.ok(tool);
	const props = (tool.inputSchema as { properties: Record<string, { enum?: string[]; description?: string }> }).properties;
	assert.ok(props.op.enum?.includes("why"));
	assert.match(props.from.description ?? "", /why/);
	assert.match(tool.description, /op why: every link between two moments/);
	assert.ok((tool.outputSchema as { properties: Record<string, unknown> }).properties.links);
	assert.equal(noteId({ provider: H, fileId: "a", t0: 0, t1: 10 }), "HighLevel:a:0-10000");
});
