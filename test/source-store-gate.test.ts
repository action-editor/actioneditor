/**
 * The source store's access gate (lib/source/store/gate.ts): a person becomes the store's file filter through what they can
 * reach and the file identity, and nothing a client names gets past it.
 * The reach listing, the identity lookup and the split-part, address and
 * manifest reads are fakes passed in, or the identity model of the
 * schema's functions and tables (test/helpers/identity-db.ts); the store
 * reads are the bundle store over the records test's file
 * (test/helpers/source-store-fixture.ts). Part 1 of a split upload, and the
 * manifests that must not pass for it: partOneOf. No database, no network.
 *
 *   pnpm exec tsx --test test/source-store-gate.test.ts
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ReachableSet, ReachGap } from "../lib/media/search/reachable";
import { type ReachableKey, reachableKeyOf } from "../lib/media/search/types";
import { addAlias, addressKey, type CanonicalRef, canonicalOf, canonicalOfMany, type SourceAddress } from "../lib/source/identity";
import { type ManifestParts, partsOfManifest } from "../lib/source/part-time";
import { canonicalFileKey } from "../lib/source/store/records/ids";
import {
	ALIAS_READS_PER_CHUNK,
	ALIAS_ROWS_PER_READ,
	type FileAlias,
	type GateDeps,
	PART_IDS_PER_READ,
	partOneOf,
	rangesOf,
	readFileAliases,
	readManifests,
	readPartStarts,
	StoreGateError,
	storeGate,
} from "../lib/source/store/gate";
import { type BundleStore, bundleStore, evidenceIn, findCards, isSealedScope, openCard, type StoreScope } from "../lib/source/store/store";
import { identityDb } from "./helpers/identity-db";
import { ADDRESS, CANONICAL, fixtureRecords, OTHER, OTHER_CANONICAL } from "./helpers/source-store-fixture";

const DB = {} as SupabaseClient;
const USER = "user-1";

/** A parts manifest as an upload saves it (parts_json): each part's file id (none when undefined) and start in seconds, part 1 first. */
function manifestOf(parts: Array<[string | undefined, number]>) {
	return {
		version: 1,
		parts: parts.map(([fileId, startSec], i) => ({
			...(fileId === undefined ? {} : { fileId }),
			startSec,
			endSec: (parts[i + 1]?.[1] ?? startSec + 600) + 180,
		})),
	};
}

/** A reach set as listReachableKeys makes one. */
function reachOf(files: Array<SourceAddress & { name?: string }>, extra: { truncated?: boolean; gaps?: ReachGap[] } = {}): ReachableSet {
	const keys = new Map<string, ReachableKey>();
	const names: ReachableSet["names"] = new Map();
	for (const f of files) {
		const key = reachableKeyOf(f.provider, f.fileId);
		keys.set(key, { provider: f.provider, fileId: f.fileId, sourceId: "src", via: "myfiles", ...(f.name ? { name: f.name } : {}) });
		names.set(key, { name: f.name || f.fileId, sourceId: "src" });
	}
	return {
		keys,
		providers: files.map((f) => f.provider),
		fileIds: files.map((f) => f.fileId),
		truncated: extra.truncated === true,
		names,
		...(extra.gaps ? { gaps: extra.gaps } : {}),
	};
}

/**
 * The identity: which canonical id and offset each address has. Every call is
 * kept. `rows` are the transcript rows that hold a parts manifest
 * (parts_json), each read by the join's rules as readManifests reads them.
 */
function identity(aliases: Array<SourceAddress & CanonicalRef>, rows: Array<[SourceAddress, unknown]> = []) {
	const calls: Array<{ addresses: SourceAddress[]; create: unknown }> = [];
	const byKey = new Map(aliases.map((a) => [addressKey(a), { canonicalId: a.canonicalId, offsetMs: a.offsetMs }]));
	const canonicalOfMany: NonNullable<GateDeps["canonicalOfMany"]> = async (_db, addresses, opts = {}) => {
		calls.push({ addresses: addresses.map((a) => ({ ...a })), create: opts.create });
		const out = new Map<string, CanonicalRef>();
		for (const a of addresses) {
			const ref = byKey.get(addressKey(a));
			if (ref) out.set(addressKey(a), ref);
		}
		return out;
	};
	const partStarts: NonNullable<GateDeps["partStarts"]> = async (_db, ids) => {
		const out = new Map<string, number[]>();
		for (const a of aliases) if (ids.includes(a.canonicalId) && a.offsetMs > 0) out.set(a.canonicalId, [...(out.get(a.canonicalId) ?? []), a.offsetMs]);
		return out;
	};
	const aliasReads: string[][] = [];
	const fileAliases: NonNullable<GateDeps["fileAliases"]> = async (_db, ids) => {
		aliasReads.push([...ids]);
		const out = { aliases: new Map<string, FileAlias[]>(), cut: new Set<string>() };
		for (const a of aliases) {
			if (!ids.includes(a.canonicalId)) continue;
			out.aliases.set(a.canonicalId, [...(out.aliases.get(a.canonicalId) ?? []), { provider: a.provider, fileId: a.fileId, offsetMs: a.offsetMs }]);
		}
		return out;
	};
	const manifestReads: string[][] = [];
	const held = new Map(rows.map(([a, raw]) => [addressKey(a), raw]));
	const manifests: NonNullable<GateDeps["manifests"]> = async (_db, addresses) => {
		manifestReads.push(addresses.map((a) => a.fileId));
		const out = new Map<string, ManifestParts>();
		for (const a of addresses) {
			if (!held.has(addressKey(a))) continue;
			const parts = partsOfManifest(a.fileId, held.get(addressKey(a)));
			if (!("refused" in parts)) out.set(addressKey(a), parts);
		}
		return out;
	};
	return { calls, canonicalOfMany, partStarts, fileAliases, manifests, aliasReads, manifestReads };
}

