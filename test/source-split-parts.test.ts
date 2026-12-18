/**
 * Split parts as one file.
 *
 *   - The two functions of supabase/schema.sql (source_file_join_parts,
 *     source_file_part_spans): for the service role only.
 *   - The two as the identity model plays them
 *     (test/helpers/identity-db.ts, checked against the schema's names;
 *     the SQL itself was run in PGlite against the same cases): the explicit
 *     join of an earlier upload's parts (joinSplitParts) and the spans the
 *     store gate reads in one call (partSpansOf).
 *   - The manifest read by lib/source/part-time.ts and by the SQL alike.
 *   - A new upload's parts joining as its manifest is saved
 *     (identitySplitParts, SOURCE_IDENTITY_WRITE on and off), and the two
 *     routes that save a manifest.
 *   - scripts/join-split-parts.ts: what it reads, what it joins, its ledger.
 *
 *   pnpm exec tsx --test test/source-split-parts.test.ts
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	addAlias,
	addressKey,
	canonicalOf,
	joinSplitParts,
	partSpansOf,
	type SourceAddress,
	SourceIdentityError,
	setFingerprint,
	unmerge,
} from "../lib/source/identity";
import { identitySplitParts } from "../lib/source/identity-write";
import { partsOfManifest } from "../lib/source/part-time";
import {
	type AliasRow,
	addressesOf,
	describeJoin,
	fileState,
	JOIN_STATE_SQL,
	ledgerDone,
	type ManifestRow,
	selectForJoin,
} from "../scripts/join-split-parts";
import { identityDb, PARTS_SIGNATURES, privilegeLines } from "./helpers/identity-db";
import { schemaFunction } from "./helpers/schema-sql";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const HL = "HighLevel";
const hl = (fileId: string): SourceAddress => ({ provider: HL, fileId });
const U = "11111111-2222-4333-8444-555555555555";
const OTHER_USER = "99999999-8888-4777-8666-555555555555";
const FP = "0123456789abcdef0123456789abcdef";
const FLAG = "SOURCE_IDENTITY_WRITE";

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

/** Run with SOURCE_IDENTITY_WRITE on or off, and put it back after. */
async function withFlag<T>(on: boolean, fn: () => Promise<T>): Promise<T> {
	const before = process.env[FLAG];
	if (on) process.env[FLAG] = "1";
	else delete process.env[FLAG];
	try {
		return await fn();
	} finally {
		if (before === undefined) delete process.env[FLAG];
		else process.env[FLAG] = before;
	}
}

/** What `fn` returns, and the console.warn lines it wrote. */
async function quietly<T>(fn: () => Promise<T>): Promise<{ result: T; warned: string[] }> {
	const warned: string[] = [];
	const original = console.warn;
	console.warn = (...args: unknown[]) => {
		warned.push(args.map(String).join(" "));
	};
	try {
		return { result: await fn(), warned };
	} finally {
		console.warn = original;
	}
}

type Model = ReturnType<typeof identityDb>;
const aliasOf = (model: Model, a: SourceAddress) => model.aliases.get(addressKey(a));
const fns = (model: Model, from = 0) => model.calls.slice(from).map((c) => c.fn);

test("the split parts functions are for the service role only", () => {
	const names = [...PARTS_SIGNATURES.keys()].sort();
	assert.deepEqual(names, ["source_file_join_parts", "source_file_part_spans"]);
	for (const n of names) {
		const sql = schemaFunction(n);
		assert.equal(sql.match(/^CREATE OR REPLACE FUNCTION /gm)?.length, 1, `${n} has one definition`);
		assert.match(sql, /^ {4}SET "search_path" TO ''$/m, n);
		assert.doesNotMatch(sql, /SECURITY DEFINER/i, n);
		assert.doesNotMatch(sql, /information_schema/, n);
		const lines = privilegeLines("FUNCTION", n);
		assert.ok(lines.some((line) => /^REVOKE ALL ON FUNCTION "public"\."\w+"\(.*\) FROM PUBLIC;$/.test(line)), `${n} is revoked from public`);
		const grants = lines.filter((line) => line.startsWith("GRANT "));
		assert.ok(grants.length > 0, `${n} is granted`);
		for (const line of grants) assert.match(line, /^GRANT ALL ON FUNCTION "public"\."\w+"\(.*\) TO "service_role";$/, n);
	}
	assert.match(
		schemaFunction("source_file_part_spans"),
		/"source_file_part_spans"\("p_providers" "text"\[\], "p_file_ids" "text"\[\]\) RETURNS TABLE\([^)]*\)\n {4}LANGUAGE "plpgsql" STABLE\n {4}SET "search_path" TO ''\n/,
	);
});

