/**
 * A forged parts manifest. A manifest names its parts as a browser reported them,
 * so before any join the account that wrote it must be known to hold every
 * part (lib/source/identity-write.ts provePartsHeld): a path under its own
 * prefix, or a media id its own My Files index (provider_file_index) lists
 * inside its own folder, or a walk of its own folder lists now. Parts in a
 * HighLevel location of the author's own:
 * test/source-split-parts-own-location.test.ts; rows of another account's
 * folder filed under the author's id, and the walk's own answer:
 * test/source-split-parts-reach.test.ts.
 *
 *   - provePartsHeld: which index rows, paths and providers prove a part;
 *     the walk; reads of at most 100 ids; a read that fails.
 *   - identitySplitParts: an honest manifest joins with its writer as owner;
 *     another account's file, or a mix of own and foreign parts, refuses the
 *     whole manifest in one line that names no file.
 *   - The store gate: a forger's manifest never opens the victim's part; the
 *     alias the hook made before did, the report lists it, and splitting it
 *     off closes the gate.
 *   - scripts/join-split-parts.ts: the proof before the join, the ledger, a
 *     part joined from a manifest changed after the proof split off again.
 *   - scripts/split-parts-proof-report.ts: the joins no manifest proves, and
 *     its read-only SQL (run in PGlite against the same rows when written).
 *   - The two save routes: only the account that claimed a file's row writes
 *     its own upload's manifest.
 *
 *   pnpm exec tsx --test test/source-split-parts-proof.test.ts
 */

// First: it names the shared location (GHL_SHARED_LOCATION_ID) before the report script reads it into its SQL.
import "./helpers/shared-location";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ReachableSet } from "../lib/media/search/reachable";
import { type ReachableKey, reachableKeyOf } from "../lib/media/search/types";
import { addAlias, addressKey, canonicalOf, joinSplitParts, type SourceAddress, unmerge } from "../lib/source/identity";
import { identitySplitParts, provePartsHeld, unprovenNote } from "../lib/source/identity-write";
import { manifestOfFile } from "../lib/source/part-time";
import { type GateDeps, storeGate } from "../lib/source/store/gate";
import { canonicalFileKey } from "../lib/source/store/records/ids";
import { type AliasRow, fileState, joinedUnproven, ledgerDone, type ManifestRow, proveManifest, selectForJoin } from "../scripts/join-split-parts";
import { listedParts, UNPROVEN_JOINS_SQL, unprovenJoins } from "../scripts/split-parts-proof-report";
import { identityDb, SHARED_LOCATION } from "./helpers/identity-db";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const HL = "HighLevel";
const hl = (fileId: string): SourceAddress => ({ provider: HL, fileId });
/** The uploader, a forger, and the account whose file the forger names. */
const U = "11111111-2222-4333-8444-555555555555";
const F = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const V = "99999999-8888-4777-8666-555555555555";
const FLAG = "SOURCE_IDENTITY_WRITE";
/** No live lookup: no walk, and HighLevel never asked about an own location (our listing of it is still read). */
const noWalk = { walk: null, ownLocations: { ask: null } };

/** A manifest as the upload saves it (lib/upload/chunked.ts): keyframe starts, 180 s of overlap. */
function manifestOf(ids: Array<string | undefined>, starts: number[]) {
	return {
		version: 1,
		totalDurationSec: starts[starts.length - 1] + 1200,
		parts: ids.map((fileId, i) => ({
			...(fileId === undefined ? {} : { fileId }),
			url: `https://media.example/${fileId ?? "none"}`,
			startSec: starts[i],
			endSec: (starts[i + 1] ?? starts[i] + 1020) + 180,
			overlapSec: i === 0 ? 0 : 180,
			durationSec: (starts[i + 1] ?? starts[i] + 1020) + 180 - starts[i],
		})),
	};
}

/** Run with SOURCE_IDENTITY_WRITE on, quietly: what `fn` returns, and the console.warn lines it wrote. */
async function onQuietly<T>(fn: () => Promise<T>): Promise<{ result: T; warned: string[] }> {
	const before = process.env[FLAG];
	const original = console.warn;
	const warned: string[] = [];
	process.env[FLAG] = "1";
	console.warn = (...args: unknown[]) => {
		warned.push(args.map(String).join(" "));
	};
	try {
		return { result: await fn(), warned };
	} finally {
		console.warn = original;
		if (before === undefined) delete process.env[FLAG];
		else process.env[FLAG] = before;
	}
}