/** The reach listing as a fake: every call is kept; `narrow` answers a call for named file ids. */
function reachFn(whole: ReachableSet, narrow?: (fileIds: string[]) => ReachableSet) {
	const calls: Array<{ fileIds?: string[]; pipelineId?: string }> = [];
	const reach: NonNullable<GateDeps["reach"]> = async (_db, _user, opts = {}) => {
		calls.push({ ...(opts.fileIds ? { fileIds: [...opts.fileIds] } : {}), ...(opts.pipelineId ? { pipelineId: opts.pipelineId } : {}) });
		if (opts.fileIds?.length) return narrow ? narrow(opts.fileIds) : reachOf([]);
		return whole;
	};
	return { calls, reach };
}

const GHL_COPY = { provider: "HighLevel", fileId: "hl-copy-of-the-talk" };
const DRIVE = { provider: "Drive", fileId: "drive-copy-nobody-shared" };
const UNNAMED = { provider: "IncludedStorage", fileId: "never-indexed" };

let built: Promise<{ store: BundleStore; keyA: string; keyB: string }> | null = null;
function world() {
	built ??= (async () => {
		const a = await fixtureRecords(CANONICAL);
		const b = await fixtureRecords(OTHER_CANONICAL);
		const store = bundleStore();
		await store.putRecords([...a.records, ...b.records]);
		return { store, keyA: a.file.key, keyB: b.file.key };
	})();
	return built;
}

/** The file talk (CANONICAL) is reached as ADDRESS and as GHL_COPY; a Drive copy exists that this person does not reach. */
const ALIASES: Array<SourceAddress & CanonicalRef> = [
	{ ...ADDRESS, canonicalId: CANONICAL, offsetMs: 0 },
	{ ...GHL_COPY, canonicalId: CANONICAL, offsetMs: 0 },
	{ ...DRIVE, canonicalId: CANONICAL, offsetMs: 0 },
	{ ...OTHER, canonicalId: OTHER_CANONICAL, offsetMs: 0 },
];

test("the gate makes a sealed scope of every reachable file by key, with each address the person reached it by", async () => {
	const { keyA, keyB } = await world();
	const id = identity(ALIASES);
	const { reach } = reachFn(reachOf([{ ...ADDRESS, name: "The talk" }, GHL_COPY, OTHER, UNNAMED]));
	const scope = await storeGate(DB, USER, {}, { reach, canonicalOfMany: id.canonicalOfMany, partStarts: id.partStarts });
	assert.ok(isSealedScope(scope));
	assert.deepEqual([...scope.files.keys()].sort(), [keyA, keyB].sort());
	assert.equal(keyA, await canonicalFileKey(CANONICAL));
	const talk = scope.files.get(keyA);
	assert.deepEqual(talk?.addresses, [
		{ ...ADDRESS, offsetMs: 0, name: "The talk" },
		{ ...GHL_COPY, offsetMs: 0 },
	]);
	assert.equal(talk?.ranges, undefined, "every part reached");
	assert.ok(!JSON.stringify(talk?.addresses).includes(DRIVE.fileId), "an address the person does not reach is never in the scope");
	assert.equal(scope.unnamed, 1, "a reachable file with no identity yet has no records and is counted");
	assert.equal(scope.dropped, 0);
	assert.deepEqual(id.calls, [{ addresses: [ADDRESS, GHL_COPY, OTHER, UNNAMED], create: false }], "only reachable addresses are looked up, and none is named");
});

test("a requested file outside reach is dropped and counted, never looked up or named", async () => {
	const { store, keyA } = await world();
	const id = identity(ALIASES);
	const { reach, calls } = reachFn(reachOf([ADDRESS, OTHER]));
	const asked: SourceAddress[] = [ADDRESS, DRIVE, { provider: "IncludedStorage", fileId: ADDRESS.fileId }, { provider: OTHER.provider, fileId: CANONICAL }, { provider: "x", fileId: keyA }];
	const scope = await storeGate(DB, USER, { requested: asked }, { reach, canonicalOfMany: id.canonicalOfMany, partStarts: id.partStarts });
	assert.deepEqual([...scope.files.keys()], [keyA]);
	assert.equal(scope.dropped, 4, "the Drive copy, a wrong provider, a canonical id and a file key given as file ids");
	assert.equal(calls.length, 1, "reach was whole: nothing is asked again");
	for (const call of id.calls) for (const a of call.addresses) assert.ok(asked.slice(1).every((x) => x.fileId !== a.fileId || x.provider !== a.provider), `${a.fileId} was looked up`);
	// The answers carry the drop, and name nothing from the request that was dropped.
	const found = await findCards(store, scope, { words: "price customers", count: 5 });
	assert.equal(found.dropped, 4);
	assert.ok(found.cards.length > 0 && found.files.every((f) => f.provider === ADDRESS.provider && f.fileId === ADDRESS.fileId));
	const outside = await evidenceIn(store, scope, DRIVE, 0, 60);
	assert.equal(outside.file, null);
	assert.deepEqual(outside.groups, []);
	assert.match(outside.text, /not one you can open/);
	const viaOther = await openCard(store, scope, { ...OTHER, id: "csp:1000-2000" });
	assert.equal(viaOther.card, null, "a reachable file not asked for is outside this request's scope");
	assert.deepEqual(
		(await storeGate(DB, USER, { requested: [] }, { reach, canonicalOfMany: id.canonicalOfMany, partStarts: id.partStarts })).files.size,
		0,
		"asking for no files reads none",
	);
});

