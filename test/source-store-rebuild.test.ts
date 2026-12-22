/**
 * The store rebuilt from bundle files (lib/source/store/bundle-rebuild.ts,
 * scripts/rebuild-source-store.ts; plan safeguard F1), over the records
 * test's 30-minute file with vectors written by the app's writers:
 *
 *   - a bundle rebuilds a trial's namespaces whole: what they hold is what
 *     the store held when the bundle was written, ids and digests;
 *   - a verify names a missing, a changed and an extra record, and a changed
 *     or missing vector row, and writes nothing;
 *   - the live namespaces are written only when asked for and when the
 *     organization check says production; a trial's delete never reaches a
 *     live namespace.
 *
 * Text namespaces in test/helpers/text-store.ts (conditional writes,
 * deletes), the bundle's source vectors in look-store.ts's memoryStore
 * (counts). No network.
 *
 *   pnpm exec tsx --test test/source-store-rebuild.test.ts
 */

import { ns as accountNs } from "./helpers/store-account";
import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryBundleStorage, readFileBundle, VECTOR_SECTIONS, VECTOR_SPECS, writeFileBundle } from "../lib/source/store/bundle-files";
import {
	compareDigests,
	deleteTrialNamespaces,
	heldTextDigests,
	heldVectorDigests,
	isLiveNamespace,
	liveNamespaces,
	RebuildRefused,
	rebuildFile,
	rebuildTarget,
	type StoreNamespaces,
	trialNamespaces,
	vectorRowDigest,
	verifyFile,
} from "../lib/source/store/bundle-rebuild";
import { storeFileKey } from "../lib/source/store/look";
import { CARD_NAMESPACE, type SegmentRecord, TEXT_NAMESPACE } from "../lib/source/store/records";
import { turbopufferStore } from "../lib/source/store/store/tpuf";
import { resetStoreBreaker } from "../lib/source/store/turbopuffer";
import { ArgsError, parseRebuildArgs } from "../scripts/source-bundles/args";
import { ENV, seedVectors, VECTOR_COUNTS, worldRecords } from "./helpers/bundle-world";
import { memoryStore } from "./helpers/look-store";
import { ADDRESS, CANONICAL } from "./helpers/source-store-fixture";
import { textStore as sharedTextStore } from "./helpers/text-store";


/** The namespaces the store's requests named, as sent: the account's own (helpers/store-account.ts). */
const sentTo = new Set<string>();
/** The helper's store behind the account's names: it is handed each request under the name the code gave, so it keeps its records by that. */
function textStore() {
	const store = sharedTextStore();
	const fetch: typeof store.fetch = (url, init) => {
		sentTo.add(/\/v2\/namespaces\/([^/?]+)/.exec(url)?.[1] ?? "");
		return store.fetch(url.replace(/(\/v2\/namespaces\/)a[0-9a-f]{24}-/, "$1"), init);
	};
	return { ...store, fetch };
}

type Rec = Record<string, unknown>;

/** A bundle of the fixture's file, written from its records and the vectors the writers put in a store; `parts`: a split file's later parts, each with vectors of its own. */
async function bundled(parts: ReadonlyArray<{ provider: string; fileId: string }> = []) {
	resetStoreBreaker();
	const source = memoryStore();
	await seedVectors(source.fetch);
	for (const [i, part] of parts.entries()) await seedVectors(source.fetch, part, i + 2);
	const records = await worldRecords();
	const mem = memoryBundleStorage();
	await writeFileBundle({ canonicalId: CANONICAL, source: ADDRESS, parts }, records, { env: ENV, fetch: source.fetch, storage: mem.storage });
	const bundle = await readFileBundle(CANONICAL, { storage: mem.storage });
	assert.ok(bundle);
	return { source, records, bundle };
}

const upsert = (fake: ReturnType<typeof textStore>, namespace: string, rows: Rec[]) =>
	fake.fetch(`https://aws-us-east-1.turbopuffer.com/v2/namespaces/${namespace}`, { method: "POST", body: JSON.stringify({ upsert_rows: rows }) });

