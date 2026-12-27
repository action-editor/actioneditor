/**
 * Three ways around the split parts proof, each
 * closed, with the honest cases beside them:
 *
 *   - Rows of another account's folder filed under the lister's own id: an
 *     account on the shared location's connection could list any folder of
 *     My Files through the HighLevel provider (lib/mcp/provider-list.ts), and
 *     the children were written as its own My Files. A My Files row proves a
 *     part only when its folders chain up to the author's own folder
 *     (lib/my-files/held.ts myFilesHeld); that listing now writes the
 *     location's own index; a walk proves only what it lists itself.
 *   - A transcript row claimed with no reach (app/api/external-transcripts
 *     PATCH): a claim, and a write to another account's row, needs the reach
 *     that reads the file's transcript (lib/transcript/write-reach.ts).
 *   - A storage_objects row as reach to a My Files file
 *     (lib/media/access.ts reachesSharedStorageFile): its media id is the
 *     browser's word, so it does not open somebody else's file
 *     (lib/media/named-files.ts, test/named-files.test.ts).
 *
 *   pnpm exec tsx --test test/source-split-parts-reach.test.ts
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { holdsProviderSource, reachesSharedStorageFile } from "../lib/media/access";
import { MY_FILES_CHAIN_DEPTH, myFilesHeld, ownMyFilesRoots } from "../lib/my-files/held";
import { addAlias, type SourceAddress } from "../lib/source/identity";
import { identitySplitParts, provePartsHeld } from "../lib/source/identity-write";
import { type TranscriptWrite, type TranscriptWriteDeps, transcriptWriteVerdict } from "../lib/transcript/write-reach";
import { unprovenJoins } from "../scripts/split-parts-proof-report";
import { identityDb, SHARED_LOCATION } from "./helpers/identity-db";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const HL = "HighLevel";
const SS = "SharedStorage";
const hl = (fileId: string): SourceAddress => ({ provider: HL, fileId });
/** An honest uploader, an account on the shared location's connection, and the account whose folder it listed. */
const U = "11111111-2222-4333-8444-555555555555";
const S = "33333333-4444-4555-8666-777777777777";
const V = "99999999-8888-4777-8666-555555555555";
const noWalk = { walk: null, ownLocations: { ask: null } };
const held = (proof: { held: Map<number, string> }) => Object.fromEntries(proof.held);

function manifestOf(ids: string[], starts: number[]) {
	return { version: 1, totalDurationSec: starts[starts.length - 1] + 1200, parts: ids.map((fileId, i) => ({ fileId, startSec: starts[i] })) };
}

/** Run quietly: what `fn` returns, and the console.warn lines it wrote. */
async function quietly<T>(fn: () => Promise<T>): Promise<{ result: T; warned: string[] }> {
	const before = process.env.SOURCE_IDENTITY_WRITE;
	const original = console.warn;
	const warned: string[] = [];
	process.env.SOURCE_IDENTITY_WRITE = "1";
	console.warn = (...args: unknown[]) => {
		warned.push(args.map(String).join(" "));
	};
	try {
		return { result: await fn(), warned };
	} finally {
		console.warn = original;
		if (before === undefined) delete process.env.SOURCE_IDENTITY_WRITE;
		else process.env.SOURCE_IDENTITY_WRITE = before;
	}
}

// ─── 1. Rows of another account's folder ─────────────────────────────────────