test("a manifest that proves nothing joins nothing, and names nothing", async () => {
	const refused = async (raw: unknown, first = "a1") => {
		const model = identityDb();
		if (raw !== null) model.manifest(HL, first, raw);
		const out = await joinSplitParts(model.db, hl(first));
		assert.equal(model.aliases.size, 0, "nothing named");
		return out;
	};
	assert.deepEqual(await refused(null), { outcome: "refused", reason: "no-manifest", canonicalId: null });
	assert.deepEqual(await refused({ parts: [{ fileId: "a1", startSec: 0 }] }), { outcome: "refused", reason: "single", canonicalId: null });
	assert.deepEqual(await refused(manifestOf(["a1.part1of2", "a1.part2of2"], [0, 600])), { outcome: "refused", reason: "not-own", canonicalId: null }, "a re-chunk");
	assert.deepEqual(await refused(manifestOf(["a1", "a2", "a3"], [0, 900, 600])), { outcome: "refused", reason: "bad", canonicalId: null });

	// Part 1 is itself a part of another file: refused, with that file named.
	const model = identityDb();
	await addAlias(model.db, hl("x1"), hl("a1"), { offsetMs: 5000 });
	model.manifest(HL, "a1", manifestOf(["a1", "a2"], [0, 600]));
	const x1 = await canonicalOf(model.db, hl("x1"));
	assert.deepEqual(await joinSplitParts(model.db, hl("a1")), { outcome: "refused", reason: "part", canonicalId: x1 });
	assert.equal(aliasOf(model, hl("a2")), undefined);
	await assert.rejects(joinSplitParts(model.db, hl(" ")), SourceIdentityError);
});

test("the join: parts nobody named, parts indexed on their own, a part with no id; rows made from them are untouched", async () => {
	const model = identityDb();
	const starts = [0, 1437.3466666666666, 2874.6933333333332, 4000, 5000, 6000.5];
	const manifest = manifestOf(["talk", "p2", "p3", "p4", undefined, " p6 "], starts);
	model.manifest(HL, "talk", manifest);
	model.mark(HL, "p2"); // indexed on its own, never named
	await canonicalOf(model.db, hl("p3"));
	model.mark(HL, "p3"); // named, indexed on its own
	const oldP3 = await canonicalOf(model.db, hl("p3"));
	const oldP4 = await canonicalOf(model.db, hl("p4")); // named, nothing made from it
	const derivedBefore = [...model.derived].sort();
	const manifestsBefore = JSON.stringify([...model.manifests]);

	const out = await joinSplitParts(model.db, hl("talk"));
	assert.equal(out.outcome, "done");
	if (out.outcome !== "done") return;
	const talk = await canonicalOf(model.db, hl("talk"));
	assert.equal(out.canonicalId, talk);
	assert.deepEqual(
		out.parts.map((p) => [p.part, p.fileId, p.offsetMs, p.outcome, p.reason, p.otherCanonicalId]),
		[
			[2, "p2", 1_437_347, "joined", null, null],
			[3, "p3", 2_874_693, "joined", "kept", oldP3],
			[4, "p4", 4_000_000, "joined", null, oldP4],
			[5, null, 5_000_000, "skipped", "no-id", null],
			[6, "p6", 6_000_500, "joined", null, null],
		],
	);
	for (const [i, s] of starts.entries()) {
		if (i === 0 || i === 4) continue;
		const id = i === 5 ? "p6" : `p${i + 1}`;
		assert.deepEqual([aliasOf(model, hl(id))?.canonical_id, aliasOf(model, hl(id))?.offset_ms], [talk, Math.round(s * 1000)], id);
	}
	assert.ok(model.files.has(oldP3), "the file a part with records named before keeps its row");
	assert.ok(!model.files.has(oldP4), "an empty file with no address left is removed");
	assert.deepEqual([...model.derived].sort(), derivedBefore, "nothing made from a part is touched");
	assert.equal(JSON.stringify([...model.manifests]), manifestsBefore);
	const plan = partsOfManifest("talk", manifest);
	assert.ok(!("refused" in plan));
	assert.deepEqual(
		plan.parts.slice(1).map((p) => [p.part, p.fileId, p.offsetMs]),
		out.parts.filter((p) => p.outcome !== "skipped").map((p) => [p.part, p.fileId, p.offsetMs]),
		"the TS plan and the join agree",
	);
	assert.deepEqual(plan.skipped, [5]);

	// Again: nothing changes.
	const again = await joinSplitParts(model.db, hl("talk"));
	assert.ok(again.outcome === "done");
	assert.deepEqual(
		again.parts.map((p) => p.outcome),
		["already", "already", "already", "skipped", "already"],
	);

	// A part that names the file at another start is left as it was.
	const model2 = identityDb();
	await addAlias(model2.db, hl("b1"), hl("b2"), { offsetMs: 599_999 });
	model2.manifest(HL, "b1", manifestOf(["b1", "b2"], [0, 600]));
	const b = await joinSplitParts(model2.db, hl("b1"));
	assert.ok(b.outcome === "done");
	assert.deepEqual(
		b.parts.map((p) => [p.outcome, p.offsetMs]),
		[["offset-differs", 600_000]],
	);
	assert.equal(aliasOf(model2, hl("b2"))?.offset_ms, 599_999);
});