test("a bundle rebuilds a trial's namespaces as the store held them", async () => {
	const { source, records, bundle } = await bundled();
	const target = textStore();
	const ns = trialNamespaces("rebuild-test");
	const io = { env: ENV, fetch: target.fetch };
	const out = await rebuildFile(bundle, ns, io);
	assert.equal(out.records, records.length);
	assert.equal(out.written, records.length);
	assert.deepEqual(out.vectors, VECTOR_COUNTS);
	assert.equal(out.withoutVector, 0);
	// Only the trial's namespaces were written.
	assert.ok(target.namespaces().every((n) => n.startsWith("rebuild-test-")));
	// Each under the account's own name (helpers/store-account.ts): a trial is one account's.
	assert.ok(sentTo.has(accountNs(ns.text)) && sentTo.has(accountNs(ns.look)));
	assert.ok([...sentTo].every((n) => n.startsWith(accountNs("rebuild-test-"))), [...sentTo].join(", "));
	assert.ok(!target.namespaces().some(isLiveNamespace));

	const verify = await verifyFile(bundle, ns, io);
	assert.equal(verify.ok, true);
	assert.equal(verify.text.same, records.length);
	for (const name of VECTOR_SECTIONS) assert.equal(verify.vectors[name]?.same, VECTOR_COUNTS[name], name);

	// What the trial holds is what the store held: the same ids and digests, the records' and the vectors'.
	const key = bundle.manifest.key;
	const textA = new Map(records.map((r) => [r.id, ""]));
	const textB = await heldTextDigests(ns.text, key, io);
	assert.deepEqual([...textB.keys()].sort(), [...textA.keys()].sort());
	const sourceKey = await storeFileKey(ADDRESS.provider, ADDRESS.fileId);
	for (const name of VECTOR_SECTIONS) {
		const was = await heldVectorDigests(name, VECTOR_SPECS[name].namespace, sourceKey, { env: ENV, fetch: source.fetch });
		const now = await heldVectorDigests(name, ns[name], sourceKey, io);
		assert.equal(was.size, VECTOR_COUNTS[name]);
		assert.deepEqual(compareDigests(was, now), { expected: was.size, held: now.size, same: was.size, missing: [], changed: [], extra: [] }, name);
	}
	// Each vector namespace was made with its writer's schema.
	for (const name of VECTOR_SECTIONS) assert.deepEqual(target.schema(ns[name]), VECTOR_SPECS[name].schema, name);

	// A second rebuild writes no text row (each is skipped by its digest).
	const again = await rebuildFile(bundle, ns, io);
	assert.equal(again.written, 0);
});

