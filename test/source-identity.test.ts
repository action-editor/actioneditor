/**
 * File identity (lib/source/identity.ts over the source_file_… functions of
 * supabase/schema.sql) and the move list that carries voices, cards and links
 * (storage_ref_columns).
 *
 * The database functions are played by an in-memory model of the same rules
 * (test/helpers/identity-db.ts, shared with test/source-identity-write.test.ts).
 * The model reads each function's parameter and column names from
 * supabase/schema.sql, so a call the wrapper makes with a name the SQL does
 * not have, or an answer it reads under another name, fails here. The SQL
 * itself was run in PGlite when it was written.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { sampledFingerprint } from "../lib/source/bundle/fingerprint";
import {
	addAlias,
	addressKey,
	aliasesOf,
	canonicalOf,
	canonicalOfMany,
	findByFingerprint,
	fingerprintMergeOn,
	IDENTITY_BATCH,
	isSampledFingerprint,
	removeAlias,
	SourceIdentityError,
	setFingerprint,
	unmerge,
} from "../lib/source/identity";
import { identityDb, privilegeLines, SIGNATURES } from "./helpers/identity-db";
import { schemaFunction, schemaTableStatements } from "./helpers/schema-sql";

const hl = (fileId: string) => ({ provider: "HighLevel", fileId });
const FP = "0123456789abcdef0123456789abcdef";
const FP2 = "fedcba9876543210fedcba9876543210";
const MERGE_ON = { SOURCE_IDENTITY_FINGERPRINT_MERGE: "1" };

test("an unknown address gets its own id at once and keeps it", async () => {
	const { db, files, aliases, calls } = identityDb();
	const id = await canonicalOf(db, hl("a"));
	assert.match(id, /^[0-9a-f-]{36}$/);
	assert.equal(await canonicalOf(db, hl("a")), id);
	assert.equal(await canonicalOf(db, { provider: " HighLevel ", fileId: "a " }), id, "the address is trimmed");
	assert.equal(files.size, 1);
	assert.equal(aliases.size, 1);
	assert.deepEqual(
		calls.map((c) => [c.fn, c.args.p_create]),
		[
			["source_file_ids", true],
			["source_file_ids", true],
			["source_file_ids", true],
		],
	);
	await assert.rejects(canonicalOf(db, { provider: "HighLevel", fileId: " " }), SourceIdentityError);
	await assert.rejects(canonicalOf(db, { provider: "", fileId: "a" }), SourceIdentityError);
});

test("callers asking at once for a new address all get one id", async () => {
	const { db, files } = identityDb();
	const ids = await Promise.all(Array.from({ length: 5 }, () => canonicalOf(db, hl("same"))));
	assert.equal(new Set(ids).size, 1);
	assert.equal(files.size, 1, "the ids that lost the race are removed");
	const [left, right] = await Promise.all([
		canonicalOfMany(db, [hl("x"), hl("y")]),
		canonicalOfMany(db, [hl("y"), hl("z")]),
	]);
	assert.equal(left.get(addressKey(hl("y")))?.canonicalId, right.get(addressKey(hl("y")))?.canonicalId);
	assert.equal(files.size, 4);
});

test("a batch is one call per IDENTITY_BATCH addresses, and a lookup writes nothing", async () => {
	const { db, calls, aliases } = identityDb();
	const many = Array.from({ length: 600 }, (_, i) => hl(`f${i}`));
	const out = await canonicalOfMany(db, [...many, ...many.slice(0, 50)]);
	assert.equal(calls.length, 1);
	assert.equal((calls[0].args.p_providers as string[]).length, 600, "duplicates are sent once");
	assert.equal(out.size, 600);
	assert.equal(new Set([...out.values()].map((r) => r.canonicalId)).size, 600);

	calls.length = 0;
	await canonicalOfMany(db, Array.from({ length: IDENTITY_BATCH + 1 }, (_, i) => hl(`g${i}`)));
	assert.equal(calls.length, 2);

	calls.length = 0;
	const before = aliases.size;
	const known = await canonicalOfMany(db, [hl("f1"), hl("never-named")], { create: false });
	assert.deepEqual([...known.keys()], [addressKey(hl("f1"))]);
	assert.equal(aliases.size, before);
	assert.equal(calls[0].args.p_create, false);
	assert.equal((await canonicalOfMany(db, [])).size, 0);
});

test("a move or a split part joins the file it was made from", async () => {
	const { db, files } = identityDb();
	const id = await canonicalOf(db, hl("old"));
	assert.deepEqual(await addAlias(db, hl("old"), hl("new"), { userId: "user-1" }), { outcome: "joined", canonicalId: id, left: null });
	assert.deepEqual(await addAlias(db, hl("old"), hl("new")), { outcome: "already", canonicalId: id });
	assert.deepEqual(await addAlias(db, hl("old"), hl("new"), { offsetMs: 1500 }), { outcome: "offset-differs", canonicalId: id });
	assert.equal((await addAlias(db, hl("old"), hl("part-2"), { offsetMs: 1234.4, userId: "user-1" })).outcome, "joined");
	assert.equal(await canonicalOf(db, hl("part-2")), id);
	const listed = await aliasesOf(db, id);
	assert.deepEqual(
		listed.map((a) => [a.fileId, a.offsetMs, a.userId]),
		[
			["old", 0, null],
			["new", 0, "user-1"],
			["part-2", 1234, "user-1"],
		],
	);
	assert.equal(files.size, 1);
	// The address that was moved away from goes; the file stays with the others.
	assert.deepEqual(await removeAlias(db, hl("old")), { canonicalId: id, aliasesLeft: 2 });
	assert.equal(await removeAlias(db, hl("old")), null);
	// An existing address nobody had named is named on the way.
	const joined = await addAlias(db, hl("never-named"), hl("its-copy"));
	assert.equal(joined.outcome, "joined");
	assert.equal(joined.canonicalId, await canonicalOf(db, hl("never-named")));
	await assert.rejects(aliasesOf(db, "not-an-id"), SourceIdentityError);
});

test("an address that is a file of its own is not folded in: the caller is told", async () => {
	const { db, files, mark } = identityDb();
	const target = await canonicalOf(db, hl("existing"));

	// Another address names it too.
	const shared = await canonicalOf(db, hl("shared"));
	await addAlias(db, hl("shared"), hl("shared-twin"));
	assert.deepEqual(await addAlias(db, hl("existing"), hl("shared")), {
		outcome: "conflict",
		canonicalId: target,
		otherCanonicalId: shared,
		reason: "shared",
	});
	assert.equal(await canonicalOf(db, hl("shared")), shared, "nothing changed");

	// Something was made from it, named or not.
	const indexed = await canonicalOf(db, hl("indexed"));
	mark("HighLevel", "indexed");
	assert.deepEqual(await addAlias(db, hl("existing"), hl("indexed")), {
		outcome: "conflict",
		canonicalId: target,
		otherCanonicalId: indexed,
		reason: "derived",
	});
	mark("HighLevel", "transcribed-never-named");
	const unnamed = await addAlias(db, hl("existing"), hl("transcribed-never-named"));
	assert.equal(unnamed.outcome, "conflict");
	assert.ok(unnamed.outcome === "conflict" && unnamed.reason === "derived");
	const own = await canonicalOf(db, hl("transcribed-never-named"));
	assert.ok(unnamed.outcome === "conflict" && unnamed.otherCanonicalId === own && own !== target, "it gets an id of its own");

	// An unmerge made it.
	await addAlias(db, hl("existing"), hl("split-off"));
	await unmerge(db, hl("split-off"));
	const split = await addAlias(db, hl("existing"), hl("split-off"));
	assert.ok(split.outcome === "conflict" && split.reason === "split");

	// The existing address having records of its own does not matter.
	mark("HighLevel", "existing");
	assert.equal((await addAlias(db, hl("existing"), hl("fresh-copy"))).outcome, "joined");

	// Its own file was nothing but this address: it joins, the empty id goes.
	const empty = await canonicalOf(db, hl("looked-up-once"));
	assert.deepEqual(await addAlias(db, hl("existing"), hl("looked-up-once")), { outcome: "joined", canonicalId: target, left: empty });
	assert.equal(files.has(empty), false);

	await assert.rejects(addAlias(db, hl("existing"), hl("existing")), SourceIdentityError);
	await assert.rejects(addAlias(db, hl("existing"), hl("z"), { offsetMs: -1 }), SourceIdentityError);
	await assert.rejects(addAlias(db, hl("existing"), hl("z"), { offsetMs: Number.NaN }), SourceIdentityError);
	await assert.rejects(addAlias(db, hl("existing"), hl("z"), { offsetMs: 3_000_000_000 }), SourceIdentityError);
});

test("unmerge gives the address a new id of its own, marked as split off", async () => {
	const { db, files } = identityDb();
	const id = await canonicalOf(db, hl("whole"));
	await addAlias(db, hl("whole"), hl("part-2"), { offsetMs: 60_000 });
	const out = await unmerge(db, hl("part-2"));
	assert.equal(out.outcome, "split");
	assert.ok(out.outcome === "split");
	assert.notEqual(out.canonicalId, id);
	assert.equal(out.previousId, id);
	assert.equal(out.aliasesLeft, 1);
	assert.equal(await canonicalOf(db, hl("part-2")), out.canonicalId);
	assert.equal(files.get(out.canonicalId)?.split_from, id);
	const [alias] = await aliasesOf(db, out.canonicalId);
	assert.equal(alias.offsetMs, 0);
	// Even an address alone on its file gets a new id: the old id's records may not be its own.
	const again = await unmerge(db, hl("part-2"));
	assert.ok(again.outcome === "split" && again.previousId === out.canonicalId && again.aliasesLeft === 0);
	assert.deepEqual(await unmerge(db, hl("nobody")), { outcome: "unknown" });
});

test("fingerprints: kept on the file; a merge needs the flag, the same owner and exactly one match", async () => {
	const { db, calls, mark } = identityDb();
	const facts = { sizeBytes: 1000, fingerprint: FP };
	const first = await setFingerprint(db, hl("orig"), facts, { userId: "user-1", env: {} });
	assert.equal(first.outcome, "set");
	assert.equal((await setFingerprint(db, hl("orig"), facts, { env: {} })).outcome, "unchanged");
	assert.equal((await setFingerprint(db, hl("orig"), { ...facts, durationMs: 61_000.4 }, { env: {} })).outcome, "set");
	assert.equal(calls.at(-1)?.args.p_duration_ms, 61_000);
	assert.equal((await setFingerprint(db, hl("orig"), { ...facts, sizeBytes: 1001 }, { env: {} })).outcome, "conflict");
	assert.equal((await setFingerprint(db, hl("orig"), { ...facts, fingerprint: FP2 }, { env: {} })).outcome, "conflict");

	// The flag is off: the same bytes stay two files.
	const off = await setFingerprint(db, hl("copy-1"), facts, { userId: "user-1", env: {} });
	assert.deepEqual([off.outcome, off.canonicalId === first.canonicalId], ["set", false]);
	assert.equal(calls.at(-1)?.args.p_merge, false);
	await removeAlias(db, hl("copy-1"));

	// On, but asked not to.
	const asked = await setFingerprint(db, hl("copy-2"), facts, { userId: "user-1", env: MERGE_ON, merge: false });
	assert.equal(asked.outcome, "set");
	assert.equal(calls.at(-1)?.args.p_merge, false);
	await removeAlias(db, hl("copy-2"));

	// On, another owner: never across accounts.
	const other = await setFingerprint(db, hl("theirs"), facts, { userId: "user-2", env: MERGE_ON });
	assert.deepEqual([other.outcome, other.canonicalId === first.canonicalId], ["set", false]);

	// On, same owner, one match: merged into it.
	const merged = await setFingerprint(db, hl("copy-3"), facts, { userId: "user-1", env: MERGE_ON });
	assert.deepEqual(merged, { outcome: "merged", canonicalId: first.canonicalId });
	assert.equal(calls.at(-1)?.args.p_merge, true);
	assert.equal(await canonicalOf(db, hl("copy-3")), first.canonicalId);

	// Something was made from the new address: not merged.
	mark("HighLevel", "indexed-copy");
	assert.equal((await setFingerprint(db, hl("indexed-copy"), facts, { userId: "user-1", env: MERGE_ON })).outcome, "set");

	// Two files of the owner match: not merged.
	const ambiguous = await setFingerprint(db, hl("copy-4"), facts, { userId: "user-1", env: MERGE_ON });
	assert.deepEqual([ambiguous.outcome, ambiguous.canonicalId === first.canonicalId], ["set", false]);

	// A part's bytes are a piece of the file: nothing is kept.
	await addAlias(db, hl("orig"), hl("orig-part-2"), { offsetMs: 30_000 });
	assert.deepEqual(await setFingerprint(db, hl("orig-part-2"), { sizeBytes: 500, fingerprint: FP2 }, { env: MERGE_ON }), {
		outcome: "part",
		canonicalId: first.canonicalId,
	});

	// An unmerged address never merges back.
	await addAlias(db, hl("orig"), hl("wrongly-joined"), { userId: "user-1" });
	const split = await unmerge(db, hl("wrongly-joined"));
	const kept = await setFingerprint(db, hl("wrongly-joined"), facts, { userId: "user-1", env: MERGE_ON });
	assert.ok(split.outcome === "split");
	assert.deepEqual(kept, { outcome: "set", canonicalId: split.canonicalId });

	// The lookup is per owner and needs one.
	const before = calls.length;
	assert.deepEqual(await findByFingerprint(db, facts, null), []);
	assert.deepEqual(await findByFingerprint(db, facts, "  "), []);
	assert.equal(calls.length, before, "no call without an owner");
	assert.ok((await findByFingerprint(db, facts, "user-1")).includes(first.canonicalId));
	assert.deepEqual(await findByFingerprint(db, facts, "user-3"), []);

	for (const bad of [
		{ sizeBytes: 1000, fingerprint: FP.toUpperCase() },
		{ sizeBytes: 1000, fingerprint: FP.slice(1) },
		{ sizeBytes: 0, fingerprint: FP },
		{ sizeBytes: 1.5, fingerprint: FP },
		{ sizeBytes: 1000, fingerprint: FP, durationMs: -1 },
	]) {
		await assert.rejects(setFingerprint(db, hl("orig"), bad, { env: {} }), SourceIdentityError);
	}
	await assert.rejects(findByFingerprint(db, { sizeBytes: 1000, fingerprint: "nope" }, "user-1"), SourceIdentityError);
});

test("the flag, the fingerprint format and the address key", async () => {
	assert.equal(fingerprintMergeOn({}), false);
	assert.equal(fingerprintMergeOn({ SOURCE_IDENTITY_FINGERPRINT_MERGE: "1" }), true);
	assert.equal(fingerprintMergeOn({ SOURCE_IDENTITY_FINGERPRINT_MERGE: " TRUE " }), true);
	assert.equal(fingerprintMergeOn({ SOURCE_IDENTITY_FINGERPRINT_MERGE: "0" }), false);
	assert.equal(fingerprintMergeOn({ SOURCE_IDENTITY_FINGERPRINT_MERGE: "yes" }), false);
	// What lib/source/bundle/fingerprint.ts makes is what this keeps.
	const made = await sampledFingerprint(new Blob([new Uint8Array(4096).fill(7)]));
	assert.ok(isSampledFingerprint(made));
	assert.equal(isSampledFingerprint(FP.toUpperCase()), false);
	assert.equal(isSampledFingerprint(42), false);
	assert.notEqual(addressKey({ provider: "a:b", fileId: "c" }), addressKey({ provider: "a", fileId: "b:c" }));
});

test("a deadlock or serialization failure is tried once more; other errors are thrown with their code", async () => {
	const once = identityDb({ failures: [{ fn: "source_file_ids", code: "40P01" }] });
	assert.match(await canonicalOf(once.db, hl("a")), /^[0-9a-f-]{36}$/);
	assert.equal(once.calls.length, 2);

	const twice = identityDb({
		failures: [
			{ fn: "source_file_add_alias", code: "40001" },
			{ fn: "source_file_add_alias", code: "40001" },
		],
	});
	await assert.rejects(addAlias(twice.db, hl("a"), hl("b")), (e: unknown) => e instanceof SourceIdentityError && e.code === "40001");
	assert.equal(twice.calls.length, 2);

	const denied = identityDb({ failures: [{ fn: "source_file_unmerge", code: "42501" }] });
	await assert.rejects(unmerge(denied.db, hl("a")), (e: unknown) => e instanceof SourceIdentityError && e.code === "42501");
	assert.equal(denied.calls.length, 1);
});

test("file identity is for the service role only", () => {
	for (const table of ["source_files", "source_file_aliases"]) {
		const about = schemaTableStatements(table);
		assert.ok(about.includes(`ALTER TABLE "public"."${table}" ENABLE ROW LEVEL SECURITY;`), `${table} has row level security`);
		assert.doesNotMatch(about, /^CREATE POLICY /m, `${table} has no policy`);
		const grants = privilegeLines("TABLE", table);
		assert.ok(grants.length > 0);
		for (const line of grants) assert.equal(line, `GRANT ALL ON TABLE "public"."${table}" TO "service_role";`);
	}
	const names = [...SIGNATURES.keys()];
	assert.equal(names.length, 8);
	for (const name of names) {
		const sql = schemaFunction(name);
		assert.doesNotMatch(sql, /SECURITY DEFINER/i, name);
		assert.match(sql, /^ {4}SET "search_path" TO ''$/m, name);
		const lines = privilegeLines("FUNCTION", name);
		assert.ok(lines.some((line) => /^REVOKE ALL ON FUNCTION "public"\."\w+"\(.*\) FROM PUBLIC;$/.test(line)), `${name} is revoked from public`);
		const grants = lines.filter((line) => line.startsWith("GRANT "));
		assert.ok(grants.length > 0, `${name} is granted`);
		for (const line of grants) assert.match(line, /^GRANT ALL ON FUNCTION "public"\."\w+"\(.*\) TO "service_role";$/, name);
	}
});

/** The (table, column) pairs storage_ref_columns() lists. */
function refPairs(sql: string): Set<string> {
	return new Set([...sql.matchAll(/\('(\w+)', '(\w+)'\)/g)].map((m) => `${m[1]}.${m[2]}`));
}