test("parts the join leaves: a shared file, one split off by hand, part 1 of another upload, another owner", async () => {
	const model = identityDb();
	await setFingerprint(model.db, hl("m1"), { sizeBytes: 10, fingerprint: FP }, { userId: U });
	await addAlias(model.db, hl("q2"), hl("q2-copy")); // q2's file has a copy
	await canonicalOf(model.db, hl("q3"));
	await unmerge(model.db, hl("q3")); // split off by hand
	await canonicalOf(model.db, hl("q4"));
	model.manifest(HL, "q4", manifestOf(["q4", "q4-b"], [0, 300])); // q4 is part 1 of another upload
	model.manifest(HL, "q5", manifestOf(["q5", "q5-b"], [0, 300])); // q5 too, never named
	await setFingerprint(model.db, hl("q6"), { sizeBytes: 11, fingerprint: FP }, { userId: OTHER_USER });
	await setFingerprint(model.db, hl("q7"), { sizeBytes: 12, fingerprint: FP }, { userId: U });
	model.manifest(HL, "m1", manifestOf(["m1", "q2", "q3", "q4", "q5", "q6", "q7"], [0, 100, 200, 300, 400, 500, 600]));
	const before = new Map([...model.aliases].map(([k, v]) => [k, { ...v }]));

	const out = await joinSplitParts(model.db, hl("m1"));
	assert.ok(out.outcome === "done");
	const m1 = await canonicalOf(model.db, hl("m1"));
	assert.deepEqual(
		out.parts.map((p) => [p.fileId, p.outcome, p.reason, p.otherCanonicalId]),
		[
			["q2", "conflict", "shared", before.get(addressKey(hl("q2")))?.canonical_id],
			["q3", "conflict", "split", before.get(addressKey(hl("q3")))?.canonical_id],
			["q4", "conflict", "manifest", before.get(addressKey(hl("q4")))?.canonical_id],
			["q5", "conflict", "manifest", null],
			["q6", "conflict", "owner", before.get(addressKey(hl("q6")))?.canonical_id],
			["q7", "joined", null, before.get(addressKey(hl("q7")))?.canonical_id],
		],
	);
	for (const id of ["q2", "q3", "q4", "q6"]) assert.deepEqual(aliasOf(model, hl(id)), before.get(addressKey(hl(id))), `${id} unchanged`);
	assert.equal(aliasOf(model, hl("q5")), undefined, "a part holding a manifest is not named by another's");
	assert.deepEqual([aliasOf(model, hl("q7"))?.canonical_id, aliasOf(model, hl("q7"))?.offset_ms], [m1, 600_000], "the same owner joins");
});