test("a file reached by several addresses is answered only through one the person reached", async () => {
	const { store, keyA } = await world();
	const id = identity(ALIASES);
	const { reach } = reachFn(reachOf([ADDRESS, GHL_COPY, OTHER]));
	const viaCopy = await storeGate(DB, USER, { requested: [GHL_COPY] }, { reach, canonicalOfMany: id.canonicalOfMany, partStarts: id.partStarts });
	assert.deepEqual(viaCopy.files.get(keyA)?.addresses, [{ ...GHL_COPY, offsetMs: 0 }]);
	const found = await findCards(store, viaCopy, { words: "price", count: 4 });
	assert.deepEqual(
		found.files.map((f) => [f.provider, f.fileId]),
		[[GHL_COPY.provider, GHL_COPY.fileId]],
	);
	const card = found.cards[0];
	const opened = await openCard(store, viaCopy, { ...GHL_COPY, id: card.id });
	assert.equal(opened.card?.id, card.id);
	const notAsked = await openCard(store, viaCopy, { ...ADDRESS, id: card.id });
	assert.equal(notAsked.card, null, "the same file through an address not in this request is not opened");
	const ghostly = await openCard(store, viaCopy, { ...DRIVE, id: card.id });
	assert.equal(ghostly.card, null);

	// Both reached: answers name the first address in reach order, never the Drive copy.
	const whole = await storeGate(DB, USER, {}, { reach, canonicalOfMany: id.canonicalOfMany, partStarts: id.partStarts });
	const all = await findCards(store, whole, { words: "price", count: 8 });
	const named = new Set(all.files.map((f) => `${f.provider}/${f.fileId}`));
	assert.ok(named.has(`${ADDRESS.provider}/${ADDRESS.fileId}`) && !named.has(`${GHL_COPY.provider}/${GHL_COPY.fileId}`));
	assert.ok(!named.has(`${DRIVE.provider}/${DRIVE.fileId}`));
	const said = JSON.stringify(all);
	for (const secret of [CANONICAL, OTHER_CANONICAL, keyA]) assert.ok(!said.includes(secret));
});

test("reach gaps ride on the scope into every answer", async () => {
	const { store } = await world();
	const id = identity(ALIASES);
	const gaps: ReachGap[] = [
		{ source: "myfiles", how: "failed", reason: "HighLevel answered 429" },
		{ source: "indexed", how: "cut", reason: "the set holds at most 20000 files" },
	];
	const { reach } = reachFn(reachOf([ADDRESS, OTHER], { truncated: true, gaps }));
	const scope = await storeGate(DB, USER, {}, { reach, canonicalOfMany: id.canonicalOfMany, partStarts: id.partStarts });
	assert.deepEqual(scope.gaps, gaps);
	assert.deepEqual(scope.notSearched, ["My Files"]);
	assert.equal(scope.truncated, true);
	const found = await findCards(store, scope, { words: "price", count: 3 });
	assert.equal(found.complete, false);
	assert.deepEqual(found.notSearched, ["My Files"]);
	assert.deepEqual(found.gaps, gaps);
	assert.match(found.text, /Not searched: My Files/);
	assert.match(found.text, /Only part of your files was searched/);
	const evidence = await evidenceIn(store, scope, ADDRESS, 0, 30);
	assert.equal(evidence.complete, false);
	const hits = await store.search(scope, { text: "price", limit: 3 });
	assert.equal(hits.complete, false);
	assert.equal(hits.truncated, true);
	// A whole reach with no gaps gives complete answers.
	const clean = await storeGate(DB, USER, {}, { reach: reachFn(reachOf([ADDRESS, OTHER])).reach, canonicalOfMany: id.canonicalOfMany, partStarts: id.partStarts });
	assert.equal((await findCards(store, clean, { words: "price", count: 3 })).complete, true);
});

test("a set cut short is asked once more for the requested files it left out, and only for those", async () => {
	const { keyA, keyB } = await world();
	const id = identity(ALIASES);
	const { reach, calls } = reachFn(reachOf([ADDRESS], { truncated: true }), (fileIds) => reachOf([OTHER].filter((a) => fileIds.includes(a.fileId))));
	const scope = await storeGate(DB, USER, { requested: [ADDRESS, OTHER, DRIVE] }, { reach, canonicalOfMany: id.canonicalOfMany, partStarts: id.partStarts });
	assert.deepEqual([...scope.files.keys()].sort(), [keyA, keyB].sort());
	assert.equal(scope.dropped, 1, "the Drive copy is still not reachable");
	assert.deepEqual(calls, [{}, { fileIds: [OTHER.fileId, DRIVE.fileId] }]);
	for (const call of id.calls) assert.ok(!call.addresses.some((a) => a.fileId === DRIVE.fileId), "an unreachable address is never looked up");
});

test("a split file reached in some parts is read only in those parts", async () => {
	const { store, keyA } = await world();
	const part1 = { provider: "HighLevel", fileId: "talk-part-1" };
	const part2 = { provider: "HighLevel", fileId: "talk-part-2" };
	const part3 = { provider: "HighLevel", fileId: "talk-part-3" };
	// No address holds the parts manifest here: each reads only its own part.
	const id = identity([
		{ ...part1, canonicalId: CANONICAL, offsetMs: 0 },
		{ ...part2, canonicalId: CANONICAL, offsetMs: 600_000 },
		{ ...part3, canonicalId: CANONICAL, offsetMs: 1_200_000 },
	]);
	const gate = (files: SourceAddress[], requested?: SourceAddress[]) =>
		storeGate(DB, USER, requested ? { requested } : {}, {
			reach: reachFn(reachOf(files)).reach,
			canonicalOfMany: id.canonicalOfMany,
			partStarts: id.partStarts,
			fileAliases: id.fileAliases,
			manifests: id.manifests,
		});
	assert.deepEqual((await gate([part2])).files.get(keyA)?.ranges, [{ from: 600_000, to: 1_200_000 }]);
	assert.deepEqual((await gate([part1, part3])).files.get(keyA)?.ranges, [
		{ from: 0, to: 600_000 },
		{ from: 1_200_000, to: null },
	]);
	assert.equal((await gate([part1, part2, part3])).files.get(keyA)?.ranges, undefined);
	assert.deepEqual((await gate([part1, part2, part3], [part3])).files.get(keyA)?.ranges, [{ from: 1_200_000, to: null }], "asked through one part: only that part");

	const scope = await gate([part2]);
	const hits = await store.search(scope, { kinds: ["segment", "card"], limit: 10_000 });
	assert.ok(hits.items.length > 0 && hits.items.every((h) => h.record.t0_ms >= 600_000 && h.record.t1_ms <= 1_200_000));
	const evidence = await evidenceIn(store, scope, part2, 0, 30);
	assert.ok(evidence.groups.length > 0);
	assert.ok(
		evidence.groups.flatMap((g) => g.items).every((i) => i.at[0] >= 0 && i.at[0] <= 30),
		"times on the part's own clock",
	);
	const before = await evidenceIn(store, scope, part1, 0, 30);
	assert.equal(before.file, null, "a part not reached is not a file the person can open");
});