test("a verify names a missing, a changed and an extra record, and changed or missing vectors, writing nothing", async () => {
	const { bundle } = await bundled();
	const target = textStore();
	const ns = trialNamespaces("verify-test");
	const io = { env: ENV, fetch: target.fetch };
	await rebuildFile(bundle, ns, io);

	const segments = bundle.records.filter((r): r is SegmentRecord => r.kind === "segment");
	const [gone, changed] = segments;
	const store = turbopufferStore({ ...io, textNamespace: ns.text, cardNamespace: ns.card });
	await store.deleteRecords(CANONICAL, [gone.id]);
	await store.putRecords([{ ...changed, text: `${changed.text} (edited)` }]);
	await store.putRecords([{ ...segments[2], id: `${segments[2].id.split(":")[0]}:sg:9999990-9999999`, t0_ms: 9_999_990, t1_ms: 9_999_999 }]);
	const extra = `${segments[2].id.split(":")[0]}:sg:9999990-9999999`;

	// A face's vector edited and a look window removed.
	const face = target.rows(ns.faces)[0];
	await upsert(target, ns.faces, [{ ...face, v: (face.v as number[]).map((x, i) => (i === 0 ? x + 0.25 : x)) }]);
	const look = target.rows(ns.look)[0];
	await target.fetch(`https://aws-us-east-1.turbopuffer.com/v2/namespaces/${ns.look}`, { method: "POST", body: JSON.stringify({ deletes: [look.id] }) });

	const writesBefore = target.requests.filter((r) => r.path === "").length;
	const v = await verifyFile(bundle, ns, io);
	assert.equal(target.requests.filter((r) => r.path === "").length, writesBefore, "a verify writes nothing");
	assert.equal(v.ok, false);
	assert.deepEqual(v.text.missing, [gone.id]);
	assert.deepEqual(v.text.changed, [changed.id]);
	assert.deepEqual(v.text.extra, [extra]);
	assert.equal(v.text.same, bundle.records.length - 2);
	assert.deepEqual(v.vectors.faces?.changed, [String(face.id)]);
	assert.deepEqual(v.vectors.look?.missing, [String(look.id)]);
	for (const name of ["appearance", "face-people", "appearance-people", "speakers"] as const) assert.equal(v.vectors[name]?.same, VECTOR_COUNTS[name], name);

	// Rebuilt again from the bundle, the trial is whole except the record the bundle never had.
	await rebuildFile(bundle, ns, io);
	const after = await verifyFile(bundle, ns, io);
	assert.deepEqual([after.text.missing, after.text.changed, after.text.extra], [[], [], [extra]]);
	assert.equal(after.vectors.faces?.changed.length, 0);
	assert.equal(after.vectors.look?.missing.length, 0);
});

test("a split file's later parts' vectors are rebuilt, and verified under their own keys", async () => {
	const part = { provider: ADDRESS.provider, fileId: "66f2a9c4e1b7d30012ab45ce" };
	const { bundle } = await bundled([part]);
	const target = textStore();
	const ns = trialNamespaces("split-test");
	const io = { env: ENV, fetch: target.fetch };
	const out = await rebuildFile(bundle, ns, io);
	for (const name of VECTOR_SECTIONS) assert.equal(out.vectors[name], 2 * VECTOR_COUNTS[name], name);
	assert.equal((await verifyFile(bundle, ns, io)).ok, true);

	// The part's voices go: the verify names them, and the source's stay the same.
	const partKey = await storeFileKey(part.provider, part.fileId);
	const gone = target
		.rows(ns.speakers)
		.filter((r) => r.file === partKey)
		.map((r) => String(r.id))
		.sort();
	assert.equal(gone.length, VECTOR_COUNTS.speakers);
	await target.fetch(`https://aws-us-east-1.turbopuffer.com/v2/namespaces/${ns.speakers}`, { method: "POST", body: JSON.stringify({ deletes: gone }) });
	const v = await verifyFile(bundle, ns, io);
	assert.equal(v.ok, false);
	assert.deepEqual(v.vectors.speakers?.missing, gone);
	assert.equal(v.vectors.speakers?.same, VECTOR_COUNTS.speakers);
});

test("a vector row's digest is its attributes and its vector at 32-bit precision", () => {
	const v = [0.1, 0.2, 0.30000001];
	const row = { id: "k:w:0", file: "k", model: "m", t0_ms: 0, t1_ms: 2000, look: v };
	assert.equal(vectorRowDigest(row, "look"), vectorRowDigest({ ...row, look: v.map(Math.fround), $dist: 0.5, vec: 0 }, "look"));
	assert.notEqual(vectorRowDigest(row, "look"), vectorRowDigest({ ...row, t1_ms: 2001 }, "look"));
	assert.notEqual(vectorRowDigest(row, "look"), vectorRowDigest({ ...row, look: [0.1, 0.2, 0.31] }, "look"));
	assert.deepEqual(
		compareDigests(
			new Map([
				["a", "1"],
				["b", "2"],
				["c", "3"],
			]),
			new Map([
				["a", "1"],
				["b", "9"],
				["d", "4"],
			]),
		),
		{ expected: 3, held: 3, same: 1, missing: ["c"], changed: ["b"], extra: ["d"] },
	);
});