test("another account's files filed under a lister's own id prove nothing; the lister's own rows still do", async () => {
	const model = identityDb();
	const theirRoot = model.myFolders(V) as string;
	// What the HighLevel provider's listing of the shared location wrote under S's own id: V's folder at the
	// location's root, the files in it and in a folder inside it, and a file at the location's root.
	model.folder(S, theirRoot, "__root__");
	model.hold(S, ["victim-1"], { parent: theirRoot });
	model.folder(S, "their-sub", theirRoot);
	model.hold(S, ["victim-2"], { parent: "their-sub" });
	model.hold(S, ["loose"], { parent: "__root__" });
	// A walk of S's own folder.
	model.hold(S, ["s-own"]);

	// The rule before read live file rows under the author's id alone: it took all four.
	const before = model.index
		.filter((r) => r.user_id === S && r.provider === SS && r.location_id === SHARED_LOCATION && r.type === "file" && r.gone_at === null)
		.map((r) => r.file_id as string);
	assert.deepEqual(before.sort(), ["loose", "s-own", "victim-1", "victim-2"]);

	const proof = await provePartsHeld(
		model.db,
		S,
		[
			{ part: 1, provider: SS, fileId: "s-own" },
			{ part: 2, provider: HL, fileId: "victim-1" },
			{ part: 3, provider: SS, fileId: "victim-2" },
			{ part: 4, provider: HL, fileId: "loose" },
		],
		noWalk,
	);
	assert.deepEqual(held(proof), { 1: "index" });
	assert.deepEqual(proof.unproven, [
		{ part: 2, why: "not listed" },
		{ part: 3, why: "not listed" },
		{ part: 4, why: "not listed" },
	]);
	// And for V, whose folder it is, nothing either: V's own index never listed them.
	const theirs = await provePartsHeld(model.db, V, [{ part: 1, provider: HL, fileId: "victim-1" }], noWalk);
	assert.deepEqual(theirs.unproven, [{ part: 1, why: "not listed" }]);

	// S's manifest naming V's file joins nothing, and says so without an id.
	const forged = manifestOf(["s-own", "victim-1"], [0, 600]);
	model.manifest(SS, "s-own", forged, S);
	const { result, warned } = await quietly(() => identitySplitParts(model.db, { provider: SS, fileId: "s-own" }, forged, { what: "split upload", userId: S }, noWalk));
	assert.deepEqual(result, { refused: "owner", parts: [] });
	assert.deepEqual(model.calls, []);
	assert.match(warned.join("\n"), /1 of 2 parts is not a file this account is known to hold \(part 2: not listed among its files\)$/);

	// A join the old rule let through is what the report lists.
	const joined = identityDb();
	const vRoot = joined.myFolders(V) as string;
	joined.manifest(HL, "s-clip", manifestOf(["s-clip", "victim-talk"], [0, 600]), S);
	joined.hold(S, ["s-clip"]);
	joined.folder(S, vRoot, "__root__");
	joined.hold(S, ["victim-talk"], { parent: vRoot });
	await addAlias(joined.db, hl("s-clip"), hl("victim-talk"), { offsetMs: 600_000 });
	assert.deepEqual(
		(await unprovenJoins(joined.db)).map((r) => [r.firstId, r.part, r.fileId, r.author, r.why]),
		[["s-clip", 2, "victim-talk", S, "not held"]],
	);
});