/** The talk as a split upload in three HighLevel parts, and a Shared Storage copy of part 1 joined at its start. */
const TALK_1 = { provider: "HighLevel", fileId: "talk-part-1" };
const TALK_2 = { provider: "HighLevel", fileId: "talk-part-2" };
const TALK_3 = { provider: "HighLevel", fileId: "talk-part-3" };
const TALK_1_COPY = { provider: "SharedStorage", fileId: "talk-part-1-copy" };
const SPLIT: Array<SourceAddress & CanonicalRef> = [
	{ ...TALK_1, canonicalId: CANONICAL, offsetMs: 0 },
	{ ...TALK_2, canonicalId: CANONICAL, offsetMs: 600_000 },
	{ ...TALK_3, canonicalId: CANONICAL, offsetMs: 1_200_000 },
	{ ...TALK_1_COPY, canonicalId: CANONICAL, offsetMs: 0 },
];
/** Part 1's own manifest, as the upload saved it and the join read it. */
const HONEST = manifestOf([
	[TALK_1.fileId, 0],
	[TALK_2.fileId, 600],
	[TALK_3.fileId, 1200],
]);

/** The ranges the gate gives the talk to a person reaching `files` (asked about `requested`), over the identity fake `id`. */
async function talkRanges(id: ReturnType<typeof identity>, files: SourceAddress[], requested?: SourceAddress[], deps: Partial<GateDeps> = {}) {
	const { keyA } = await world();
	const scope = await storeGate(DB, USER, requested ? { requested } : {}, {
		reach: reachFn(reachOf(files)).reach,
		canonicalOfMany: id.canonicalOfMany,
		partStarts: id.partStarts,
		fileAliases: id.fileAliases,
		manifests: id.manifests,
		...deps,
	});
	assert.ok(scope.files.has(keyA), "the talk is in the scope");
	return scope.files.get(keyA)?.ranges;
}

const PART_1_ONLY = [{ from: 0, to: 600_000 }];

test("whoever reaches part 1 of a split upload reads the whole file; a later part alone, or a copy of part 1 without the manifest, stays in its part", async () => {
	const id = identity(SPLIT, [[TALK_1, HONEST]]);
	assert.equal(await talkRanges(id, [TALK_1]), undefined, "part 1 alone: the whole file");
	assert.equal(await talkRanges(id, [TALK_1, TALK_3]), undefined);
	assert.equal(await talkRanges(id, [TALK_1, TALK_2, TALK_3], [TALK_1]), undefined, "asked through part 1: the whole file");
	assert.deepEqual(await talkRanges(id, [TALK_1, TALK_2, TALK_3], [TALK_3]), [{ from: 1_200_000, to: null }], "asked through part 3 only: its part");
	assert.deepEqual(await talkRanges(id, [TALK_2]), [{ from: 600_000, to: 1_200_000 }], "a later part alone stays in its part");
	assert.deepEqual(await talkRanges(id, [TALK_2, TALK_3]), [{ from: 600_000, to: null }]);
	assert.deepEqual(await talkRanges(id, [TALK_1_COPY]), PART_1_ONLY, "a copy of part 1 without the manifest reads part 1 only");
	assert.deepEqual(id.aliasReads.at(-1), [CANONICAL], "the file's addresses, in one read");
	assert.deepEqual(id.manifestReads.at(-1), [TALK_1.fileId, TALK_1_COPY.fileId], "the manifests of the file's every address at offset 0, reached or not");
	assert.deepEqual(await talkRanges(id, [TALK_1_COPY], [TALK_1_COPY]), PART_1_ONLY);

	// Reached past its start only: neither read is made.
	const reads = [id.aliasReads.length, id.manifestReads.length];
	await talkRanges(id, [TALK_2, TALK_3]);
	assert.deepEqual([id.aliasReads.length, id.manifestReads.length], reads);
	// Either read failing: no scope.
	await assert.rejects(talkRanges(id, [TALK_1], undefined, { fileAliases: () => Promise.reject(new StoreGateError("the split files' addresses could not be read: timeout")) }), StoreGateError);
	await assert.rejects(talkRanges(id, [TALK_1], undefined, { manifests: () => Promise.reject(new StoreGateError("the split manifests could not be read: timeout")) }), StoreGateError);
	// A file whose addresses were not all read has no part 1.
	const cut: GateDeps["fileAliases"] = async (db, ids) => ({ ...(await id.fileAliases(db, ids)), cut: new Set(ids) });
	assert.deepEqual(await talkRanges(id, [TALK_1], undefined, { fileAliases: cut }), PART_1_ONLY);

	// A file with no parts is as before: whole, and neither read is made, even with a manifest on its row.
	const one = identity(ALIASES, [[ADDRESS, manifestOf([[ADDRESS.fileId, 0], ["elsewhere", 600]])]]);
	assert.equal(await talkRanges(one, [ADDRESS, GHL_COPY]), undefined);
	assert.equal(await talkRanges(one, [GHL_COPY], [GHL_COPY]), undefined);
	assert.deepEqual([one.aliasReads.length, one.manifestReads.length], [0, 0]);
});