test("a move's list has voices, cards and links, and no column of a dropped table", () => {
	const listed = refPairs(schemaFunction("storage_ref_columns"));
	// The project tables were dropped; their columns left the list with them.
	const droppedTables = new Set(["projects", "project_source_videos", "project_clip_queue", "project_media_items"]);
	assert.deepEqual([...listed].filter((pair) => droppedTables.has(pair.split(".")[0])), []);
	for (const pair of [
		"source_speakers.provider_file_id",
		"source_speaker_turns.provider_file_id",
		"source_speaker_parts.provider_file_id",
		"source_cards.provider_file_id",
		"source_card_signposts.provider_file_id",
		"source_card_signposts.key",
		"source_card_builds.provider_file_id",
		"clip_links.a_file_id",
		"clip_links.b_file_id",
		"source_person_links.key",
	]) {
		assert.ok(listed.has(pair), pair);
	}
	const lines = privilegeLines("FUNCTION", "storage_ref_columns");
	assert.ok(lines.includes('REVOKE ALL ON FUNCTION "public"."storage_ref_columns"() FROM PUBLIC;'));
	for (const line of lines.filter((l) => l.startsWith("GRANT "))) assert.equal(line, 'GRANT ALL ON FUNCTION "public"."storage_ref_columns"() TO "service_role";');
});