/** A reach listing that reaches `files`, as listReachableKeys makes one. */
function reaching(files: SourceAddress[]): NonNullable<GateDeps["reach"]> {
	const keys = new Map<string, ReachableKey>();
	const names: ReachableSet["names"] = new Map();
	for (const f of files) {
		const key = reachableKeyOf(f.provider, f.fileId);
		keys.set(key, { provider: f.provider, fileId: f.fileId, sourceId: "src", via: "myfiles" });
		names.set(key, { name: f.fileId, sourceId: "src" });
	}
	const set: ReachableSet = { keys, providers: files.map((f) => f.provider), fileIds: files.map((f) => f.fileId), truncated: false, names };
	return async () => set;
}

type Model = ReturnType<typeof identityDb>;
const aliasOf = (model: Model, a: SourceAddress) => model.aliases.get(addressKey(a));
const held = (proof: { held: Map<number, string> }) => Object.fromEntries(proof.held);

test("provePartsHeld: the author's own live My Files rows and own paths prove a part, nothing else does", async () => {
	const model = identityDb();
	model.hold(U, ["mine", "both"]);
	model.hold(V, ["theirs", "both"]);
	model.hold(U, ["gone"], { gone: true });
	model.hold(U, ["folder"], { type: "folder" });
	model.hold(U, ["elsewhere"], { location: "another-location" });
	model.hold(U, ["selected"], { provider: "HighLevel" }); // a pipeline selection writes these: the browser's word
	const proof = await provePartsHeld(
		model.db,
		U,
		[
			{ part: 1, provider: "SharedStorage", fileId: "mine" },
			{ part: 2, provider: "HighLevel", fileId: "both" },
			{ part: 3, provider: "HighLevel", fileId: "theirs" },
			{ part: 4, provider: "HighLevel", fileId: "gone" },
			{ part: 5, provider: "HighLevel", fileId: "folder" },
			{ part: 6, provider: "HighLevel", fileId: "elsewhere" },
			{ part: 7, provider: "HighLevel", fileId: "selected" },
			{ part: 8, provider: "GoogleDrive", fileId: "mine" },
			{ part: 9, provider: "IncludedStorage", fileId: `${U}/included/talk.mp4` },
			{ part: 10, provider: "SharedStorage", fileId: `${U}/my-files/talk.mp4` },
			{ part: 11, provider: "SharedStorage", fileId: `trial-outputs/${U}/talk.mp4` },
			{ part: 12, provider: "IncludedStorage", fileId: `${V}/included/talk.mp4` },
			{ part: 13, provider: "IncludedStorage", fileId: `${U}/included/../${V}/included/talk.mp4` },
			{ part: 14, provider: "SharedStorage", fileId: `${U}/included/talk.mp4` },
			{ part: 15, provider: "HighLevel", fileId: `${U}/my-files/talk.mp4` },
			{ part: 16, provider: "IncludedStorage", fileId: "talk.mp4" },
			{ part: 17, provider: "SharedStorage", fileId: `${U}/my-files//talk.mp4` },
		],
		noWalk,
	);
	// Included Storage is gone: its path proves nothing now.
	assert.deepEqual(held(proof), { 1: "index", 2: "index", 10: "path", 11: "path" });
	assert.deepEqual(proof.unproven, [
		{ part: 3, why: "not listed" },
		{ part: 4, why: "not listed" },
		{ part: 5, why: "not listed" },
		{ part: 6, why: "not listed" },
		{ part: 7, why: "not listed" },
		{ part: 8, why: "provider" },
		{ part: 9, why: "path" },
		{ part: 12, why: "path" },
		{ part: 13, why: "path" },
		{ part: 14, why: "path" },
		{ part: 15, why: "path" },
		{ part: 16, why: "provider" },
		{ part: 17, why: "path" },
	]);
	assert.deepEqual(
		model.tableReads,
		["provider_file_index", "users", "ghl_connection_users"],
		"one read for the media ids, one for the author's own folders (their rows sit in their root), one for their HighLevel connections (a HighLevel part the index does not list), none for paths",
	);
	assert.deepEqual(model.calls, []);

	// The same ids prove for the account whose index lists them, and only for it.
	const theirs = await provePartsHeld(model.db, V, [{ part: 1, provider: HL, fileId: "theirs" }, { part: 2, provider: HL, fileId: "mine" }], noWalk);
	assert.deepEqual([held(theirs), theirs.unproven], [{ 1: "index" }, [{ part: 2, why: "not listed" }]]);

	// No author: nothing read, nothing proven.
	const before = model.tableReads.length;
	for (const author of [null, undefined, "", "  "]) {
		const none = await provePartsHeld(model.db, author, [{ part: 1, provider: HL, fileId: "mine" }, { part: 2, provider: "IncludedStorage", fileId: `${U}/included/talk.mp4` }], noWalk);
		assert.deepEqual(none.unproven, [
			{ part: 1, why: "no author" },
			{ part: 2, why: "no author" },
		]);
	}
	assert.equal(model.tableReads.length, before);

	// The walk: asked once, for the author, only when the index misses a part; one that fails proves nothing.
	const asked: string[] = [];
	const walk = async (user: string) => {
		asked.push(user);
		return new Set(["fresh"]);
	};
	const fresh = await provePartsHeld(model.db, U, [{ part: 1, provider: HL, fileId: "mine" }, { part: 2, provider: HL, fileId: "fresh" }, { part: 3, provider: HL, fileId: "theirs" }], { walk });
	assert.deepEqual([held(fresh), fresh.unproven, asked], [{ 1: "index", 2: "walk" }, [{ part: 3, why: "not listed" }], [U]]);
	asked.length = 0;
	await provePartsHeld(model.db, U, [{ part: 1, provider: HL, fileId: "mine" }, { part: 2, provider: "IncludedStorage", fileId: `${V}/included/x.mp4` }], { walk });
	assert.deepEqual(asked, [], "no walk when the index lists every media id");
	const failed = await provePartsHeld(model.db, U, [{ part: 1, provider: HL, fileId: "fresh" }], {
		walk: async () => {
			throw new Error("HighLevel is rate limiting");
		},
	});
	assert.deepEqual(failed.unproven, [{ part: 1, why: "not listed" }]);

	// At most 100 ids a read; a read that fails throws rather than proving or refusing.
	const many = identityDb();
	const ids = Array.from({ length: 250 }, (_, i) => `id-${i}`);
	many.hold(U, ids);
	const all = await provePartsHeld(many.db, U, ids.map((fileId, i) => ({ part: i + 1, provider: HL, fileId })), noWalk);
	assert.deepEqual([all.unproven.length, all.held.size, many.tableReads], [0, 250, ["provider_file_index", "provider_file_index", "provider_file_index", "users"]]);
	const down = identityDb({ failTables: ["provider_file_index"] });
	await assert.rejects(provePartsHeld(down.db, U, [{ part: 1, provider: HL, fileId: "mine" }], noWalk), /the file index could not be read/);

	// The line a refusal is logged with: places and reasons, never an id.
	assert.equal(
		unprovenNote(proof, 17),
		"13 of 17 parts are not a file this account is known to hold (part 3: not listed among its files; part 4: not listed among its files; part 5: not listed among its files; part 6: not listed among its files; part 7: not listed among its files; part 8: in storage no file index of ours lists; part 9: a path outside this account's own storage; part 12: a path outside this account's own storage; part 13: a path outside this account's own storage; part 14: a path outside this account's own storage; part 15: a path outside this account's own storage; part 16: in storage no file index of ours lists; part 17: a path outside this account's own storage)",
	);
});