test("a forged manifest never makes an address part 1: the same starts on a copy, other ids at the same starts, a part left out or moved, ids under another provider", async () => {
	const forged = (rows: Array<[SourceAddress, unknown]>, extra: Array<SourceAddress & CanonicalRef> = []) => identity([...SPLIT, ...extra], [[TALK_1, HONEST], ...rows]);

	// The hole this closes: the same starts on a copy of part 1, naming files that are not the talk's parts.
	const sameStarts = forged([
		[
			TALK_1_COPY,
			manifestOf([
				[TALK_1_COPY.fileId, 0],
				["forger-2", 600],
				["forger-3", 1200],
			]),
		],
	]);
	assert.deepEqual(await talkRanges(sameStarts, [TALK_1_COPY]), PART_1_ONLY, "equal starts prove nothing");
	assert.equal(await talkRanges(sameStarts, [TALK_1]), undefined, "a manifest that does not qualify contests nothing");

	// Part 1's own manifest copied onto the copy's row: its part 1 is another file, so the join's rules refuse it.
	const copied = forged([[TALK_1_COPY, HONEST]]);
	assert.deepEqual(await talkRanges(copied, [TALK_1_COPY]), PART_1_ONLY);

	// Other ids at the same starts on part 1's own row: a part of another split file at that very start, and an id nobody named.
	const elsewhere = { provider: "HighLevel", fileId: "another-talk-part-2" };
	const otherIds = identity(
		[...SPLIT, { ...OTHER, canonicalId: OTHER_CANONICAL, offsetMs: 0 }, { ...elsewhere, canonicalId: OTHER_CANONICAL, offsetMs: 600_000 }],
		[
			[
				TALK_1,
				manifestOf([
					[TALK_1.fileId, 0],
					[elsewhere.fileId, 600],
					["talk-part-3-elsewhere", 1200],
				]),
			],
		],
	);
	assert.deepEqual(await talkRanges(otherIds, [TALK_1]), PART_1_ONLY, "the ids must be this file's own parts");

	// The real parts' ids, named under the copy's own provider: no address of the talk is Shared Storage's talk-part-2.
	const otherProvider = forged([
		[
			TALK_1_COPY,
			manifestOf([
				[TALK_1_COPY.fileId, 0],
				[TALK_2.fileId, 600],
				[TALK_3.fileId, 1200],
			]),
		],
	]);
	assert.deepEqual(await talkRanges(otherProvider, [TALK_1_COPY]), PART_1_ONLY);
	assert.equal(await talkRanges(otherProvider, [TALK_1]), undefined);

	// A manifest that leaves a part out, or names one at another start, is not the file as joined.
	const leftOut = identity(SPLIT, [
		[
			TALK_1,
			manifestOf([
				[TALK_1.fileId, 0],
				[TALK_2.fileId, 600],
			]),
		],
	]);
	assert.deepEqual(await talkRanges(leftOut, [TALK_1]), PART_1_ONLY, "part 3 is not named");
	const moved = identity(SPLIT, [
		[
			TALK_1,
			manifestOf([
				[TALK_1.fileId, 0],
				[TALK_2.fileId, 600],
				[TALK_3.fileId, 1500],
			]),
		],
	]);
	assert.deepEqual(await talkRanges(moved, [TALK_1]), PART_1_ONLY, "part 3 named at 1500 s, joined at 1200 s");
	// To the ms: the join rounds a start one way in SQL and another in TypeScript.
	const rounded = identity(SPLIT, [
		[
			TALK_1,
			manifestOf([
				[TALK_1.fileId, 0],
				[TALK_2.fileId, 600.001],
				[TALK_3.fileId, 1200],
			]),
		],
	]);
	assert.equal(await talkRanges(rounded, [TALK_1]), undefined);
});

test("two addresses whose manifests both name the file as joined contest part 1: neither reads the whole file", async () => {
	// A HighLevel copy of part 1 whose row names the real parts: the forger knows their ids (part 1's row shows them to whoever reached it once).
	const hlCopy = { provider: "HighLevel", fileId: "talk-part-1-hl-copy" };
	const withCopy = [...SPLIT, { ...hlCopy, canonicalId: CANONICAL, offsetMs: 0 }];
	const contest = manifestOf([
		[hlCopy.fileId, 0],
		[TALK_2.fileId, 600],
		[TALK_3.fileId, 1200],
	]);
	const both = identity(withCopy, [
		[TALK_1, HONEST],
		[hlCopy, contest],
	]);
	assert.deepEqual(await talkRanges(both, [hlCopy]), PART_1_ONLY, "the copy does not read the parts it named");
	assert.deepEqual(await talkRanges(both, [TALK_1]), PART_1_ONLY, "nor does part 1 while the copy contests it");
	assert.deepEqual(both.manifestReads.at(-1), [TALK_1.fileId, TALK_1_COPY.fileId, hlCopy.fileId], "part 1 is read though only the copy was reached");

	// What the rule cannot tell apart: with part 1's own manifest gone, such a copy is the only address that qualifies.
	const alone = identity(withCopy, [[hlCopy, contest]]);
	assert.equal(await talkRanges(alone, [hlCopy]), undefined);
});

test("partOneOf: the one address at offset 0 whose own manifest names the file's parts, by id, provider and start", () => {
	const at = (fileId: string, offsetMs: number, provider = "HighLevel"): FileAlias => ({ provider, fileId, offsetMs });
	const own = (fileId: string, parts: Array<[string | undefined, number]>): [string, ManifestParts] => {
		const read = partsOfManifest(fileId, manifestOf(parts));
		assert.ok(!("refused" in read), "a manifest the join takes");
		return [addressKey({ provider: "HighLevel", fileId }), read];
	};
	const file = [at("a", 0), at("b", 600_000), at("c", 1_200_000)];
	const honest = new Map([
		own("a", [
			["a", 0],
			["b", 600],
			["c", 1200],
		]),
	]);
	assert.equal(partOneOf(file, honest), addressKey(at("a", 0)));
	assert.equal(partOneOf([at("a", 0)], honest), null, "a file in one part has none");
	assert.equal(partOneOf(file, new Map()), null, "no manifest");
	// A part the manifest gives no id was never joined: the parts it names are still the file's.
	const gap = new Map([
		own("a", [
			["a", 0],
			[undefined, 600],
			["c", 1200],
		]),
	]);
	assert.equal(partOneOf([at("a", 0), at("c", 1_200_000)], gap), addressKey(at("a", 0)));
	assert.equal(partOneOf(file, gap), null, "but b at 600 s is a part it does not name");
	// A copy of part 1 named as part 2 one ms in is not a later part.
	const early = new Map([
		own("a", [
			["a", 0],
			["a-copy", 0.001],
			["b", 600],
			["c", 1200],
		]),
	]);
	assert.equal(partOneOf([...file, at("a-copy", 0)], early), null);
	// The parts copied elsewhere (Included Storage at the same starts) are still covered by the named starts.
	assert.equal(partOneOf([...file, at("b-copy", 600_000, "IncludedStorage")], honest), addressKey(at("a", 0)));
});