test("spans: each address's file, its start, the next part's start and the file's end, in one call per thousand", async () => {
	const model = identityDb();
	model.manifest(HL, "talk", manifestOf(["talk", "p2", "p3"], [0, 1437.3466666666666, 2874.6933333333332]));
	await joinSplitParts(model.db, hl("talk"));
	await addAlias(model.db, hl("talk"), { provider: "SharedStorage", fileId: "talk-copy" });
	await setFingerprint(model.db, hl("talk"), { sizeBytes: 3_000_000_000, fingerprint: FP, durationMs: 4_100_000 });
	await canonicalOf(model.db, hl("whole"));
	const talk = await canonicalOf(model.db, hl("talk"));
	const whole = await canonicalOf(model.db, hl("whole"));

	const from = model.calls.length;
	const spans = await partSpansOf(model.db, [hl("talk"), { provider: "SharedStorage", fileId: "talk-copy" }, hl("p2"), hl("p3"), hl("p3"), hl("whole"), hl("nobody")]);
	assert.deepEqual(fns(model, from), ["source_file_part_spans"]);
	assert.deepEqual(Object.fromEntries([...spans].map(([k, v]) => [k.replace("\u0000", " "), v])), {
		"HighLevel talk": { canonicalId: talk, offsetMs: 0, nextOffsetMs: 1_437_347, fileEndMs: 4_100_000 },
		"SharedStorage talk-copy": { canonicalId: talk, offsetMs: 0, nextOffsetMs: 1_437_347, fileEndMs: 4_100_000 },
		"HighLevel p2": { canonicalId: talk, offsetMs: 1_437_347, nextOffsetMs: 2_874_693, fileEndMs: 4_100_000 },
		"HighLevel p3": { canonicalId: talk, offsetMs: 2_874_693, nextOffsetMs: null, fileEndMs: 4_100_000 },
		"HighLevel whole": { canonicalId: whole, offsetMs: 0, nextOffsetMs: null, fileEndMs: null },
	});
	assert.equal((model.calls[from].args.p_providers as string[]).length, 6, "an address asked twice is sent once");

	const many = Array.from({ length: 2500 }, (_, i) => hl(`f${i}`));
	const before = model.calls.length;
	await partSpansOf(model.db, many);
	assert.deepEqual(
		model.calls.slice(before).map((c) => (c.args.p_providers as string[]).length),
		[1000, 1000, 500],
	);
	const missing = identityDb({ failures: [{ fn: "source_file_part_spans", code: "PGRST202" }] });
	await assert.rejects(partSpansOf(missing.db, [hl("a")]), (e: unknown) => e instanceof SourceIdentityError && e.code === "PGRST202");
});

test("the manifest is read alike by lib/source/part-time.ts and by source_file_join_parts", async () => {
	let seed = 7;
	const rand = () => {
		seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
		return seed / 2_147_483_648;
	};
	const pick = <T>(list: T[]): T => list[Math.floor(rand() * list.length)];
	const startsAt = [0, 0.0004, 0.0005, 1.0005, 2.675, 600, 600.0004, 1437.3466666666666, 2874.6933333333332, 2147483.647, 2147483.648, -1];
	const idsAt = ["p", "q", " r ", "", "  ", undefined, 7, "p"];
	let agreed = 0;
	for (let n = 0; n < 600; n++) {
		const count = 1 + Math.floor(rand() * 5);
		const parts: unknown[] = [];
		let start = 0;
		for (let i = 0; i < count; i++) {
			const entry: Record<string, unknown> = {};
			const id = i === 0 ? pick(["f", "f", "f", " f", "g"]) : pick(idsAt);
			if (id !== undefined) entry.fileId = typeof id === "string" && i > 0 ? `${id}${rand() < 0.8 ? i : ""}` : id;
			start = i === 0 ? pick([0, 0, 0, 0.0004, 0.0005]) : rand() < 0.85 ? start + pick([0.0004, 0.0005, 0.001, 600.0004, 1437.3466666666666]) : pick(startsAt);
			entry.startSec = rand() < 0.05 ? String(start) : start;
			parts.push(rand() < 0.02 ? "not an object" : entry);
		}
		const raw = rand() < 0.03 ? parts : { version: 1, parts };
		const plan = partsOfManifest("f", raw);
		const model = identityDb();
		model.manifest(HL, "f", raw);
		const out = await joinSplitParts(model.db, hl("f"));
		if ("refused" in plan) {
			assert.deepEqual([out.outcome, out.outcome === "refused" ? out.reason : null], ["refused", plan.refused], JSON.stringify(raw));
			continue;
		}
		assert.ok(out.outcome === "done", JSON.stringify(raw));
		assert.deepEqual(
			out.parts.filter((p) => p.outcome !== "skipped").map((p) => [p.part, p.fileId, p.offsetMs]),
			plan.parts.slice(1).map((p) => [p.part, p.fileId, p.offsetMs]),
			JSON.stringify(raw),
		);
		assert.deepEqual(
			out.parts.filter((p) => p.outcome === "skipped").map((p) => p.part),
			plan.skipped,
		);
		agreed++;
	}
	assert.ok(agreed > 100, `${agreed} manifests were joined, the rest refused alike`);
});