test("an honest manifest joins with its writer as owner; another account's file, or own and foreign parts mixed, refuses it whole in a line naming no file", async () => {
	// Honest: an upload link into the shared folder names its files HighLevel; the app's own uploads, SharedStorage.
	for (const provider of [HL, "SharedStorage"]) {
		const model = identityDb();
		const manifest = manifestOf(["own-1", "own-2", "own-3"], [0, 600, 1200]);
		model.manifest(provider, "own-1", manifest, U);
		model.hold(U, ["own-1", "own-2", "own-3"]);
		const { result, warned } = await onQuietly(() => identitySplitParts(model.db, { provider, fileId: "own-1" }, manifest, { what: "split upload", userId: U }, noWalk));
		assert.deepEqual(warned, []);
		assert.deepEqual(result?.parts.map((p) => [p.part, p.outcome]), [
			[2, "joined"],
			[3, "joined"],
		]);
		assert.deepEqual(
			[...model.aliases.values()].filter((a) => a.offset_ms > 0).map((a) => [a.provider_file_id, a.offset_ms, a.user_id]),
			[
				["own-2", 600_000, U],
				["own-3", 1_200_000, U],
			],
		);
	}

	// Another account's file: nothing asked of the identity, nothing joined, one line with no id, name or account.
	const forged = identityDb();
	const named = manifestOf(["forger-clip", "victim-talk"], [0, 600]);
	forged.manifest(HL, "forger-clip", named, F);
	forged.hold(F, ["forger-clip"]);
	forged.hold(V, ["victim-talk"]);
	const refused = await onQuietly(() => identitySplitParts(forged.db, hl("forger-clip"), named, { what: "split upload", userId: F }, noWalk));
	assert.deepEqual(refused.result, { refused: "owner", parts: [] });
	assert.deepEqual([forged.calls, forged.aliases.size], [[], 0]);
	assert.deepEqual(refused.warned, [
		"[source-identity] split upload: the parts of a split upload (HighLevel) were not joined: 1 of 2 parts is not a file this account is known to hold (part 2: not listed among its files)",
	]);

	// Own parts and a foreign one: the whole manifest is refused, the own parts are not joined either.
	const mixed = identityDb();
	const both = manifestOf(["own-a", "own-b", "victim-c", "own-d"], [0, 600, 1200, 1800]);
	mixed.manifest(HL, "own-a", both, U);
	mixed.hold(U, ["own-a", "own-b", "own-d"]);
	mixed.hold(V, ["victim-c"]);
	const whole = await onQuietly(() => identitySplitParts(mixed.db, hl("own-a"), both, { what: "upload link", userId: U }, noWalk));
	assert.deepEqual(whole.result, { refused: "owner", parts: [] });
	assert.deepEqual([mixed.calls, mixed.aliases.size], [[], 0]);
	assert.match(whole.warned.join("\n"), /1 of 4 parts is not a file this account is known to hold \(part 3: not listed among its files\)$/);
	assert.doesNotMatch(whole.warned.join("\n"), /own-|victim|forger|[0-9a-f]{8}-[0-9a-f]{4}-/, "no file id, name or account");

	// Part 1 must be the writer's too: a manifest on a file the writer does not hold joins nothing.
	const notMine = identityDb();
	const onTheirs = manifestOf(["victim-1", "own-2"], [0, 600]);
	notMine.hold(U, ["own-2"]);
	notMine.hold(V, ["victim-1"]);
	const first = await onQuietly(() => identitySplitParts(notMine.db, hl("victim-1"), onTheirs, { what: "split upload", userId: U }, noWalk));
	assert.deepEqual([first.result, notMine.calls], [{ refused: "owner", parts: [] }, []]);
	assert.match(first.warned.join("\n"), /\(part 1: not listed among its files\)/);

	// A part uploaded a moment ago is not in the index yet: a walk of the writer's own folder lists it.
	const fresh = identityDb();
	const uploaded = manifestOf(["up-1", "up-2"], [0, 600]);
	fresh.manifest(HL, "up-1", uploaded, U);
	fresh.hold(U, ["up-1"]);
	const walked: string[] = [];
	const ok = await onQuietly(() =>
		identitySplitParts(fresh.db, hl("up-1"), uploaded, { what: "upload link", userId: U }, {
			walk: async (user) => {
				walked.push(user);
				return new Set(["up-2"]);
			},
		}),
	);
	assert.deepEqual([ok.result?.parts.map((p) => p.outcome), walked, aliasOf(fresh, hl("up-2"))?.user_id], [["joined"], [U], U]);

	// The walk a live save makes when none is handed in: the writer's own My Files, listed afresh.
	const src = read("lib/source/identity-write.ts");
	assert.match(src, /\{\s*walk: deps\.walk === undefined \? ownFilesWalk\(db\) : deps\.walk,/);
	assert.match(src, /await import\("@\/lib\/media\/access"\)/, "loaded only when a save needs it");
	assert.match(src, /ownSharedStorageListing\(db as unknown as SupabaseClient, userId, \{ fresh: true \}\)/);
	assert.doesNotMatch(src, /partOwner/, "no part joins without an owner any more");
});

test("the store gate never opens a part a forger's manifest named; the alias the hook made before did, the report lists it, and splitting it off closes it", async () => {
	const forged = manifestOf(["forger-clip", "victim-talk"], [0, 600]);

	// Now: the forger's manifest is refused, and the forger's scope holds the forger's own file alone.
	const model = identityDb();
	model.manifest(HL, "forger-clip", forged, F);
	model.hold(F, ["forger-clip"]);
	model.hold(V, ["victim-talk"]);
	await canonicalOf(model.db, hl("victim-talk")); // the victim's file, indexed on its own
	const { result } = await onQuietly(() => identitySplitParts(model.db, hl("forger-clip"), forged, { what: "split upload", userId: F }, noWalk));
	assert.deepEqual(result, { refused: "owner", parts: [] });
	const forgerKey = await canonicalFileKey(await canonicalOf(model.db, hl("forger-clip")));
	const victimKey = await canonicalFileKey(await canonicalOf(model.db, hl("victim-talk")));
	const scope = await storeGate(model.db as unknown as SupabaseClient, F, {}, { reach: reaching([hl("forger-clip")]) });
	assert.deepEqual([...scope.files.keys()], [forgerKey]);
	assert.deepEqual(scope.files.get(forgerKey)?.addresses.map((a) => `${a.fileId}@${a.offsetMs}`), ["forger-clip@0"]);
	assert.equal(scope.files.has(victimKey), false);

	// Before: the hook joined what the manifest named, and the manifest on the forger's file made the forger a
	// holder of the whole file, the victim's part from 600 s included.
	const before = identityDb();
	before.manifest(HL, "forger-clip", forged, F);
	before.hold(F, ["forger-clip"]);
	before.hold(V, ["victim-talk"]);
	await addAlias(before.db, hl("forger-clip"), hl("victim-talk"), { offsetMs: 600_000 });
	const joinedKey = await canonicalFileKey(await canonicalOf(before.db, hl("forger-clip")));
	assert.equal(joinedKey, await canonicalFileKey(await canonicalOf(before.db, hl("victim-talk"))), "one file");
	const open = await storeGate(before.db as unknown as SupabaseClient, F, {}, { reach: reaching([hl("forger-clip")]) });
	assert.equal(open.files.has(joinedKey), true);
	assert.equal(open.files.get(joinedKey)?.ranges, undefined, "the whole file: the gate trusts every alias");

	// The report lists that join; splitting it off (source_file_unmerge) closes the gate again.
	assert.deepEqual(
		(await unprovenJoins(before.db)).map((r) => [r.firstId, r.part, r.fileId, r.offsetMs, r.author, r.why]),
		[["forger-clip", 2, "victim-talk", 600_000, F, "not held"]],
	);
	await unmerge(before.db, hl("victim-talk"));
	const closed = await storeGate(before.db as unknown as SupabaseClient, F, {}, { reach: reaching([hl("forger-clip")]) });
	const splitKey = await canonicalFileKey(await canonicalOf(before.db, hl("victim-talk")));
	assert.notEqual(splitKey, joinedKey);
	assert.deepEqual([...closed.files.keys()], [joinedKey]);
	assert.deepEqual(closed.files.get(joinedKey)?.addresses.map((a) => `${a.fileId}@${a.offsetMs}`), ["forger-clip@0"]);
	assert.deepEqual(await unprovenJoins(before.db), []);
});

test("the join script proves each manifest against its author before the join, keeps unproven ones in its ledger, and splits off a part joined from a changed manifest", async () => {
	const model = identityDb();
	const rows: ManifestRow[] = [];
	const save = (id: string, fileId: string, raw: unknown, author: string | null) => {
		model.manifest(HL, fileId, raw, author);
		rows.push({ id, provider: HL, provider_file_id: fileId, created_by: author, parts_json: raw });
	};
	save("00000001", "a1", manifestOf(["a1", "a2", "a3"], [0, 600, 1200]), U); // honest
	save("00000002", "f1", manifestOf(["f1", "v2"], [0, 600]), F); // another account's file
	save("00000003", "m1", manifestOf(["m1", "m2", "v3"], [0, 600, 1200]), U); // own and foreign
	save("00000004", "n1", manifestOf(["n1", "n2"], [0, 600]), null); // never claimed
	model.hold(U, ["a1", "a2", "a3", "m1", "m2"]);
	model.hold(F, ["f1"]);
	model.hold(V, ["v2", "v3"]);
	const lookup = (provider: string, fileId: string): AliasRow | undefined => {
		const a = model.aliases.get(addressKey({ provider, fileId }));
		return a && { provider: a.provider, provider_file_id: a.provider_file_id, canonical_id: a.canonical_id, offset_ms: a.offset_ms, user_id: a.user_id };
	};
	const states = rows.map((row) => fileState(row, lookup));
	const proofs = [];
	for (const s of states) proofs.push(await proveManifest(model.db, s));
	assert.deepEqual(
		proofs.map((p) => p.unproven),
		[
			[],
			[{ part: 2, why: "not listed" }],
			[{ part: 3, why: "not listed" }],
			[
				{ part: 1, why: "no author" },
				{ part: 2, why: "no author" },
			],
		],
	);
	assert.deepEqual(model.calls, [], "the proof asks no identity function");
	assert.deepEqual(
		model.tableReads,
		["provider_file_index", "users", "provider_file_index", "users", "ghl_connection_users", "provider_file_index", "users", "ghl_connection_users"],
		"our own indexes alone: My Files and the author's own folders once a manifest with an author, and the author's HighLevel connections when a part is not in it",
	);

	// An unproven file counts as done in the ledger until --retry, so it does not take the limit every run.
	const done = ledgerDone([JSON.stringify({ provider: HL, fileId: "f1", outcome: "unproven", unproven: proofs[1].unproven })]);
	assert.deepEqual([...done], [addressKey(hl("f1"))]);
	assert.deepEqual(
		selectForJoin(states, { limit: 50, done }).map((s) => s.row.provider_file_id),
		["a1", "m1", "n1"],
	);
	assert.deepEqual(
		selectForJoin(states, { limit: 50, done, retry: true }).map((s) => s.row.provider_file_id),
		["a1", "f1", "m1", "n1"],
	);

	// The manifest changes between the proof and the join: the database reads the new one and joins v4 too;
	// the script splits off what its proof did not cover.
	model.manifest(HL, "a1", manifestOf(["a1", "a2", "a3", "v4"], [0, 600, 1200, 1800]), U);
	const out = await joinSplitParts(model.db, hl("a1"));
	const stray = joinedUnproven(out, states[0], proofs[0]);
	assert.deepEqual(stray, [{ part: 4, fileId: "v4" }]);
	for (const p of stray) await unmerge(model.db, hl(p.fileId));
	const a1 = await canonicalOf(model.db, hl("a1"));
	assert.deepEqual(
		[...model.aliases.values()].filter((a) => a.canonical_id === a1).map((a) => a.provider_file_id),
		["a1", "a2", "a3"],
	);
	assert.equal(model.files.get(aliasOf(model, hl("v4"))?.canonical_id ?? "")?.split_from, a1, "split off, with the file it was taken from");
	assert.deepEqual(joinedUnproven({ outcome: "refused", reason: "part", canonicalId: null }, states[0], proofs[0]), []);

	// In the script: the proof comes before --dry-run's stop and before the join; the strays are split off after it.
	const src = read("scripts/join-split-parts.ts");
	assert.match(
		src,
		/proof = await proveManifest\(supabase, s, lookups\.deps\);[\s\S]*?if \(proof\.unproven\.length\) \{[\s\S]*?continue;\s*\}\s*if \(mode === "dry-run"\) \{[\s\S]*?continue;\s*\}[\s\S]*?joinSplitParts\(supabase,[\s\S]*?joinedUnproven\(out, s, proof\)[\s\S]*?await unmerge\(supabase, /,
	);
	assert.match(src, /outcome: "unproven", unproven: proof\.unproven/);
});

test("the report lists the joined parts no manifest proves, by reading only; its SQL only reads and never connects by itself", async () => {
	const model = identityDb();
	const join = async (first: string, part: string, offsetMs: number) => addAlias(model.db, hl(first), hl(part), { offsetMs });
	// Honest: listed and held.
	model.manifest(HL, "h1", manifestOf(["h1", "h2"], [0, 600]), U);
	model.hold(U, ["h1", "h2"]);
	await join("h1", "h2", 600_000);
	// A forger's: part 2 is another account's.
	model.manifest(HL, "f1", manifestOf(["f1", "v2"], [0, 600]), F);
	model.hold(F, ["f1"]);
	model.hold(V, ["v2"]);
	await join("f1", "v2", 600_000);
	// Never claimed.
	model.manifest(HL, "n1", manifestOf(["n1", "n2"], [0, 600]), null);
	await join("n1", "n2", 600_000);
	// Part 1 not the author's.
	model.manifest(HL, "p1", manifestOf(["p1", "p2"], [0, 600]), U);
	model.hold(U, ["p2"]);
	await join("p1", "p2", 600_000);
	// Joined, and no manifest lists it.
	model.manifest(HL, "m1", manifestOf(["m1", "m2"], [0, 600]), U);
	model.hold(U, ["m1", "m2", "x9"]);
	await join("m1", "m2", 600_000);
	await join("m1", "x9", 900_000);
	// Starts that do not rise and spaces at the ends of ids: still what the manifest lists.
	model.manifest(HL, "r1", { parts: [{ fileId: " r1 ", startSec: 0 }, { fileId: " r2", startSec: 0 }] }, U);
	model.hold(U, ["r1", "r2"]);
	await join("r1", "r2", 600_000);

	model.tableReads.length = 0;
	const calls = model.calls.length;
	assert.deepEqual(
		(await unprovenJoins(model.db)).map((r) => [r.provider, r.firstId, r.part, r.fileId, r.offsetMs, r.author, r.why]),
		[
			[HL, null, null, "x9", 900_000, null, "no manifest lists it"],
			[HL, "f1", 2, "v2", 600_000, F, "not held"],
			[HL, "n1", 2, "n2", 600_000, null, "no author"],
			[HL, "p1", 2, "p2", 600_000, U, "part 1 not held"],
		],
	);
	assert.equal(model.calls.length, calls, "no identity function is called");
	assert.deepEqual([...new Set(model.tableReads)].sort(), ["external_media_transcripts", "ghl_connection_users", "provider_file_index", "source_file_aliases", "users"]);

	// listedParts reads a manifest as the SQL does.
	assert.deepEqual(listedParts("r1", { parts: [{ fileId: " r1 " }, { fileId: " r2" }, { startSec: 3 }, "x", { fileId: 7 }, { fileId: "r6" }] }), [
		{ part: 2, fileId: "r2" },
		{ part: 6, fileId: "r6" },
	]);
	assert.equal(listedParts("r1", { parts: [{ fileId: "other" }, { fileId: "r2" }] }), null, "a re-chunk's: part 1 is another file");
	assert.equal(listedParts("r1", { parts: [] }), null);
	assert.equal(listedParts("r1", null), null);
	assert.deepEqual(listedParts("r1", { parts: [{ fileId: "r1" }] }), []);

	// The SQL: one read-only block; the index rule is provePartsHeld's (myFilesHeld: a file row whose folders chain up to the author's own).
	assert.match(UNPROVEN_JOINS_SQL, /^-- [^\n]*\nbegin read only;\nset local statement_timeout = '\d+s';/);
	assert.match(UNPROVEN_JOINS_SQL, /\nrollback;\n$/);
	assert.doesNotMatch(UNPROVEN_JOINS_SQL, /information_schema|\b(insert|update|delete|create|alter|drop|grant|truncate)\b/i);
	assert.match(
		UNPROVEN_JOINS_SQL,
		new RegExp(
			String.raw`select i\.parent_id, 0 from public\.provider_file_index i\s+where i\.user_id = l\.author and i\.provider = 'SharedStorage' and i\.location_id = '${SHARED_LOCATION}' and i\.gone_at is null and i\.type = 'file' and i\.file_id = j\.file_id and i\.parent_id is not null`,
		),
	);
	assert.match(
		UNPROVEN_JOINS_SQL,
		new RegExp(
			String.raw`join public\.provider_file_index f on f\.user_id = l\.author and f\.provider = 'SharedStorage' and f\.location_id = '${SHARED_LOCATION}' and f\.gone_at is null and f\.type = 'folder' and f\.file_id = up\.folder\s+where up\.depth < 8 and f\.parent_id is not null`,
		),
	);
	assert.match(UNPROVEN_JOINS_SQL, /select 1 from up where up\.folder = any\(l\.roots\)\)/);
	assert.match(
		UNPROVEN_JOINS_SQL,
		/array_remove\(array\[u\.ghl_shared_folder_id\] \|\| coalesce\(u\.ghl_shared_folder_copies, '\{\}'::text\[\]\), null\) as roots,[\s\S]*left join public\.users u on u\.id = t\.created_by/,
	);
	assert.match(UNPROVEN_JOINS_SQL, /!~ '\(\^\|\/\)\(\\\.\\\.\?\)\?\(\/\|\$\)'/, "no empty, . or .. segment, as ownSupabaseAddress");
	assert.match(UNPROVEN_JOINS_SQL, /starts_with\(j\.file_id, l\.author \|\| '\/my-files\/'\)/);
	// Included Storage is gone: its path proves nothing in the SQL either, as provePartsHeld.
	assert.doesNotMatch(UNPROVEN_JOINS_SQL, /IncludedStorage|\/included\//);

	// The script prints that SQL or runs over a client handed in: it makes none, and reads no keys.
	const src = read("scripts/split-parts-proof-report.ts");
	assert.doesNotMatch(src, /createClient|dotenv|process\.env|\.env\.local["'`]/);
	assert.doesNotMatch(src, /\.(rpc|insert|update|upsert)\(|\.delete\(\)/);
});

test("only the account that claimed a file's row writes its own upload's manifest", () => {
	assert.equal(manifestOfFile("f1", manifestOf(["f1", "f2"], [0, 600])), true);
	assert.equal(manifestOfFile("f1", manifestOf([" f1 ", "f2"], [0, 600])), true, "without the spaces at its ends, as btrim");
	assert.equal(manifestOfFile("f1", manifestOf(["f1.part1of2", "f1.part2of2"], [0, 600])), false, "a re-chunk's: part 1 is a new copy");
	assert.equal(manifestOfFile("f1", manifestOf(["f1"], [0])), false, "one part");
	assert.equal(manifestOfFile("f1", manifestOf([undefined, "f2"], [0, 600])), false);
	assert.equal(manifestOfFile("", manifestOf(["", "f2"], [0, 600])), false);
	for (const raw of [null, undefined, "f1", [], { parts: "f1" }, { parts: [["f1"], { fileId: "f2" }] }]) assert.equal(manifestOfFile("f1", raw), false);

	// The transcript save: a row claimed by another account takes no manifest of its own upload, even with reach, and
	// a claim needs reach (lib/transcript/write-reach.ts, test/source-split-parts-reach.test.ts): the rule runs on
	// the row as read, before anything is written, and a row that cannot be read is not taken for an unclaimed one.
	const transcripts = read("app/api/external-transcripts/route.ts");
	const verdictAt = transcripts.indexOf("const verdict = await transcriptWriteVerdict(");
	const upsert = transcripts.indexOf("// Upsert: create or update the record");
	assert.ok(verdictAt > 0 && upsert > verdictAt);
	assert.match(
		transcripts.slice(verdictAt, upsert),
		/claimedBy: \(existingRow\?\.created_by as string \| null \| undefined\) \|\| null,\s*parts,[\s\S]*?if \(!verdict\.ok\) \{\s*return Response\.json\(\{ error: verdict\.error \}, \{ status: verdict\.status \}\);\s*\}\s*$/,
	);
	assert.match(transcripts.slice(0, verdictAt), /\.maybeSingle\(\);\s*if \(existingError\) \{\s*return Response\.json\(\{ error: existingError\.message \}, \{ status: 500 \}\);\s*\}\s*$/);

	// The upload link: a row another account claimed keeps its manifest, and so does any row when a part is another account's file;
	// an unclaimed one is claimed for the link's owner.
	const link = read("app/api/upload-link/complete/route.ts");
	assert.match(link, /\.select\("created_by"\)\s*\.eq\("provider", sourceProvider\)\s*\.eq\("provider_file_id", body\.fileId\)\s*\.maybeSingle\(\);/);
	assert.match(
		link,
		/const others = await othersFiles\(supabase, claims\.userId, manifest\.parts\.map\(\(part\) => part\.fileId\)\);\s*if \(claimError \|\| \(claimedBy && claimedBy !== claims\.userId\) \|\| others\.size > 0\) \{[\s\S]*?\} else \{[\s\S]*?parts_json: partsJson,\s*created_by: claims\.userId,[\s\S]*?await identitySplitParts\(supabase,/,
	);
	const warnAt = link.indexOf("[upload-link/complete] a parts manifest was not saved");
	assert.ok(warnAt > 0);
	assert.doesNotMatch(link.slice(warnAt, link.indexOf("\n", warnAt)), /fileId|\bname\b|url/, "the warning names no file");
});