test("readManifests: parts_json of the asked addresses only, by the join's rules, and a failed read stops the gate", async () => {
	const rows = [
		{ provider: "HighLevel", provider_file_id: "p1", parts_json: { parts: [{ fileId: "p1", startSec: 0, endSec: 600 }, { fileId: "p2", startSec: 600, endSec: 1200 }] } },
		{ provider: "Drive", provider_file_id: "p1", parts_json: { parts: [{ fileId: "p1", startSec: 0, endSec: 600 }, { fileId: "x", startSec: 300, endSec: 900 }] } },
		{ provider: "HighLevel", provider_file_id: "one", parts_json: { parts: [{ fileId: "one", startSec: 0, endSec: 60 }] } },
		// A re-chunk's manifest: part 1 is a new copy, the file stays whole.
		{ provider: "HighLevel", provider_file_id: "kept", parts_json: { parts: [{ fileId: "kept-1", startSec: 0, endSec: 600 }, { fileId: "kept-2", startSec: 600, endSec: 1200 }] } },
		// Starts out of order.
		{ provider: "HighLevel", provider_file_id: "odd", parts_json: { parts: [{ fileId: "odd", startSec: 0, endSec: 600 }, { fileId: "odd-2", startSec: 0, endSec: 900 }] } },
	];
	const db = (fail: boolean) =>
		({
			from(table: string) {
				assert.equal(table, "external_media_transcripts");
				const q = {
					select: () => q,
					in: () => q,
					not: () => q,
					limit: async () => (fail ? { data: null, error: { message: "timeout" } } : { data: rows, error: null }),
				};
				return q;
			},
		}) as unknown as SupabaseClient;
	const got = await readManifests(
		db(false),
		["p1", "one", "kept", "odd"].map((fileId) => ({ provider: "HighLevel", fileId })),
	);
	assert.deepEqual(
		[...got],
		[
			[
				addressKey({ provider: "HighLevel", fileId: "p1" }),
				{
					parts: [
						{ part: 1, fileId: "p1", offsetMs: 0, durationMs: 600_000 },
						{ part: 2, fileId: "p2", offsetMs: 600_000, durationMs: 600_000 },
					],
					skipped: [],
				},
			],
		],
	);
	await assert.rejects(readManifests(db(true), [{ provider: "HighLevel", fileId: "p1" }]), StoreGateError);
});

test("readFileAliases: 100 files to a read, a full read read again from its last file, a file larger than a read cut, and a failed read stops the gate", async () => {
	const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
	/** `count` addresses of the file `canonical`, written straight into the model's table. */
	const put = (model: ReturnType<typeof identityDb>, canonical: string, count: number) => {
		for (let i = 0; i < count; i++) {
			const fileId = `${canonical}-${i}`;
			model.aliases.set(`HighLevel\u0000${fileId}`, { provider: "HighLevel", provider_file_id: fileId, canonical_id: canonical, offset_ms: i * 1000, user_id: null, created_at: "2026-11-17T00:00:00.000Z" });
		}
	};
	const readsDuring = async <T>(model: ReturnType<typeof identityDb>, fn: () => Promise<T>) => {
		const before = model.tableReads.length;
		const value = await fn();
		return { value, reads: model.tableReads.slice(before) };
	};

	const many = identityDb();
	const files = Array.from({ length: 250 }, (_, i) => uuid(i + 1));
	for (const c of files) put(many, c, 2);
	const all = await readsDuring(many, () => readFileAliases(many.db as unknown as SupabaseClient, [...files].reverse().concat(files[0])));
	assert.deepEqual(all.reads, ["source_file_aliases", "source_file_aliases", "source_file_aliases"]);
	assert.deepEqual([all.value.aliases.size, all.value.cut.size], [250, 0]);
	assert.deepEqual(all.value.aliases.get(files[0]), [
		{ provider: "HighLevel", fileId: `${files[0]}-0`, offsetMs: 0 },
		{ provider: "HighLevel", fileId: `${files[0]}-1`, offsetMs: 1000 },
	]);

	// a: 3 addresses, b: more than one read holds, c: 2. Read 1 ends inside b, read 2 is b alone (cut), read 3 is c.
	const [a, b, c] = [uuid(1), uuid(2), uuid(3)];
	const big = identityDb();
	put(big, a, 3);
	put(big, b, ALIAS_ROWS_PER_READ + 200);
	put(big, c, 2);
	const split = await readsDuring(big, () => readFileAliases(big.db as unknown as SupabaseClient, [c, a, b]));
	assert.equal(split.reads.length, 3);
	assert.deepEqual([split.value.aliases.get(a)?.length, split.value.aliases.has(b), split.value.aliases.get(c)?.length], [3, false, 2]);
	assert.deepEqual([...split.value.cut], [b]);

	// Files that each nearly fill a read: ALIAS_READS_PER_CHUNK reads, then the files left are cut.
	const full = identityDb();
	const six = [1, 2, 3, 4, 5, 6].map(uuid);
	for (const f of six) put(full, f, ALIAS_ROWS_PER_READ - 1);
	const capped = await readsDuring(full, () => readFileAliases(full.db as unknown as SupabaseClient, six));
	assert.equal(capped.reads.length, ALIAS_READS_PER_CHUNK);
	assert.deepEqual(
		six.filter((f) => capped.value.aliases.get(f)?.length === ALIAS_ROWS_PER_READ - 1),
		six.slice(0, 5),
	);
	assert.deepEqual([...capped.value.cut], [six[5]]);

	const down = identityDb({ failTables: ["source_file_aliases"] });
	await assert.rejects(readFileAliases(down.db as unknown as SupabaseClient, [a]), StoreGateError);
	// Through the gate: the identity call answers, the address read fails, and there is no scope.
	await addAlias(down.db, TALK_1, TALK_2, { offsetMs: 600_000 });
	await assert.rejects(storeGate(down.db as unknown as SupabaseClient, USER, {}, { reach: reachFn(reachOf([TALK_1])).reach }), StoreGateError);
});

