/**
 * The vectors of a file on This computer, kept apart from its record
 * (packages/actioneditor-editor/services/local-vectors.ts): what a write puts in the
 * vectors store, the move of a version 1 library one file at a time (with a
 * stop part-way), reading the vectors back on demand, and the searches,
 * people grouping and look-alike scores that read them. IndexedDB itself is
 * covered by test/browser/guest-editor.spec.ts; here the two stores are maps.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { BUNDLE_PATHS, type BundleData, buildBundleEntries, readBundleEntries } from "../lib/source/bundle/format";
import { cosineSimilarity } from "../lib/source/vision/math";
import type { LocalVisionIndex } from "../packages/actioneditor-editor/services/local-sources";
import {
	blockOf,
	hasInlineVectors,
	LOCAL_VECTOR_KINDS,
	type LocalVectorBlock,
	type LocalVectorKind,
	type LocalVectorRecord,
	loadVisionVectors,
	type StorePlan,
	storeVision,
	VectorCache,
	visionWithVectors,
} from "../packages/actioneditor-editor/services/local-vectors";
import {
	clusterFilesByPeople,
	findSimilarLocal,
	type LocalSearchDeps,
	localIndexResume,
	peopleInFile,
	sceneFramesFromIndex,
	searchLocalLibrary,
} from "../packages/actioneditor-editor/services/local-vision";

// ── Fixtures ────────────────────────────────────────────────────────────────

/** mulberry32: the same vectors on every run. */
function prng(seed: number): () => number {
	let s = seed;
	return () => {
		s = (s + 0x6d2b79f5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Unit length in float64, the way the tab's workers hand vectors back (l2Normalize over Array.from(float32)). */
function unit(v: number[]): number[] {
	let n = 0;
	for (const x of v) n += x * x;
	const s = 1 / Math.sqrt(n);
	return v.map((x) => x * s);
}

const randomUnit = (r: () => number, dim: number) => unit(Array.from({ length: dim }, () => r() * 2 - 1));
const near = (r: () => number, base: number[], noise: number) => unit(base.map((x) => x + (r() * 2 - 1) * noise));

const box = { x: 10, y: 10, width: 40, height: 40 };
const faceRow = (tSec: number, embedding: number[]) => ({ tSec, box, embedding, frameWidth: 640, frameHeight: 360 });
const lookRow = (tSec: number, embedding: number[]) => ({ tSec, box, embedding });

function clipOf(r: () => number, base: number[], n: number, model = "Xenova/clip-vit-base-patch32") {
	const dim = base.length;
	const embeddings = new Float32Array(n * dim);
	for (let i = 0; i < n; i++) embeddings.set(near(r, base, 0.1), i * dim);
	return { model, dim, times: Array.from({ length: n }, (_, i) => i * 1.5), embeddings };
}

/** What packing keeps of a version 1 vision: every face and appearance number as float32. */
function rounded(vision: LocalVisionIndex): LocalVisionIndex {
	const round = (rows: unknown[]) =>
		rows.map((row) => {
			const r = row as { embedding?: unknown };
			return Array.isArray(r.embedding) && r.embedding.length ? { ...r, embedding: r.embedding.map((x: number) => Math.fround(x)) } : row;
		});
	return {
		...vision,
		...(vision.faces ? { faces: round(vision.faces) } : {}),
		...(vision.appearance ? { appearance: round(vision.appearance) } : {}),
	};
}

/** A small library: two people across files, a look and stills that recur. */
function library(): Record<string, { name: string; vision: LocalVisionIndex }> {
	const r = prng(7);
	const ana = randomUnit(r, 512);
	const ben = randomUnit(r, 512);
	const cat = randomUnit(r, 512);
	const coat = randomUnit(r, 384);
	const plain = randomUnit(r, 384);
	const kitchen = randomUnit(r, 8);
	const street = randomUnit(r, 8);
	const done = (more: Partial<LocalVisionIndex>): LocalVisionIndex => ({ status: "done", updatedAt: 1, labels: [], clusterId: null, ...more });
	return {
		a: {
			name: "interview.mp4",
			vision: done({
				durationSec: 20,
				faces: [faceRow(1, near(r, ana, 0.05)), faceRow(2, near(r, ana, 0.05)), faceRow(10, near(r, ben, 0.05))],
				appearance: [lookRow(1, near(r, coat, 0.05)), lookRow(10, near(r, plain, 0.05))],
				objects: [{ tSec: 1, label: "person", score: 0.9, box }],
				text: [],
				clip: clipOf(r, kitchen, 6),
				moments: [{ tSec: 2, kind: "scene", caption: "a woman laughing in a kitchen" }],
			}),
		},
		b: {
			name: "b-roll.mp4",
			vision: done({
				faces: [faceRow(5, near(r, ana, 0.05)), faceRow(6, near(r, ana, 0.05))],
				appearance: [lookRow(5, near(r, coat, 0.05))],
				clip: clipOf(r, kitchen, 4),
			}),
		},
		c: {
			name: "street.mp4",
			vision: done({
				faces: [faceRow(3, near(r, ben, 0.05))],
				clip: clipOf(r, street, 5),
				moments: [{ tSec: 3, kind: "scene", caption: "a laughing woman at the kitchen counter" }],
			}),
		},
		d: { name: "cat.mp4", vision: done({ faces: [faceRow(1, near(r, cat, 0.05))], appearance: [lookRow(1, near(r, plain, 0.05))] }) },
		e: { name: "notes.mp4", vision: done({}) },
	};
}

/** The two stores as maps, with the writes local-sources makes in one transaction. */
class Stores {
	records = new Map<string, { name: string; vision: LocalVisionIndex | null }>();
	blocks = new Map<string, LocalVectorRecord>();
	moves = new Set<string>();
	private count = 0;
	readonly stamp = () => `s${++this.count}`;

	/** writeRecordIn: plan, read the blocks asked for, then everything at once. */
	write(id: string, vision: LocalVisionIndex | null, opts: { models?: Partial<Record<LocalVectorKind, string | null>> } = {}): StorePlan<LocalVisionIndex | null | undefined> {
		const record = this.records.get(id);
		if (!record) throw new Error(`no ${id}`);
		const current = record.vision?.vectors ?? null;
		let plan = storeVision(vision, current, null, { ...opts, stamp: this.stamp });
		if (!plan.ok && "needs" in plan) {
			const floats: Partial<Record<LocalVectorKind, Float32Array>> = {};
			for (const kind of plan.needs) {
				const block = blockOf(this.blocks.get(`${id}:${kind}`));
				if (block && block.stamp === current?.[kind]?.stamp) floats[kind] = block.vectors;
			}
			plan = storeVision(vision, current, floats, { ...opts, stamp: this.stamp });
		}
		if (!plan.ok) return plan;
		for (const block of plan.put) this.blocks.set(`${id}:${block.kind}`, { ...block, fileId: id });
		for (const kind of plan.drop) this.blocks.delete(`${id}:${kind}`);
		this.records.set(id, { ...record, vision: plan.vision ?? null });
		this.moves.delete(id);
		return plan;
	}

	/** The move of one file from version 1: its own vision, written again. */
	move(id: string): void {
		const record = this.records.get(id);
		if (!record) {
			this.moves.delete(id);
			return;
		}
		const plan = this.write(id, record.vision);
		assert.ok(plan.ok, `the move of ${id} wrote`);
	}

	fileVectors = async (fileId: string, kind: LocalVectorKind, _stamp?: string): Promise<LocalVectorBlock | null> => blockOf(this.blocks.get(`${fileId}:${kind}`));

	reader() {
		return { fileVectors: this.fileVectors, readVision: async (id: string) => this.records.get(id)?.vision ?? null };
	}

	/** A record never has neither: its vectors are on its rows (not moved), or every block it names is there with its stamp. */
	assertWhole(id: string): void {
		const vision = this.records.get(id)?.vision;
		if (!vision) return;
		const refs = vision.vectors ?? {};
		if (!Object.keys(refs).length) return;
		assert.equal(hasInlineVectors(vision), false, `${id} is moved, and nothing is left on its rows`);
		for (const kind of LOCAL_VECTOR_KINDS) {
			const ref = refs[kind];
			if (!ref) continue;
			const block = this.blocks.get(`${id}:${kind}`);
			assert.equal(block?.stamp, ref.stamp, `${id}'s ${kind} block is the one its rows point into`);
			assert.equal(block?.bytes.byteLength, ref.dim * ref.count * 4);
		}
	}
}

const ALL = LOCAL_VECTOR_KINDS;

function bundleData(name: string, vision: LocalVisionIndex): BundleData {
	return { file: { name, size: 1000, type: "video/mp4" }, vision: vision as BundleData["vision"] };
}

// ── Tests ───────────────────────────────────────────────────────────────────

test("a version 1 vision packs into one block per kind in the bundle's layout, and reads back as packing keeps it", () => {
	const { a } = library();
	const plan = storeVision(a.vision, null, null, { stamp: () => "s1" });
	assert.ok(plan.ok);
	const stored = plan.vision as LocalVisionIndex;
	assert.deepEqual(
		plan.put.map((b) => [b.kind, b.dim, b.count, b.bytes.byteLength, b.model]),
		[
			["faces", 512, 3, 512 * 3 * 4, null],
			["appearance", 384, 2, 384 * 2 * 4, null],
			["look", 8, 6, 8 * 6 * 4, "Xenova/clip-vit-base-patch32"],
		],
	);
	assert.deepEqual(plan.drop, []);
	// The record keeps rows with a place in the block and no vector, and says which blocks.
	assert.ok((stored.faces as Array<Record<string, unknown>>).every((f, i) => f.vec === i && !("embedding" in f)));
	assert.equal(stored.clip?.embeddings, undefined);
	assert.deepEqual(stored.vectors, {
		faces: { stamp: "s1", model: null, dim: 512, count: 3 },
		appearance: { stamp: "s1", model: null, dim: 384, count: 2 },
		look: { stamp: "s1", model: "Xenova/clip-vit-base-patch32", dim: 8, count: 6 },
	});
	assert.equal(hasInlineVectors(a.vision), true);
	assert.equal(hasInlineVectors(stored), false);
	assert.equal(a.vision.faces?.length && "embedding" in (a.vision.faces[0] as object), true, "the vision passed in is not changed");

	// The same bytes and rows the export bundle writes for this vision.
	const entries = buildBundleEntries(bundleData(a.name, a.vision), { now: new Date(0) }).entries;
	const bytesOf = (kind: LocalVectorKind) => plan.put.find((b) => b.kind === kind)?.bytes;
	assert.deepEqual(bytesOf("faces"), entries[BUNDLE_PATHS.faceVectors]);
	assert.deepEqual(bytesOf("appearance"), entries[BUNDLE_PATHS.appearanceVectors]);
	assert.deepEqual(bytesOf("look"), entries[BUNDLE_PATHS.lookVectors]);
	assert.equal(JSON.stringify(stored.faces), entries[BUNDLE_PATHS.faces]);
	assert.equal(JSON.stringify(stored.appearance), entries[BUNDLE_PATHS.appearance]);

	// Read back: the face and appearance numbers as float32, the looks bit for bit.
	const blocks = Object.fromEntries(plan.put.map((b) => [b.kind, blockOf({ ...b, fileId: "a" })]));
	const back = visionWithVectors(stored, blocks);
	assert.deepEqual(back, rounded(a.vision));
	assert.deepEqual(back.clip?.embeddings, a.vision.clip?.embeddings);
	// The export of the moved file is the export of the version 1 file, entry for entry.
	assert.deepEqual(buildBundleEntries(bundleData(a.name, back), { now: new Date(0) }).entries, entries);
});

test("no vector is lost: what packing cannot take stays on its row, and a clip that is not one whole block stays inline", () => {
	const typed = new Float32Array([1, 0, 0]);
	const vision: LocalVisionIndex = {
		status: "done",
		updatedAt: 1,
		faces: [
			{ tSec: 0, embedding: [0.25, 0.5, 0.75] },
			{ tSec: 1, embedding: [1, 2] },
			{ tSec: 2, embedding: [] },
			{ tSec: 3, embedding: typed },
			{ tSec: 4 },
			{ tSec: 5, embedding: [1, 2], vec: 9 },
			null,
			{ tSec: 6, embedding: [0.5, 0.5, 0.5] },
		],
		clip: { model: "m", dim: 2, times: [0, 1], embeddings: new Float32Array([1, 0, 0]) },
	};
	const plan = storeVision(vision, null, null, { stamp: () => "s" });
	assert.ok(plan.ok);
	assert.deepEqual(plan.put.map((b) => [b.kind, b.dim, b.count]), [["faces", 3, 2]]);
	const stored = plan.vision as LocalVisionIndex;
	assert.deepEqual(stored.faces, [
		{ tSec: 0, vec: 0 },
		{ tSec: 1, embedding: [1, 2] },
		{ tSec: 2, embedding: [] },
		{ tSec: 3, embedding: typed },
		{ tSec: 4 },
		// A place in no block is dropped with the move; the vector beside it stays.
		{ tSec: 5, embedding: [1, 2] },
		{ tSec: 6, vec: 1 },
	]);
	assert.equal(stored.clip, vision.clip, "three floats for two stills: left as it was");
	assert.deepEqual(Object.keys(stored.vectors ?? {}), ["faces"]);
	assert.equal(hasInlineVectors(stored), false, "what is left inline is not a vector a write would move");
	const back = visionWithVectors(stored, { faces: blockOf({ ...plan.put[0], fileId: "x" }) });
	assert.deepEqual(back.faces, [
		{ tSec: 0, embedding: [0.25, 0.5, 0.75] },
		{ tSec: 1, embedding: [1, 2] },
		{ tSec: 2, embedding: [] },
		{ tSec: 3, embedding: typed },
		{ tSec: 4 },
		{ tSec: 5, embedding: [1, 2] },
		{ tSec: 6, embedding: [0.5, 0.5, 0.5] },
	]);
});

test("a write keeps the blocks its rows point into, packs new vectors with them, drops what is gone and refuses rows read before a rewrite", () => {
	const s = new Stores();
	const { a } = library();
	s.records.set("a", { name: a.name, vision: null });
	assert.ok(s.write("a", a.vision, { models: { faces: "auraface_v1", appearance: "dinov2_small" } }).ok);
	const stored = s.records.get("a")?.vision as LocalVisionIndex;
	assert.deepEqual(
		LOCAL_VECTOR_KINDS.map((k) => stored.vectors?.[k]?.model),
		["auraface_v1", "dinov2_small", "Xenova/clip-vit-base-patch32"],
		"the run names its models; the look keeps its clip's",
	);
	const before = new Map(s.blocks);

	// A change that leaves the vectors alone (a cluster id, the captions): the record alone is written.
	const plan = s.write("a", { ...stored, clusterId: "local-a" });
	assert.ok(plan.ok);
	assert.deepEqual([plan.put, plan.drop], [[], []]);
	assert.deepEqual(s.blocks, before);
	assert.deepEqual(s.records.get("a")?.vision?.vectors, stored.vectors);

	// A resumed run adds rows to the ones in the block: the block is read in the write and holds both.
	const r = prng(3);
	const extra = faceRow(15, randomUnit(r, 512));
	const cur = s.records.get("a")?.vision as LocalVisionIndex;
	assert.deepEqual(storeVision({ ...cur, faces: [...(cur.faces ?? []), extra] }, cur.vectors, null), { ok: false, needs: ["faces"] });
	assert.ok(s.write("a", { ...cur, faces: [...(cur.faces ?? []), extra] }).ok);
	const grown = s.records.get("a")?.vision as LocalVisionIndex;
	assert.equal(grown.vectors?.faces?.count, 4);
	assert.notEqual(grown.vectors?.faces?.stamp, cur.vectors?.faces?.stamp);
	assert.equal(grown.vectors?.look?.stamp, cur.vectors?.look?.stamp, "the other kinds keep their blocks");
	const faces = visionWithVectors(grown, { faces: blockOf(s.blocks.get("a:faces")) }).faces as Array<{ embedding: number[] }>;
	assert.deepEqual(faces.slice(0, 3), rounded(a.vision).faces);
	assert.deepEqual(faces[3].embedding, extra.embedding.map(Math.fround));

	// Rows read before that write point into a block that is gone: nothing is written over the new one.
	assert.deepEqual(s.write("a", { ...cur, labels: ["late"] }), { ok: false, stale: ["faces"] });
	assert.equal(s.records.get("a")?.vision?.vectors?.faces?.stamp, grown.vectors?.faces?.stamp);

	// No appearance any more: its block goes. No vision: every block goes.
	const lean = s.write("a", { ...grown, appearance: [] });
	assert.ok(lean.ok && lean.drop.join() === "appearance");
	assert.equal(s.blocks.has("a:appearance"), false);
	const cleared = s.write("a", null);
	assert.ok(cleared.ok);
	assert.deepEqual(cleared.drop, ["faces", "look"]);
	assert.equal(s.blocks.size, 0);
});

test("a version 1 library moves one file at a time; stopped part-way, every file reads the same, and the next load finishes it", async () => {
	const lib = library();
	const s = new Stores();
	for (const [id, f] of Object.entries(lib)) s.records.set(id, { name: f.name, vision: f.vision });
	s.records.set("nothing", { name: "plain.mp3", vision: null });
	// The upgrade marks every file (keys only).
	for (const id of s.records.keys()) s.moves.add(id);
	const ids = [...s.moves];

	const readAll = async () => {
		const out: Record<string, LocalVisionIndex | null> = {};
		for (const id of s.records.keys()) out[id] = await loadVisionVectors(id, s.records.get(id)?.vision ?? null, ALL, s.reader());
		return out;
	};
	const expected: Record<string, LocalVisionIndex | null> = { nothing: null };
	for (const [id, f] of Object.entries(lib)) expected[id] = rounded(f.vision);
	const same = (got: Record<string, LocalVisionIndex | null>) => {
		for (const [id, want] of Object.entries(expected)) {
			// A file still in the version 1 form reads its own float64 numbers; a moved one, those as float32.
			const original = id === "nothing" ? null : lib[id].vision;
			const moved = !s.moves.has(id);
			assert.deepEqual(got[id], moved ? want : original, `${id} reads the same (${moved ? "moved" : "not moved yet"})`);
		}
	};

	// Two files move, then the tab closes during the third: its transaction never commits.
	s.move(ids[0]);
	s.move(ids[1]);
	const third = s.records.get(ids[2]);
	storeVision(third?.vision, third?.vision?.vectors ?? null, null, { stamp: s.stamp });
	for (const id of s.records.keys()) s.assertWhole(id);
	assert.deepEqual([...s.moves], ids.slice(2), "the files left are the ones still marked");
	assert.equal(hasInlineVectors(s.records.get(ids[2])?.vision), true, "the third is still whole in the old form");
	same(await readAll());

	// A file removed before its turn leaves nothing to move.
	s.records.delete("e");
	delete expected.e;
	// The next load carries on from the marks.
	for (const id of [...s.moves]) s.move(id);
	assert.equal(s.moves.size, 0);
	for (const id of s.records.keys()) s.assertWhole(id);
	same(await readAll());
	assert.ok(Object.keys(lib).filter((id) => id !== "e").every((id) => !hasInlineVectors(s.records.get(id)?.vision)));
	// Moving a moved file again changes nothing (a second tab on the same marks).
	const blocks = new Map(s.blocks);
	s.move("a");
	assert.deepEqual(s.blocks, blocks);
});

test("vectors are read on demand, one kind at a time, and a vision read before its blocks were written again is read again", async () => {
	const s = new Stores();
	const { a } = library();
	s.records.set("a", { name: a.name, vision: null });
	s.write("a", a.vision);
	const asked: string[] = [];
	let reads = 0;
	const reader = {
		fileVectors: async (id: string, kind: LocalVectorKind, stamp?: string) => {
			asked.push(`${kind}:${stamp}`);
			return s.fileVectors(id, kind);
		},
		readVision: async (id: string) => {
			reads += 1;
			return s.records.get(id)?.vision ?? null;
		},
	};
	const stored = s.records.get("a")?.vision as LocalVisionIndex;
	const looks = await loadVisionVectors("a", stored, ["look"], reader);
	assert.deepEqual(asked, [`look:${stored.vectors?.look?.stamp}`], "only the looks are read");
	assert.deepEqual(looks?.clip?.embeddings, a.vision.clip?.embeddings);
	assert.ok((looks?.faces as Array<Record<string, unknown>>).every((f) => typeof f.vec === "number" && !("embedding" in f)), "the faces still point into their block");
	assert.deepEqual(Object.keys(looks?.vectors ?? {}), ["faces", "appearance"]);

	// Another tab indexes the file again after this one listed it: the listing's rows point into a block that is gone.
	const r = prng(11);
	s.write("a", { ...a.vision, faces: [faceRow(1, randomUnit(r, 512))] });
	asked.length = 0;
	const fresh = await loadVisionVectors("a", stored, ["faces"], reader);
	assert.equal(reads, 1, "the vision is read again once");
	assert.equal(fresh?.faces?.length, 1);
	assert.deepEqual(asked.length, 2);

	// A vision still in the version 1 form needs no read at all.
	asked.length = 0;
	assert.equal(await loadVisionVectors("v1", a.vision, ALL, reader), a.vision);
	assert.deepEqual(asked, []);

	// Blocks that never come: after a few tries the rows are read without vectors (and say so in the console).
	const warn = console.warn;
	console.warn = () => {};
	try {
		const gone = await loadVisionVectors("a", s.records.get("a")?.vision ?? null, ALL, { fileVectors: async () => null, readVision: reader.readVision });
		assert.ok(gone?.faces?.every((f) => !("vec" in (f as object)) && !("embedding" in (f as object))));
		assert.equal(gone?.clip, null);
		assert.equal(gone?.vectors, undefined);
	} finally {
		console.warn = warn;
	}
	assert.equal(await loadVisionVectors("a", null, ALL, reader), null);
});

test("the cache keeps blocks up to its budget, least recently used out first, each for its own stamp", () => {
	const block = (stamp: string, floats: number): LocalVectorBlock => ({ stamp, model: null, dim: 1, count: floats, vectors: new Float32Array(floats) });
	const cache = new VectorCache(40);
	cache.set("a", "faces", block("1", 4));
	cache.set("b", "faces", block("1", 4));
	assert.equal(cache.bytes, 32);
	assert.ok(cache.get("a", "faces", "1"), "a is now the most recent");
	assert.equal(cache.get("a", "faces", "2"), null, "another stamp is another block");
	cache.set("c", "look", block("1", 3));
	assert.equal(cache.bytes, 28);
	assert.equal(cache.get("b", "faces", "1"), null, "b was the least recent");
	assert.ok(cache.get("a", "faces", "1") && cache.get("c", "look", "1"));
	cache.set("big", "faces", block("1", 11));
	assert.equal(cache.get("big", "faces", "1"), null, "a block over the budget is not kept");
	cache.dropFile("a");
	assert.equal(cache.get("a", "faces", "1"), null);
	assert.equal(cache.bytes, 12);
});

test("searches, people and look-alikes read the same from the vectors store as from the records, bit for bit", async () => {
	const lib = library();
	const s = new Stores();
	for (const [id, f] of Object.entries(lib)) {
		s.records.set(id, { name: f.name, vision: null });
		s.write(id, f.vision);
	}
	const deps = (records: Record<string, LocalVisionIndex | null>, extra: Partial<LocalSearchDeps> = {}): Partial<LocalSearchDeps> => ({
		listLocalSourceVision: async () => Object.entries(records).map(([id, vision]) => ({ id, name: lib[id].name, vision })),
		readLocalSource: async (id) => (id in records ? { name: lib[id].name, vision: records[id], transcript: null, transcriptEdits: null } : null),
		...extra,
	});
	const query = new Float32Array((lib.b.vision.clip?.embeddings ?? new Float32Array()).slice(0, 8));
	const embedQuery = async () => query;
	const inline = Object.fromEntries(Object.entries(lib).map(([id, f]) => [id, rounded(f.vision)]));
	const storedRecords = Object.fromEntries([...s.records].map(([id, rec]) => [id, rec.vision]));
	const fromRecords = deps(inline, {
		embedQuery,
		fileVectors: async () => {
			throw new Error("a vision with its vectors on its rows reads no block");
		},
	});
	const fromStore = deps(storedRecords, { embedQuery, fileVectors: s.fileVectors });

	for (const id of Object.keys(lib)) {
		for (const tSec of [null, 1, 10]) {
			assert.deepEqual(await findSimilarLocal(id, { tSec }, fromStore), await findSimilarLocal(id, { tSec }, fromRecords), `files like ${id} at ${tSec}`);
		}
	}
	const like = await findSimilarLocal("a", {}, fromStore);
	assert.deepEqual(new Set(like.moments.flatMap((m) => m.matchedOn)), new Set(["entity", "object", "visual", "caption"]), "every matcher found something");
	assert.deepEqual(await searchLocalLibrary("kitchen", { visual: true }, fromStore), await searchLocalLibrary("kitchen", { visual: true }, fromRecords));
	assert.ok((await searchLocalLibrary("zzz", { visual: true }, fromStore)).moments.some((m) => m.matchedOn.includes("visual")));

	// People: the groups of files, and the scene lines' face counts without reading a block.
	const people = (records: Record<string, LocalVisionIndex | null>, withVectors: (id: string) => Promise<LocalVisionIndex | null>) =>
		Promise.all(Object.keys(records).map(async (id) => ({ id, people: peopleInFile(((await withVectors(id))?.faces ?? []) as never) })));
	const storedPeople = await people(storedRecords, (id) => loadVisionVectors(id, storedRecords[id], ["faces"], s.reader()));
	const inlinePeople = await people(inline, async (id) => inline[id]);
	assert.deepEqual(storedPeople, inlinePeople);
	assert.deepEqual(clusterFilesByPeople(storedPeople), clusterFilesByPeople(inlinePeople));
	assert.equal(clusterFilesByPeople(storedPeople).get("a"), clusterFilesByPeople(storedPeople).get("b"), "the same person groups the files");
	for (const id of Object.keys(lib)) assert.deepEqual(sceneFramesFromIndex(storedRecords[id]), sceneFramesFromIndex(lib[id].vision));

	// A run carries on from the same rows.
	const partial = { ...lib.a.vision, status: "failed" as const, partial: { stills: 10, text: null, counts: { faces: 3, appearance: 2, objects: 1, text: 0 } } };
	s.write("a", partial);
	const resumed = localIndexResume(await loadVisionVectors("a", s.records.get("a")?.vision ?? null, ["faces", "appearance"], s.reader()), false);
	assert.deepEqual(resumed?.rows, localIndexResume(rounded(partial), false)?.rows);
});

test("float32 is all the readers need: against the float64 numbers of version 1, the same matches and scores within 1e-6", async (t) => {
	const lib = library();
	const s = new Stores();
	for (const [id, f] of Object.entries(lib)) {
		s.records.set(id, { name: f.name, vision: null });
		s.write(id, f.vision);
	}
	// Every face and appearance pair, float64 against float32.
	let worst = 0;
	for (const kind of ["faces", "appearance"] as const) {
		const vectors = Object.values(lib).flatMap((f) => ((f.vision[kind] ?? []) as Array<{ embedding: number[] }>).map((row) => row.embedding));
		for (const x of vectors) {
			for (const y of vectors) {
				worst = Math.max(worst, Math.abs(cosineSimilarity(x, y) - cosineSimilarity(x.map(Math.fround), y.map(Math.fround))));
			}
		}
	}
	t.diagnostic(`largest cosine change from float64 to float32: ${worst.toExponential(2)}`);
	assert.ok(worst < 1e-6);

	const deps = (records: Record<string, LocalVisionIndex | null>, fileVectors?: LocalSearchDeps["fileVectors"]): Partial<LocalSearchDeps> => ({
		listLocalSourceVision: async () => Object.entries(records).map(([id, vision]) => ({ id, name: lib[id].name, vision })),
		readLocalSource: async (id) => ({ name: lib[id].name, vision: records[id], transcript: null, transcriptEdits: null }),
		embedQuery: async () => null,
		...(fileVectors ? { fileVectors } : {}),
	});
	const v1 = deps(Object.fromEntries(Object.entries(lib).map(([id, f]) => [id, f.vision])));
	const v2 = deps(Object.fromEntries([...s.records].map(([id, rec]) => [id, rec.vision])), s.fileVectors);
	for (const id of Object.keys(lib)) {
		const before = await findSimilarLocal(id, {}, v1);
		const after = await findSimilarLocal(id, {}, v2);
		const shape = (o: typeof before) => o.moments.map((m) => [m.fileId, m.t0, m.t1, m.matchedOn.join()]);
		assert.deepEqual(shape(after), shape(before), `the same moments like ${id}`);
		assert.deepEqual(after.results.map((r) => r.fileId), before.results.map((r) => r.fileId));
		for (const [i, m] of before.moments.entries()) assert.ok(Math.abs(m.score - after.moments[i].score) < 1e-6);
	}
});

test("an imported bundle's vectors land in the store as the bundle's own bytes, and export again unchanged", () => {
	const { a } = library();
	const entries = buildBundleEntries(bundleData(a.name, a.vision), { now: new Date(0) }).entries;
	const imported = readBundleEntries(entries).data.vision as LocalVisionIndex;
	const s = new Stores();
	s.records.set("a", { name: a.name, vision: null });
	assert.ok(s.write("a", imported).ok);
	assert.deepEqual(s.blocks.get("a:faces")?.bytes, entries[BUNDLE_PATHS.faceVectors]);
	assert.deepEqual(s.blocks.get("a:appearance")?.bytes, entries[BUNDLE_PATHS.appearanceVectors]);
	assert.deepEqual(s.blocks.get("a:look")?.bytes, entries[BUNDLE_PATHS.lookVectors]);
	const back = visionWithVectors(s.records.get("a")?.vision as LocalVisionIndex, {
		faces: blockOf(s.blocks.get("a:faces")),
		appearance: blockOf(s.blocks.get("a:appearance")),
		look: blockOf(s.blocks.get("a:look")),
	});
	assert.deepEqual(buildBundleEntries(bundleData(a.name, back), { now: new Date(0) }).entries, entries);
});