test("a new upload's parts join part 1's file as its manifest is saved, in order, at their starts", async () => {
	const manifest = manifestOf(["up1", "up1-p2", "up1-p3"], [0, 1437.3466666666666, 2874.6933333333332]);
	const model = identityDb();
	model.manifest(HL, "up1", manifest, U); // the route saves the row first
	model.hold(U, ["up1", "up1-p2", "up1-p3"]); // the writer's own My Files index lists every part
	const { result, warned } = await quietly(() =>
		withFlag(true, () => identitySplitParts(model.db, hl("up1"), manifest, { what: "split upload", userId: U }, { walk: null })),
	);
	assert.deepEqual(warned, []);
	assert.deepEqual(result, {
		parts: [
			{ part: 2, address: hl("up1-p2"), offsetMs: 1_437_347, outcome: "joined" },
			{ part: 3, address: hl("up1-p3"), offsetMs: 2_874_693, outcome: "joined" },
		],
	});
	assert.deepEqual(fns(model), ["source_file_ids", "source_file_add_alias", "source_file_add_alias"]);
	assert.equal(model.calls[0].args.p_create, false, "part 1 is looked up, not named, before the joins");
	assert.deepEqual(
		model.tableReads,
		["provider_file_index", "users"],
		"the parts are proven before anything is named: one read of the index, one of the writer's own folders (each part sits in their root)",
	);
	assert.deepEqual(
		model.calls.slice(1).map((c) => [c.args.p_from_file_id, c.args.p_file_id, c.args.p_offset_ms, c.args.p_user_id]),
		[
			["up1", "up1-p2", 1_437_347, U],
			["up1", "up1-p3", 2_874_693, U],
		],
		"a part its writer is known to hold carries the writer as its owner",
	);
	const up1 = await canonicalOf(model.db, hl("up1"));
	assert.deepEqual([aliasOf(model, hl("up1-p3"))?.canonical_id, aliasOf(model, hl("up1-p3"))?.offset_ms], [up1, 2_874_693]);

	// Parts kept in the writer's own storage are proven by their path; a part outside it stops the join, said without its path.
	const root = `${U}/my-files/talk`;
	const own = manifestOf([`${root}.mp4`, `${root}.part2of2.mp4`], [0, 600]);
	const model2 = identityDb();
	const included = (fileId: string) => ({ provider: "SharedStorage", fileId });
	await withFlag(true, () => identitySplitParts(model2.db, included(`${root}.mp4`), own, { what: "upload link", userId: U }, { walk: null }));
	assert.deepEqual(
		model2.calls.filter((c) => c.fn === "source_file_add_alias").map((c) => c.args.p_user_id),
		[U],
	);
	assert.deepEqual(model2.tableReads, [], "a path needs no index read");
	const foreign = manifestOf([`${root}.mp4`, `${OTHER_USER}/my-files/theirs.mp4`], [0, 600]);
	const model3 = identityDb();
	const refusedOwner = await quietly(() =>
		withFlag(true, () => identitySplitParts(model3.db, included(`${root}.mp4`), foreign, { what: "upload link", userId: U }, { walk: null })),
	);
	assert.deepEqual(refusedOwner.result, { refused: "owner", parts: [] });
	assert.deepEqual(fns(model3), [], "nothing asked");
	assert.match(refusedOwner.warned.join("\n"), /1 of 2 parts is not a file this account is known to hold \(part 2: a path outside this account's own storage\)/);
	assert.doesNotMatch(refusedOwner.warned.join("\n"), /theirs|talk|my-files\/|[0-9a-f]{8}-[0-9a-f]{4}/, "no path, name or account in the line");

	// Off: nothing is asked at all.
	const off = identityDb();
	assert.equal(await withFlag(false, () => identitySplitParts(off.db, hl("up1"), manifest, { what: "split upload", userId: U })), null);
	assert.equal(off.calls.length, 0);
	assert.deepEqual(off.tableReads, []);
});

test("a new upload's join refuses, leaves a part to the script, or stops, and never fails the upload", async () => {
	const on = <T>(fn: () => Promise<T>) => quietly(() => withFlag(true, fn));
	const noWalk = { walk: null };

	// A re-chunk's manifest, or none that holds together: nothing asked.
	const rechunk = identityDb();
	const r = await on(() => identitySplitParts(rechunk.db, hl("whole"), manifestOf(["whole.part1of2", "whole.part2of2"], [0, 600]), { what: "rechunk" }, noWalk));
	assert.deepEqual(r.result, { refused: "not-own", parts: [] });
	assert.equal(rechunk.calls.length, 0);
	assert.deepEqual(rechunk.tableReads, []);
	assert.equal(r.warned.length, 1);

	// No account wrote it: nothing proven, nothing asked.
	const anonymous = identityDb();
	const n = await on(() => identitySplitParts(anonymous.db, hl("n1"), manifestOf(["n1", "n2"], [0, 600]), { what: "split upload" }, noWalk));
	assert.deepEqual(n.result, { refused: "owner", parts: [] });
	assert.deepEqual([anonymous.calls.length, anonymous.tableReads.length], [0, 0]);
	assert.match(n.warned.join("\n"), /2 of 2 parts are not a file this account is known to hold \(part 1: no account wrote the manifest; part 2: no account wrote the manifest\)/);

	// Part 1 starts into another file.
	const part = identityDb();
	part.hold(U, ["a1", "a2"]);
	await addAlias(part.db, hl("x1"), hl("a1"), { offsetMs: 9000 });
	const from = part.calls.length;
	const p = await on(() => identitySplitParts(part.db, hl("a1"), manifestOf(["a1", "a2"], [0, 600]), { what: "split upload", userId: U }, noWalk));
	assert.deepEqual(p.result, { refused: "part", parts: [] });
	assert.deepEqual(fns(part, from), ["source_file_ids"]);

	// A part indexed before the manifest came answers derived; the next still joins; the script joins the first.
	const model = identityDb();
	const manifest = manifestOf(["d1", "d2", "d3"], [0, 600, 1200]);
	model.manifest(HL, "d1", manifest, U);
	model.hold(U, ["d1", "d2", "d3"]);
	model.mark(HL, "d2");
	const d = await on(() => identitySplitParts(model.db, hl("d1"), manifest, { what: "split upload", userId: U }, noWalk));
	assert.deepEqual(
		d.result?.parts.map((x) => [x.part, x.outcome, x.reason]),
		[
			[2, "conflict", "derived"],
			[3, "joined", undefined],
		],
	);
	assert.match(d.warned.join("\n"), /part 2 .* scripts\/join-split-parts\.ts can join it/);
	const later = await joinSplitParts(model.db, hl("d1"));
	assert.ok(later.outcome === "done");
	assert.deepEqual(
		later.parts.map((x) => [x.outcome, x.reason]),
		[
			["joined", "kept"],
			["already", null],
		],
	);

	// A failed call: the parts after it are not tried, and nothing is thrown.
	const failing = identityDb({ failures: [{ fn: "source_file_add_alias", code: "57014" }] });
	failing.hold(U, ["e1", "e2", "e3"]);
	const f = await on(() => identitySplitParts(failing.db, hl("e1"), manifestOf(["e1", "e2", "e3"], [0, 600, 1200]), { what: "split upload", userId: U }, noWalk));
	assert.deepEqual(f.result?.parts.map((x) => [x.part, x.outcome]), [[2, "failed"]]);
	assert.deepEqual(fns(failing), ["source_file_ids", "source_file_add_alias"]);
	assert.match(f.warned.join("\n"), /part 2 .* and the parts after it were not joined/);

	// The lookup itself failed: null, logged, nothing joined.
	const down = identityDb({ failures: [{ fn: "source_file_ids", code: "57014" }] });
	down.hold(U, ["g1", "g2"]);
	const g = await on(() => identitySplitParts(down.db, hl("g1"), manifestOf(["g1", "g2"], [0, 600]), { what: "split upload", userId: U }, noWalk));
	assert.equal(g.result, null);
	assert.deepEqual(fns(down), ["source_file_ids"]);
	assert.equal(g.warned.length, 1);

	// The index could not be read: null, logged, nothing asked.
	const blind = identityDb({ failTables: ["provider_file_index"] });
	const b = await on(() => identitySplitParts(blind.db, hl("h1"), manifestOf(["h1", "h2"], [0, 600]), { what: "split upload", userId: U }, noWalk));
	assert.equal(b.result, null);
	assert.deepEqual(fns(blind), []);
	assert.match(b.warned.join("\n"), /the file index could not be read/);
});

test("both routes that save a manifest join its parts only after the save succeeded, and never answer with an identity", () => {
	const transcripts = read("app/api/external-transcripts/route.ts");
	const saved = transcripts.indexOf("if (upsertError) {");
	const hooked = transcripts.indexOf(
		'await identitySplitParts(supabase, { provider, fileId: providerFileId }, parts, { what: "split upload", userId });',
	);
	assert.ok(saved > 0 && hooked > saved, "after the upsert's error return");
	assert.match(transcripts.slice(saved, hooked), /return Response\.json\(\{ error: upsertError\.message \}, \{ status: 500 \}\);[\s\S]*if \(parts !== undefined && parts !== null\) \{\s*$/);
	assert.match(transcripts, /if \(parts !== undefined\) \{\s*updates\.parts_json = parts;/, "the manifest it joins is the one saved");

	const link = read("app/api/upload-link/complete/route.ts");
	assert.match(link, /parts_json: partsJson,/);
	assert.match(
		link,
		/if \(!error\) \{\s*attached\.push\("manifest"\);[\s\S]*?await identitySplitParts\(supabase, \{ provider: sourceProvider, fileId: body\.fileId \}, partsJson, \{\s*what: "upload link",\s*userId: claims\.userId,\s*\}\);\s*\}/,
	);
	for (const source of [transcripts, link]) {
		assert.doesNotMatch(source, /=\s*await identitySplitParts/, "its answer is not kept, so it cannot reach a reply");
		assert.doesNotMatch(source, /from "@\/lib\/source\/identity"/);
	}
});

test("the join script: what it reads, which files it joins, its ledger", async () => {
	const model = identityDb();
	await addAlias(model.db, hl("x1"), hl("e1"), { offsetMs: 9000 }); // e1, part 1 below, is a part of x1's file
	const rows: ManifestRow[] = [];
	const save = (id: string, fileId: string, raw: unknown) => {
		model.manifest(HL, fileId, raw);
		rows.push({ id, provider: HL, provider_file_id: fileId, created_by: U, parts_json: raw });
	};
	save("00000001", "a1", manifestOf(["a1", "a2", "a3"], [0, 600, 1200])); // nothing named
	save("00000002", "b1", manifestOf(["b1", "b2", "b3"], [0, 600, 1200])); // b2 indexed on its own, b3 joined
	save("00000003", "c0", manifestOf(["c0.part1of2", "c0.part2of2"], [0, 600])); // a re-chunk
	save("00000004", "d1", manifestOf(["d1", "d2", undefined], [0, 600, 1200])); // joined, d2 at another start
	save("00000005", "e1", manifestOf(["e1", "e2"], [0, 600])); // part 1 is a part
	await canonicalOf(model.db, hl("b2"));
	model.mark(HL, "b2");
	await addAlias(model.db, hl("b1"), hl("b3"), { offsetMs: 1_200_000 });
	await addAlias(model.db, hl("d1"), hl("d2"), { offsetMs: 599_999 });

	const lookup = (provider: string, fileId: string): AliasRow | undefined => {
		const a = model.aliases.get(addressKey({ provider, fileId }));
		return a && { provider: a.provider, provider_file_id: a.provider_file_id, canonical_id: a.canonical_id, offset_ms: a.offset_ms, user_id: a.user_id };
	};
	const states = () => rows.map((row) => fileState(row, lookup));
	assert.deepEqual(
		addressesOf(rows).map((a) => a.fileId),
		["a1", "a2", "a3", "b1", "b2", "b3", "c0", "d1", "d2", "e1", "e2"],
		"part 1 and each part with an id, once; a refused manifest's parts are not read",
	);
	assert.deepEqual(
		states().map((s) => [s.row.provider_file_id, s.state, s.refused ?? null, s.parts.map((p) => p.now).join(" "), s.skipped.join(" ")]),
		[
			["a1", "to-join", null, "unnamed unnamed", ""],
			["b1", "to-join", null, "own-file joined", ""],
			["c0", "refused", "not-own", "", ""],
			["d1", "joined", null, "offset-differs", "3"],
			["e1", "part", null, "unnamed", ""],
		],
	);

	const all = states();
	assert.deepEqual(
		selectForJoin(all, { limit: 50, done: new Set() }).map((s) => s.row.provider_file_id),
		["a1", "b1"],
	);
	assert.deepEqual(
		selectForJoin(all, { limit: 1, done: new Set() }).map((s) => s.row.provider_file_id),
		["a1"],
	);
	const done = ledgerDone([
		JSON.stringify({ provider: HL, fileId: "a1", outcome: "failed", error: "timeout" }),
		JSON.stringify({ provider: HL, fileId: "a1", outcome: "done", parts: [] }),
		JSON.stringify({ provider: HL, fileId: "b1", outcome: "done", parts: [] }),
		JSON.stringify({ provider: HL, fileId: "b1", outcome: "failed", error: "timeout" }),
		JSON.stringify({ provider: HL, fileId: "c0", outcome: "refused", reason: "not-own" }),
		"",
		"{not json",
		JSON.stringify({ outcome: "done" }),
	]);
	assert.deepEqual([...done].sort(), [addressKey(hl("a1")), addressKey(hl("c0"))], "a later failure undoes done");
	assert.deepEqual(
		selectForJoin(all, { limit: 50, done }).map((s) => s.row.provider_file_id),
		["b1"],
	);
	assert.deepEqual(
		selectForJoin(all, { limit: 50, done, retry: true }).map((s) => s.row.provider_file_id),
		["a1", "b1"],
	);

	// --go: one call per file, then every part names part 1's file.
	const lines: string[] = [];
	for (const s of selectForJoin(all, { limit: 50, done: new Set() })) lines.push(describeJoin(await joinSplitParts(model.db, hl(s.row.provider_file_id))));
	assert.deepEqual(lines, ["2 joined", "1 joined kept, 1 already"]);
	assert.deepEqual(
		states().map((s) => s.state),
		["joined", "joined", "refused", "joined", "part"],
	);
	assert.equal(describeJoin({ outcome: "refused", reason: "part", canonicalId: null }), "refused (part)");
});

test("the join script reads in pages with timeouts, writes only through source_file_join_parts, and its SQL only reads", () => {
	const src = read("scripts/join-split-parts.ts");
	assert.match(src, /\.order\("id", \{ ascending: true \}\)\.limit\(PAGE\)/);
	assert.match(src, /\.gt\("id", after\)/);
	assert.match(src, /AbortSignal\.timeout\(REQUEST_MS\)/);
	assert.match(src, /\.in\("provider_file_id", ids\.slice\(i, i \+ ID_CHUNK\)\)/);
	assert.doesNotMatch(src, /\.(rpc|insert|update|upsert)\(|\.delete\(\)/);
	assert.doesNotMatch(src, /from\("information_schema/);
	assert.match(src, /if \(mode === "dry-run"\) \{[\s\S]*?continue;\s*\}[\s\S]*?joinSplitParts\(supabase,/, "--dry-run never reaches the join");

	assert.match(JOIN_STATE_SQL, /^-- [^\n]*\nbegin read only;\nset local statement_timeout = '\d+s';/);
	assert.match(JOIN_STATE_SQL, /\nrollback;\n$/);
	assert.doesNotMatch(JOIN_STATE_SQL, /information_schema|\b(insert|update|delete|create|alter|drop)\b/i);
	assert.match(JOIN_STATE_SQL, /floor\(\(e\.value ->> 'startSec'\)::float8 \* 1000 \+ 0\.5\)/, "the join's own rounding");
});