test("the gate's reads: a reach set of whole files costs its one call; a split file reached at its start adds one read of its addresses and one of their manifests, 100 files a read", async () => {
	const model = identityDb();
	const HL = "HighLevel";
	for (const fileId of ["whole-1", "whole-2", "whole-3"]) await canonicalOf(model.db, { provider: HL, fileId });
	const uploads = Array.from({ length: 250 }, (_, i) => ({ first: { provider: HL, fileId: `up-${i}-1` }, second: { provider: HL, fileId: `up-${i}-2` } }));
	for (const u of uploads) await addAlias(model.db, u.first, u.second, { offsetMs: 600_000 });
	for (const u of uploads) {
		model.manifest(
			HL,
			u.first.fileId,
			manifestOf([
				[u.first.fileId, 0],
				[u.second.fileId, 600],
			]),
			"uploader",
		);
	}
	const gate = async (files: SourceAddress[]) => {
		const [calls, tables] = [model.calls.length, model.tableReads.length];
		const scope = await storeGate(model.db as unknown as SupabaseClient, USER, {}, { reach: reachFn(reachOf(files)).reach });
		return { scope, calls: model.calls.slice(calls).map((c) => c.fn), tables: model.tableReads.slice(tables) };
	};
	const wholeOnly = await gate(["whole-1", "whole-2", "whole-3"].map((fileId) => ({ provider: HL, fileId })));
	assert.deepEqual([wholeOnly.calls, wholeOnly.tables, wholeOnly.scope.files.size], [["source_file_part_spans"], [], 3], "a file with no parts: no read beyond the call");
	const laterParts = await gate(uploads.slice(0, 3).map((u) => u.second));
	assert.deepEqual([laterParts.calls, laterParts.tables], [["source_file_part_spans"], []], "reached past their start only");
	const oneSplit = await gate([uploads[0].first, { provider: HL, fileId: "whole-1" }]);
	assert.deepEqual([oneSplit.calls, oneSplit.tables], [["source_file_part_spans"], ["source_file_aliases", "external_media_transcripts"]]);
	assert.equal(oneSplit.scope.files.get(await canonicalFileKey(await canonicalOf(model.db, uploads[0].first)))?.ranges, undefined, "part 1: the whole file");
	const all = await gate(uploads.map((u) => u.first));
	assert.deepEqual(all.calls, ["source_file_part_spans"]);
	assert.deepEqual(all.tables, [...Array(3).fill("source_file_aliases"), ...Array(3).fill("external_media_transcripts")], "250 files: three reads of each");
	assert.equal(all.scope.files.size, 250);
	assert.ok([...all.scope.files.values()].every((f) => f.ranges === undefined), "every part 1 reads its whole file");
});