test("own rows prove a part inside the author's folder: at its root, folders down, in a copy users lists", async () => {
	const model = identityDb();
	const root = model.myFolders(U, { copies: ["copy-1"] }) as string;
	model.hold(U, ["at-root"]);
	model.folder(U, "a", root);
	model.folder(U, "b", "a");
	model.hold(U, ["deep"], { parent: "b" });
	model.hold(U, ["in-copy"], { parent: "copy-1" });
	// Not: a copy users does not list, a row with no folder, a gone folder, a folder with no row of its own,
	// a folder only another account's index holds.
	model.hold(U, ["in-other-copy"], { parent: "copy-2" });
	model.hold(U, ["no-folder"], { parent: null });
	model.folder(U, "g", root, { gone: true });
	model.hold(U, ["under-gone"], { parent: "g" });
	model.hold(U, ["under-missing"], { parent: "nowhere" });
	model.folder(V, "v-folder", root);
	model.hold(U, ["under-their-folder"], { parent: "v-folder" });
	// Eight folders between the file and the root are followed; a ninth is not.
	let parent = root;
	for (let i = 1; i <= MY_FILES_CHAIN_DEPTH; i++) {
		model.folder(U, `d${i}`, parent);
		parent = `d${i}`;
	}
	model.hold(U, ["eight-down"], { parent });
	model.folder(U, "d9", parent);
	model.hold(U, ["nine-down"], { parent: "d9" });

	const ids = ["at-root", "deep", "in-copy", "in-other-copy", "no-folder", "under-gone", "under-missing", "under-their-folder", "eight-down", "nine-down", "never-listed"];
	assert.deepEqual([...(await myFilesHeld(model.db, U, ids))].sort(), ["at-root", "deep", "eight-down", "in-copy"]);
	// The file rows, the account's own folders, then one read a level up the chains.
	assert.deepEqual(model.tableReads, ["provider_file_index", "users", ...Array(MY_FILES_CHAIN_DEPTH).fill("provider_file_index")]);

	// The same through the proof: one SharedStorage part and one HighLevel (an upload link's name for its files).
	const proof = await provePartsHeld(
		model.db,
		U,
		[
			{ part: 1, provider: SS, fileId: "deep" },
			{ part: 2, provider: HL, fileId: "in-copy" },
			{ part: 3, provider: HL, fileId: "no-folder" },
		],
		noWalk,
	);
	assert.deepEqual([held(proof), proof.unproven], [{ 1: "index", 2: "index" }, [{ part: 3, why: "not listed" }]]);
	// A row from before rows kept their folder is proven again by a walk of the author's own folder that lists it
	// (scripts/join-split-parts.ts --prove-joined --live), which also writes the folder into the row.
	const walked = await provePartsHeld(model.db, U, [{ part: 1, provider: HL, fileId: "no-folder" }], {
		walk: async () => new Set(["no-folder"]),
		ownLocations: { ask: null },
	});
	assert.deepEqual([held(walked), walked.unproven], [{ 1: "walk" }, []]);

	// An account with no folder recorded, or an id that is no account, holds nothing; nothing is asked of users for the second.
	const none = identityDb();
	none.myFolders(U, { root: null });
	none.hold(U, ["x"], { parent: "somewhere" });
	assert.deepEqual([...(await myFilesHeld(none.db, U, ["x"]))], []);
	assert.deepEqual(none.tableReads, ["provider_file_index", "users"]);
	none.tableReads.length = 0;
	assert.deepEqual([...(await ownMyFilesRoots(none.db, "support"))], []);
	assert.deepEqual(none.tableReads, []);
	// No ids, or no account: nothing read at all.
	assert.deepEqual([...(await myFilesHeld(none.db, U, []))], []);
	assert.deepEqual([...(await myFilesHeld(none.db, " ", ["x"]))], []);
	assert.deepEqual(none.tableReads, []);
	// A read that fails throws rather than proving or refusing.
	const down = identityDb({ failTables: ["users"] });
	down.hold(U, ["x"]);
	await assert.rejects(myFilesHeld(down.db, U, ["x"]), /the account's own My Files folders could not be read/);
});

test("the HighLevel provider's listing files under the location's own index; a walk proves only what it lists itself", () => {
	const list = read("lib/mcp/provider-list.ts");
	assert.match(list, /return listGhlFolder\(token, opts\.sourceId, folderId, \{\s*supabase,\s*scope: locationFolderScope\(opts\.sourceId\),/);
	assert.match(list, /return listGhlFolder\(token, requireSharedGhlLocationId\(\), folderId \|\| root, \{\s*supabase,\s*scope: sharedFolderScope\(opts\.userId\),/);
	assert.doesNotMatch(list, /ghlIndexScope\(/, "no listing picks a scope from the caller's id any more");
	// A person's My Files scope is written only after the folder is checked to be theirs.
	const refuse = list.indexOf("throw new ProviderListError(NOT_YOUR_FOLDER, 403)");
	assert.ok(refuse > 0 && list.indexOf("return listGhlFolder(token, requireSharedGhlLocationId()") > refuse);

	const write = read("lib/source/identity-write.ts");
	assert.match(write, /return new Set\(\(listing\.walked \?\? \[\]\)\.map\(\(f\) => String\(f\.id \|\| f\._id \|\| ""\)\.trim\(\)\)\.filter\(Boolean\)\);/);
	assert.match(write, /for \(const id of await myFilesHeld\(db, user, ids\)\) myFiles\.set\(id, "index"\);/);
	assert.doesNotMatch(write, /indexedFileIds|INDEX_PROVIDER/, "the old My Files read, rows under the author's id alone, is gone");
	// The report's SQL follows the same chain to the same folders, as deep.
	assert.match(read("scripts/split-parts-proof-report.ts"), /where up\.depth < \$\{MY_FILES_CHAIN_DEPTH\} and f\.parent_id is not null/);
});

// ─── 2. A claim with no reach ────────────────────────────────────────────────

function verdictDeps(o: { readable?: string[]; holds?: boolean; others?: string[] } = {}) {
	const asked: string[] = [];
	const deps: TranscriptWriteDeps = {
		readable: async (fileIds, sourceId) => {
			asked.push(`readable ${fileIds.join(",")} ${sourceId ?? "-"}`);
			return new Set(fileIds.filter((id) => (o.readable ?? []).includes(id)));
		},
		holdsSource: async () => {
			asked.push("holdsSource");
			return o.holds ?? false;
		},
		othersOf: async (fileIds) => {
			asked.push(`othersOf ${fileIds.join(",")}`);
			return new Set(fileIds.filter((id) => (o.others ?? []).includes(id)));
		},
	};
	return { deps, asked };
}
const writeOf = (o: Partial<TranscriptWrite>): TranscriptWrite => ({
	userId: U,
	provider: SS,
	fileId: "m-1",
	sourceId: null,
	claimedBy: null,
	parts: undefined,
	...o,
});
const ownUpload = manifestOf(["m-1", "m-2"], [0, 600]);
const rechunk = manifestOf(["m-1.part1of2", "m-1.part2of2"], [0, 600]);

test("a transcript row is claimed only with the reach that reads it; another account's row keeps its own upload's manifest", async () => {
	// The claimant's own row: nothing is asked of the file, only of the other parts a manifest names.
	for (const [parts, expected] of [
		[undefined, []],
		[null, []],
		[ownUpload, ["othersOf m-2"]],
		[ownUpload.parts, ["othersOf m-2"]],
	] as const) {
		const { deps, asked } = verdictDeps();
		assert.deepEqual(await transcriptWriteVerdict(writeOf({ claimedBy: U, parts }), deps), { ok: true, reach: "own row" });
		assert.deepEqual(asked, expected);
	}
	// A manifest that names somebody else's file is nobody's to write, on a row of their own either.
	for (const write of [{ claimedBy: U, parts: ownUpload }, { claimedBy: U, parts: { parts: [{ fileId: "m-1" }, { fileId: ["m-2"] }] } }, { parts: ownUpload }, { claimedBy: V, parts: manifestOf(["m-1.part1of2", "m-2"], [0, 600]) }]) {
		const { deps } = verdictDeps({ readable: ["m-1"], others: ["m-2"] });
		assert.deepEqual(await transcriptWriteVerdict(writeOf(write), deps), { ok: false, status: 404, error: "File not found" });
	}

	// A stranger claiming a new row, or one never claimed, of a file it cannot read: refused, its manifest too.
	for (const parts of [undefined, ownUpload]) {
		const { deps, asked } = verdictDeps();
		assert.deepEqual(await transcriptWriteVerdict(writeOf({ parts }), deps), { ok: false, status: 404, error: "File not found" });
		assert.deepEqual(asked, ["readable m-1 -"], "My Files names no source: reading's own rules decide");
	}
	// With reach, the claim goes ahead, its own upload's manifest included (provePartsHeld then checks its parts).
	{
		const { deps } = verdictDeps({ readable: ["m-1"] });
		assert.deepEqual(await transcriptWriteVerdict(writeOf({ parts: ownUpload }), deps), { ok: true, reach: "readable" });
	}
	// A file under the writer's own prefix needs no read; another account's prefix is not the writer's.
	for (const [provider, fileId] of [
		[SS, `${U}/my-files/talk.mp4`],
		[SS, `trial-outputs/${U}/talk.mp4`],
	]) {
		const { deps, asked } = verdictDeps();
		assert.deepEqual(await transcriptWriteVerdict(writeOf({ provider, fileId, parts: manifestOf([fileId, `${U}/my-files/b.mp4`], [0, 600]) }), deps), { ok: true, reach: "path" });
		assert.deepEqual(asked, [`othersOf ${U}/my-files/b.mp4`]);
	}
	// Included Storage is gone, and "IncludedStorage" here is deliberate: an old row of it is still
	// claimed only with reach (CLAIMED_WITH_REACH), and its path gives none, the writer's own included.
	{
		const { deps } = verdictDeps();
		const theirs = `${V}/included/talk.mp4`;
		assert.equal((await transcriptWriteVerdict(writeOf({ provider: "IncludedStorage", fileId: theirs }), deps)).ok, false);
		assert.equal((await transcriptWriteVerdict(writeOf({ provider: "IncludedStorage", fileId: `${U}/included/../${V}/included/talk.mp4` }), deps)).ok, false);
	}

	// HighLevel: a claim that names no source is taken to name one of the writer's own, as reading
	// would take it; one that names a source is held to it; a writer with none is refused.
	for (const provider of [HL]) {
		const own = verdictDeps({ holds: true });
		assert.deepEqual(await transcriptWriteVerdict(writeOf({ provider }), own.deps), { ok: true, reach: "own source" });
		assert.deepEqual(own.asked, ["readable m-1 -", "holdsSource", "othersOf m-1"]);
		// A location of the writer's own does not make somebody else's file theirs to claim.
		const others = verdictDeps({ holds: true, others: ["m-1"] });
		assert.deepEqual(await transcriptWriteVerdict(writeOf({ provider }), others.deps), { ok: false, status: 404, error: "File not found" });
		const named = verdictDeps({ holds: true });
		assert.equal((await transcriptWriteVerdict(writeOf({ provider, sourceId: "somebody-elses" }), named.deps)).ok, false);
		assert.deepEqual(named.asked, ["readable m-1 somebody-elses"]);
		const blank = verdictDeps({ holds: true });
		assert.equal((await transcriptWriteVerdict(writeOf({ provider, sourceId: "  " }), blank.deps)).ok, true, "a blank source is none");
		const nothing = verdictDeps({ holds: false });
		assert.equal((await transcriptWriteVerdict(writeOf({ provider }), nothing.deps)).ok, false);
	}
	// My Files and campaign media have no source to stand in: holdsSource is never asked.
	// Nor has an old Included Storage row (deliberate: the provider is no longer written).
	for (const provider of [SS, "Campaign", "IncludedStorage"]) {
		const { deps, asked } = verdictDeps({ holds: true });
		assert.equal((await transcriptWriteVerdict(writeOf({ provider }), deps)).ok, false);
		assert.ok(!asked.includes("holdsSource"));
	}
	// A row keyed by an id of its own making (a URL's hash) is still its first writer's, unless the id is a file of somebody else's.
	for (const provider of ["url", "LocalBrowser"]) {
		const { deps, asked } = verdictDeps();
		assert.deepEqual(await transcriptWriteVerdict(writeOf({ provider, fileId: "url-1f2e" }), deps), { ok: true, reach: "first writer" });
		assert.deepEqual(asked, ["othersOf url-1f2e"]);
		const theirs = verdictDeps({ others: ["m-1"] });
		assert.deepEqual(await transcriptWriteVerdict(writeOf({ provider }), theirs.deps), { ok: false, status: 404, error: "File not found" });
	}

	// Another account's row: reach as before (the source it names, never one stood in), and never a manifest of its own upload.
	{
		const { deps } = verdictDeps({ readable: ["m-1"] });
		assert.deepEqual(await transcriptWriteVerdict(writeOf({ claimedBy: V }), deps), { ok: true, reach: "readable" });
		assert.deepEqual(await transcriptWriteVerdict(writeOf({ claimedBy: V, parts: ownUpload }), deps), {
			ok: false,
			status: 403,
			error: "Only the account that uploaded this file can register its parts",
		});
		assert.deepEqual(await transcriptWriteVerdict(writeOf({ claimedBy: V, parts: rechunk }), deps), { ok: true, reach: "readable" }, "a re-chunk's manifest stays open");
		assert.deepEqual(await transcriptWriteVerdict(writeOf({ claimedBy: V, parts: null }), deps), { ok: true, reach: "readable" });
	}
	{
		const { deps, asked } = verdictDeps({ holds: true });
		assert.deepEqual(await transcriptWriteVerdict(writeOf({ provider: HL, claimedBy: V, parts: ownUpload }), deps), { ok: false, status: 404, error: "File not found" });
		assert.deepEqual(asked, ["readable m-1 -"], "no reach is not told apart from a manifest it may not write");
	}
});

test("the route reads the row, asks the rule before writing, claims an unclaimed row or one of a file in the writer's own folder, and joins as the writer", () => {
	const route = read("app/api/external-transcripts/route.ts");
	const patch = route.slice(route.indexOf("export async function PATCH"));
	const order = [
		".maybeSingle();",
		"if (existingError) {",
		"const verdict = await transcriptWriteVerdict(",
		"readable: (fileIds, sourceId) => listReadableTranscriptFileIds(supabase, userId, provider, fileIds, sourceId),",
		"holdsSource: () => holdsProviderSource(supabase, userId, provider),",
		"othersOf: (fileIds) => othersFiles(supabase, userId, fileIds),",
		"if (!verdict.ok) {",
		"if (!existingRow?.created_by) {",
		'if (standing?.get(providerFileId) === "held") updates.created_by = userId;',
		".upsert(updates, {",
		'await identitySplitParts(supabase, { provider, fileId: providerFileId }, parts, { what: "split upload", userId });',
	].map((s) => patch.indexOf(s));
	assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])), `in order: ${order.join(", ")}`);
	assert.match(patch, /if \(!existingRow\?\.created_by\) \{\s*updates\.created_by = userId;\s*\}/);
	assert.doesNotMatch(patch, /manifestOfFile|ownSupabaseAddress/, "the rule lives in lib/transcript/write-reach.ts alone");
});

test("holdsProviderSource: a HighLevel location owned or reached through a connection; nothing else", async () => {
	const rows: Record<string, Array<Record<string, unknown>>> = {
		ghl_locations: [
			{ id: "loc-1", user_id: "owner", connection_id: "conn-1", location_id: "L1" },
			{ id: "loc-2", user_id: null, connection_id: "conn-2", location_id: "L2" },
		],
		ghl_connection_users: [
			{ connection_id: "conn-2", user_id: "member" },
			{ connection_id: "conn-gone", user_id: "stale" },
		],
	};
	const reads: string[] = [];
	const from = (table: string) => {
		reads.push(table);
		const filters: Array<(r: Record<string, unknown>) => boolean> = [];
		const q = {
			select: () => q,
			eq: (c: string, v: unknown) => {
				filters.push((r) => r[c] === v);
				return q;
			},
			in: (c: string, v: unknown[]) => {
				filters.push((r) => v.includes(r[c]));
				return q;
			},
			limit: () => q,
			// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable.
			then: (resolve: (v: unknown) => unknown) => resolve({ data: (rows[table] ?? []).filter((r) => filters.every((f) => f(r))), error: null }),
		};
		return q;
	};
	const db = { from } as unknown as SupabaseClient;
	assert.equal(await holdsProviderSource(db, "owner", HL), true);
	assert.equal(await holdsProviderSource(db, "member", HL), true);
	assert.equal(await holdsProviderSource(db, "stale", HL), false, "a connection with no location holds none");
	assert.equal(await holdsProviderSource(db, "stranger", HL), false);
	reads.length = 0;
	assert.equal(await holdsProviderSource(db, "owner", SS), false);
	assert.equal(await holdsProviderSource(db, "", HL), false);
	assert.deepEqual(reads, [], "nothing read for My Files or for no account");
});

// ─── 3. A storage_objects row as reach ───────────────────────────────────────

/**
 * The model's tables, plus what the My Files listing reads past them: no walk
 * record (so the index is not trusted and nothing is written back) and no
 * shared location connected (so the walk asks HighLevel nothing). A
 * storage_objects read answers the rows given and is counted.
 */
function withLedger(model: ReturnType<typeof identityDb>, ledger: Array<Record<string, unknown>>) {
	const reads: string[] = [];
	const answer = (data: unknown, error: { message: string } | null) => {
		const q: Record<string, unknown> = {};
		for (const m of ["select", "eq", "neq", "in", "is", "or", "not", "order", "limit"]) q[m] = () => q;
		q.maybeSingle = () => Promise.resolve({ data: Array.isArray(data) ? (data[0] ?? null) : data, error });
		// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable.
		q.then = (resolve: (v: unknown) => unknown) => resolve({ data, error });
		return q;
	};
	const db = {
		from: (table: string) => {
			reads.push(table);
			if (table === "storage_objects") return answer(ledger, null);
			if (table === "provider_file_walks") return answer(null, { message: 'relation "provider_file_walks" does not exist' });
			if (table === "ghl_locations") return answer(null, null);
			// Nobody here has a pipeline, or was given a file.
			if (["pipeline_shares", "media_shares", "pipeline_configs"].includes(table)) return answer([], null);
			return (model.db as unknown as SupabaseClient).from(table);
		},
	} as unknown as SupabaseClient;
	return { db, reads };
}

test("with MY_FILES_LEDGER_REACH=0 a storage_objects row is no reach to a My Files file; the person's own folder is; by default the ledger counts, but not for somebody else's file", async () => {
	const before = process.env.FILE_INDEX_READ;
	const ledgerBefore = process.env.MY_FILES_LEDGER_REACH;
	process.env.FILE_INDEX_READ = "1";
	process.env.MY_FILES_LEDGER_REACH = "0";
	try {
		// S recorded a direct upload naming V's file (app/api/editor/record-direct-upload takes any id).
		const model = identityDb();
		const vRoot = model.myFolders(V) as string;
		model.hold(V, ["victim-file"], { parent: vRoot });
		const forged = withLedger(model, [{ id: "so-1", ghl_media_id: "victim-file", user_id: S }]);
		assert.equal(await reachesSharedStorageFile(forged.db, S, "victim-file"), false);
		assert.ok(!forged.reads.includes("storage_objects"), "the ledger is not read");
		// V reaches it through V's own folder, in a few reads of our own index.
		const own = withLedger(model, []);
		assert.equal(await reachesSharedStorageFile(own.db, V, "victim-file"), true);
		assert.deepEqual(own.reads, ["provider_file_index", "users"]);
		// A file the index does not hold inside the folder falls through to the person's own listing (here: none).
		model.hold(S, ["victim-file"], { parent: vRoot }); // what the HighLevel provider's listing wrote under S's id
		const poisoned = withLedger(model, []);
		assert.equal(await reachesSharedStorageFile(poisoned.db, S, "victim-file"), false);
		assert.ok(poisoned.reads.includes("provider_file_walks") && poisoned.reads.includes("ghl_locations"), "the listing was asked");
		// By default the ledger still counts (the flag is the owner's to turn off).
		delete process.env.MY_FILES_LEDGER_REACH;
		const kept = withLedger(model, [{ id: "so-2", ghl_media_id: "ledger-only", user_id: S }]);
		assert.equal(await reachesSharedStorageFile(kept.db, S, "ledger-only"), true);
		// And not for a file our own listing found in V's folder.
		assert.equal(await reachesSharedStorageFile(withLedger(model, [{ id: "so-3", ghl_media_id: "victim-file", user_id: S }]).db, S, "victim-file"), false);
	} finally {
		if (before === undefined) delete process.env.FILE_INDEX_READ;
		else process.env.FILE_INDEX_READ = before;
		if (ledgerBefore === undefined) delete process.env.MY_FILES_LEDGER_REACH;
		else process.env.MY_FILES_LEDGER_REACH = ledgerBefore;
	}

	const access = read("lib/media/access.ts");
	const body = access.slice(access.indexOf("export async function reachesSharedStorageFile("), access.indexOf("async function campaignMediaAccess("));
	assert.ok(body.indexOf("if (ledgerReachOn())") < body.indexOf('.from("storage_objects")'), "the ledger read is behind its flag");
	assert.ok(body.indexOf("myFilesHeld(supabase, userId, [fileId])") < body.indexOf("ownSharedStorageListing(supabase, userId)"));
	// It is what makes a My Files file an editor's, and so whose catalog row a share makes.
	assert.match(access, /n\.provider === "SharedStorage" &&\s*\(await reachesSharedStorageFile\(supabase, userId, n\.fileId\)\)/);
});