test("the live namespaces are written only with --production and production's key; trials have names of their own", async () => {
	const stamp = "20261116t2000";
	const live = liveNamespaces();
	assert.equal(live.text, TEXT_NAMESPACE);
	assert.equal(live.card, CARD_NAMESPACE);
	for (const name of VECTOR_SECTIONS) assert.equal(live[name], VECTOR_SPECS[name].namespace);

	assert.throws(() => rebuildTarget({ write: true, production: true, into: null, org: "dev", stamp }), RebuildRefused);
	assert.throws(() => rebuildTarget({ write: true, production: true, into: null, org: "unknown", stamp }), RebuildRefused);
	assert.deepEqual(rebuildTarget({ write: true, production: true, into: null, org: "production", stamp }), { kind: "live", namespaces: live, prefix: null });
	assert.throws(() => rebuildTarget({ write: true, production: true, into: "x-trial", org: "production", stamp }), RebuildRefused);
	// Without --production a write goes to a trial of its own name.
	const trial = rebuildTarget({ write: true, production: false, into: null, org: "production", stamp });
	assert.equal(trial.kind, "trial");
	assert.equal(trial.prefix, `rebuild-${stamp}`);
	assert.ok(Object.values(trial.namespaces).every((n) => n.startsWith(`rebuild-${stamp}-`) && !isLiveNamespace(n)));
	// A verify reads the live namespaces unless told a trial, and needs no organization.
	assert.equal(rebuildTarget({ write: false, production: false, into: null, org: "unknown", stamp }).kind, "live");
	assert.equal(rebuildTarget({ write: false, production: true, into: null, org: "unknown", stamp }).kind, "live");
	assert.equal(rebuildTarget({ write: false, production: false, into: "rebuild-x", org: "unknown", stamp }).prefix, "rebuild-x");

	for (const bad of ["source", "source-text", "Rebuild", "ab", "a_b", "-x1", "x".repeat(49)]) assert.throws(() => trialNamespaces(bad), RebuildRefused, bad);

	// A trial's delete refuses a live namespace before it sends anything.
	const target = textStore();
	await assert.rejects(deleteTrialNamespaces(live as StoreNamespaces, { env: ENV, fetch: target.fetch }), RebuildRefused);
	assert.equal(target.requests.length, 0);
	await upsert(target, "gone-test-text", [{ id: "x", file: "k" }]);
	assert.deepEqual(await deleteTrialNamespaces(trialNamespaces("gone-test"), { env: ENV, fetch: target.fetch }), ["gone-test-text"]);
	assert.deepEqual(target.namespaces(), []);
});

test("the rebuild's command line", () => {
	assert.deepEqual(parseRebuildArgs(["--proof"]), { mode: "proof", files: 5, dir: null });
	assert.deepEqual(parseRebuildArgs(["--proof", "--files", "3", "--dir", ".tmp/p"]), { mode: "proof", files: 3, dir: ".tmp/p" });
	assert.deepEqual(parseRebuildArgs(["--delete-trial", "rebuild-x"]), { mode: "delete-trial", prefix: "rebuild-x" });
	assert.deepEqual(parseRebuildArgs(["--file", "a", "--file", "b", "--files", "b,c"]), { mode: "rebuild", ids: ["a", "b", "c"], fromDir: null, into: null, production: false });
	assert.deepEqual(parseRebuildArgs(["--verify", "--all", "--into", "rebuild-x", "--from-dir", "d"]), { mode: "verify", ids: "all", fromDir: "d", into: "rebuild-x", production: false });
	assert.deepEqual(parseRebuildArgs(["--all", "--production"]).mode, "rebuild");
	for (const bad of [[], ["--all", "--file", "a"], ["--all", "--production", "--into", "x"], ["--file"], ["--all", "--force"], ["--proof", "--files", "0"], ["--proof", "--files", "21"]]) {
		assert.throws(() => parseRebuildArgs(bad), ArgsError, bad.join(" "));
	}
});