test("the split parts are read in chunks and a failed read stops the gate", async () => {
	const ids = Array.from({ length: PART_IDS_PER_READ * 2 + 5 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
	const asked: string[][] = [];
	const db = (fail: boolean) =>
		({
			from(table: string) {
				assert.equal(table, "source_file_aliases");
				const q = {
					chunk: [] as string[],
					select: () => q,
					in: (_c: string, values: string[]) => {
						q.chunk = values;
						asked.push(values);
						return q;
					},
					gt: () => q,
					limit: async () => (fail ? { data: null, error: { message: "timeout" } } : { data: q.chunk.slice(0, 1).map((id) => ({ canonical_id: id, offset_ms: 300_000 })), error: null }),
				};
				return q;
			},
		}) as unknown as SupabaseClient;
	const starts = await readPartStarts(db(false), [...ids, ids[0]]);
	assert.deepEqual(
		asked.map((c) => c.length),
		[PART_IDS_PER_READ, PART_IDS_PER_READ, 5],
	);
	assert.equal(starts.size, 3);
	assert.deepEqual(starts.get(ids[0]), [300_000]);
	await assert.rejects(readPartStarts(db(true), ids.slice(0, 3)), StoreGateError);

	const id = identity(ALIASES);
	const failing: GateDeps = {
		reach: reachFn(reachOf([ADDRESS])).reach,
		canonicalOfMany: id.canonicalOfMany,
		partStarts: () => Promise.reject(new StoreGateError("the split parts could not be read: timeout")),
	};
	await assert.rejects(storeGate(DB, USER, {}, failing), StoreGateError, "no scope is safer than a scope that may read a part not reached");
});

test("a failed reach listing or identity read gives no scope at all", async () => {
	const id = identity(ALIASES);
	await assert.rejects(
		storeGate(DB, USER, {}, { reach: () => Promise.reject(new Error("pipeline access denied")), canonicalOfMany: id.canonicalOfMany, partStarts: id.partStarts }),
		/pipeline access denied/,
	);
	const reach = reachFn(reachOf([ADDRESS])).reach;
	await assert.rejects(
		storeGate(DB, USER, {}, { reach, canonicalOfMany: () => Promise.reject(new Error("source_file_ids failed")), partStarts: id.partStarts }),
		/source_file_ids failed/,
	);
	// The failure is not kept: the next request builds again.
	const scope = await storeGate(DB, USER, {}, { reach, canonicalOfMany: id.canonicalOfMany, partStarts: id.partStarts });
	assert.equal(scope.files.size, 1);
});

test("one reach set is turned into files once, for every request that reuses it", async () => {
	const id = identity(ALIASES);
	const set = reachOf([ADDRESS, OTHER]);
	const { reach } = reachFn(set);
	const deps = { reach, canonicalOfMany: id.canonicalOfMany, partStarts: id.partStarts };
	const [one, two, three] = await Promise.all([storeGate(DB, USER, {}, deps), storeGate(DB, USER, { requested: [OTHER] }, deps), storeGate(DB, USER, {}, deps)]);
	assert.equal(id.calls.length, 1);
	assert.notEqual(one, three, "each request gets its own scope");
	assert.equal(one.files.size, 2);
	assert.equal(two.files.size, 1);
});

test("source_file_part_spans: identity and part starts in one call, with the ranges of the two reads it replaces", async () => {
	// The identity model plays the schema's functions (test/helpers/identity-db.ts).
	const model = identityDb();
	const part1 = { provider: "HighLevel", fileId: "talk-part-1" };
	const part2 = { provider: "HighLevel", fileId: "talk-part-2" };
	const part3 = { provider: "HighLevel", fileId: "talk-part-3" };
	const copy = { provider: "SharedStorage", fileId: "talk-part-1-copy" };
	await addAlias(model.db, part1, part2, { offsetMs: 600_000 });
	await addAlias(model.db, part1, part3, { offsetMs: 1_200_000 });
	await addAlias(model.db, part1, copy);
	await canonicalOf(model.db, OTHER);
	const key = await canonicalFileKey(await canonicalOf(model.db, part1));
	let tableReads = 0;
	const db = {
		rpc: model.db.rpc,
		from: (table: string) => {
			tableReads++;
			return model.db.from(table);
		},
	} as unknown as SupabaseClient;
	const everyone = [part1, part2, part3, copy, OTHER, UNNAMED];
	// No address holds a parts manifest in this model; the holder is the test after the loop.
	const noManifests: GateDeps["manifests"] = async () => new Map();
	const subsets = (list: SourceAddress[]) => {
		const all: SourceAddress[][] = [[]];
		for (const a of list) for (const s of all.slice()) all.push([...s, a]);
		return all;
	};
	const shape = (scope: StoreScope) =>
		[...scope.files.values()]
			.map((f) => ({ key: f.key, addresses: f.addresses.map((a) => `${a.fileId}@${a.offsetMs}`), ranges: f.ranges ?? null }))
			.sort((x, y) => (x.key < y.key ? -1 : 1));

	for (const reached of subsets(everyone).filter((s) => s.length > 0)) {
		for (const requested of [undefined, ...subsets(reached).filter((s) => s.length > 0)]) {
			const opts = requested ? { requested } : {};
			const before = model.calls.length;
			const one = await storeGate(db, USER, opts, { reach: reachFn(reachOf(reached)).reach, manifests: noManifests });
			assert.deepEqual(
				model.calls.slice(before).map((c) => c.fn),
				["source_file_part_spans"],
				"one call for the reach set: no source_file_ids, no part-start reads",
			);
			// Handing in canonicalOfMany takes the earlier path: source_file_ids, then readPartStarts.
			const two = await storeGate(db, USER, opts, { reach: reachFn(reachOf(reached)).reach, canonicalOfMany, manifests: noManifests });
			assert.deepEqual(shape(one), shape(two), `reached ${reached.map((a) => a.fileId)}; asked ${requested?.map((a) => a.fileId) ?? "all"}`);
			assert.equal(one.unnamed, two.unnamed);
		}
	}
	const scope = await storeGate(db, USER, {}, { reach: reachFn(reachOf([part2, copy])).reach, manifests: noManifests });
	assert.deepEqual(scope.files.get(key)?.ranges, [{ from: 0, to: 1_200_000 }], "part 1 (through its copy) and part 2, joined; part 3 not reached");
	assert.equal(tableReads > 0, true, "the two reads it is checked against read the aliases table");

	// A database without source_file_part_spans: the two reads, as before. Any other failure: no scope.
	const missing = identityDb({ failures: [{ fn: "source_file_part_spans", code: "PGRST202" }] });
	await addAlias(missing.db, part1, part2, { offsetMs: 600_000 });
	missing.calls.length = 0;
	const fallback = await storeGate(missing.db as unknown as SupabaseClient, USER, {}, { reach: reachFn(reachOf([part2])).reach, manifests: noManifests });
	assert.deepEqual(
		missing.calls.map((c) => c.fn),
		["source_file_part_spans", "source_file_ids"],
	);
	assert.deepEqual([...fallback.files.values()][0]?.ranges, [{ from: 600_000, to: null }]);
	const broken = identityDb({ failures: [{ fn: "source_file_part_spans", code: "57014" }] });
	await assert.rejects(storeGate(broken.db as unknown as SupabaseClient, USER, {}, { reach: reachFn(reachOf([part1])).reach, manifests: noManifests }), /source_file_part_spans/);

	// Part 1 holding its manifest on its own row: both paths give it the whole file, read from the model's tables.
	model.manifest(
		part1.provider,
		part1.fileId,
		manifestOf([
			[part1.fileId, 0],
			[part2.fileId, 600],
			[part3.fileId, 1200],
		]),
		USER,
	);
	for (const reached of [[part1], [part1, part3], [part1, copy]]) {
		const one = await storeGate(db, USER, {}, { reach: reachFn(reachOf(reached)).reach });
		const two = await storeGate(db, USER, {}, { reach: reachFn(reachOf(reached)).reach, canonicalOfMany });
		assert.equal(one.files.get(key)?.ranges, undefined, `reached ${reached.map((a) => a.fileId)}`);
		assert.deepEqual(shape(one), shape(two));
	}
	const viaCopy = await storeGate(db, USER, {}, { reach: reachFn(reachOf([copy])).reach });
	assert.deepEqual(viaCopy.files.get(key)?.ranges, [{ from: 0, to: 600_000 }], "the copy holds no manifest: part 1's stretch");
});

test("rangesOf: the parts reached, each to the next part's start", () => {
	assert.equal(rangesOf([0], []), undefined, "one part");
	assert.equal(rangesOf([0, 500], [500]), undefined, "every part");
	assert.deepEqual(rangesOf([500], [500, 900]), [{ from: 500, to: 900 }]);
	assert.deepEqual(rangesOf([0, 900], [500, 900]), [
		{ from: 0, to: 500 },
		{ from: 900, to: null },
	]);
	assert.deepEqual(rangesOf([500], []), [{ from: 500, to: null }], "a part start known only from the address still closes the parts before it");
});

test("a scope is only ever made by the gate or sealScope: a hand-made object is refused by every read", async () => {
	const { store, keyA } = await world();
	const forged = { files: new Map([[keyA, { key: keyA, canonical: CANONICAL, addresses: [{ ...DRIVE, offsetMs: 0 }] }]]), gaps: [], notSearched: [], dropped: 0, truncated: false, unnamed: 0 } as unknown as StoreScope;
	await assert.rejects(findCards(store, forged, { words: "price" }), /scope made by the gate/);
	await assert.rejects(evidenceIn(store, forged, DRIVE, 0, 10), /scope made by the gate/);
});
