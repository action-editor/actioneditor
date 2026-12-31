/**
 * A split upload's parts in the uploader's own HighLevel location. A part
 * there is the author's when a location they may use
 * (lib/ghl/location-access.ts) lists it: our own listing of that location, or
 * HighLevel asked with that location's own token (lib/source/identity-write.ts
 * provePartsHeld, integrations/highlevel/own-location-files.ts askOwnLocations). HighLevel
 * is played by a fake that answers a location only for its own token.
 *
 *   - Own-location parts join, from our listing or from HighLevel's answer.
 *   - A part in a location the author may not use is refused, and
 *     that location is never asked; a location the client names is ignored,
 *     and a pipeline selection's index row is no proof.
 *   - A 429 leaves the manifest unjoined and retryable, at the save and in the
 *     join script, whose run stops asking after it.
 *   - The shared location keeps its own rule.
 *   - The store gate does not open a foreign part.
 *   - Everyone signed in at a location holds its files alike, and the other
 *     clients of its agency do not; an inactive location or an unfinished
 *     install holds nothing.
 *   - askOwnLocations: newest first, breadth first, bounded, reads only.
 *   - scripts/join-split-parts.ts: the run's lookups and --prove-joined.
 *   - scripts/split-parts-proof-report.ts: "needs a live check" apart from
 *     what nothing can prove, in TypeScript and in its SQL.
 *
 *   pnpm exec tsx --test test/source-split-parts-own-location.test.ts
 */

// First: it names the shared location (GHL_SHARED_LOCATION_ID) before the report script reads it into its SQL.
import "./helpers/shared-location";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
	type AskOptions,
	askOwnLocations,
	LIVE_SAVE_BUDGET,
	type MediaPage,
	type MediaPageRequest,
	mediaPage,
} from "../integrations/highlevel/own-location-files";
import type { ReachableSet } from "../lib/media/search/reachable";
import { type ReachableKey, reachableKeyOf } from "../lib/media/search/types";
import { addAlias, addressKey, canonicalOf, joinSplitParts, type SourceAddress } from "../lib/source/identity";
import { identitySplitParts, ownHighLevelLocations, type ProofDeps, provePartsHeld, unprovenNote } from "../lib/source/identity-write";
import { type GateDeps, storeGate } from "../lib/source/store/gate";
import { canonicalFileKey } from "../lib/source/store/records/ids";
import {
	type AliasRow,
	fileState,
	INDEX_ONLY,
	joinedPlaces,
	joinedUnproven,
	ledgerDone,
	type ManifestRow,
	proveManifest,
	provenLine,
	runLookups,
	selectForJoin,
} from "../scripts/join-split-parts";
import { joinWhy, LIVE_CHECK, LIVE_CHECK_PART_1, UNPROVEN_JOINS_SQL, unprovenJoins } from "../scripts/split-parts-proof-report";
import { identityDb, SHARED_LOCATION } from "./helpers/identity-db";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const HL = "HighLevel";
const hl = (fileId: string): SourceAddress => ({ provider: HL, fileId });
/** The uploader, a teammate at the uploader's location, a forger, the forger's victim, and a member of the shared location's connection. */
const U = "11111111-2222-4333-8444-555555555555";
const T = "22222222-3333-4444-8555-666666666666";
const F = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const V = "99999999-8888-4777-8666-555555555555";
const S = "33333333-4444-4555-8666-777777777777";
/** HighLevel locations: the uploader's own, the victim's, the forger's. */
const OWN = "locOwnUploader000001";
const OTHER = "locVictim00000000002";
const FORGER_LOC = "locForger00000000003";
const FLAG = "SOURCE_IDENTITY_WRITE";
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

type Model = ReturnType<typeof identityDb>;
const held = (proof: { held: Map<number, string> }) => Object.fromEntries(proof.held);

/** A manifest as the upload saves it (lib/upload/chunked.ts): keyframe starts, 180 s of overlap. */
function manifestOf(ids: string[], starts: number[]) {
	return {
		version: 1,
		totalDurationSec: starts[starts.length - 1] + 1200,
		parts: ids.map((fileId, i) => ({
			fileId,
			url: `https://media.example/${fileId}`,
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

/**
 * HighLevel's media library, as GET /medias/files answers it: a location
 * answers only for its own token (the model's ghl_locations row), newest
 * first, 100 a page, a folder's children when a parent is named and the
 * root's otherwise. `refuseWith` makes it answer a status instead.
 */
function fakeHighLevel(model: Model) {
	const items = new Map<string, Array<{ id: string; kind: "file" | "folder"; parent: string | null }>>();
	const requests: MediaPageRequest[] = [];
	let refuse: ((req: MediaPageRequest, n: number) => number | null) | null = null;
	const page: MediaPage = async (req) => {
		requests.push(req);
		const status = refuse?.(req, requests.length);
		if (status) return { ok: false, status };
		const row = model.locations.find((r) => r.location_id === req.locationId);
		if (!row || row.access_token !== req.token) return { ok: false, status: 401 };
		const rows = [...(items.get(req.locationId) ?? [])]
			.reverse()
			.filter((i) => i.kind === req.kind && i.parent === (req.parentId ?? null))
			.slice(req.offset, req.offset + req.limit)
			.map((i) => ({ _id: i.id, id: i.id, type: i.kind, name: `${i.id}.mp4`, ...(i.parent ? { parentId: i.parent } : {}) }));
		return { ok: true, rows };
	};
	return {
		page,
		requests,
		/** A file or folder in a location, newer than everything added before it. */
		add: (locationId: string, kind: "file" | "folder", id: string, parent: string | null = null) => {
			items.set(locationId, [...(items.get(locationId) ?? []), { id, kind, parent }]);
		},
		refuseWith: (fn: ((req: MediaPageRequest, n: number) => number | null) | null) => {
			refuse = fn;
		},
		/** A location's token by its ghl_locations row, as getValidLocationToken reads it. */
		token: async (rowId: string) => {
			const row = model.locations.find((r) => r.id === rowId);
			if (!row) throw new Error("GHL location not found");
			return String(row.access_token);
		},
		/** The locations asked, in order of first request. */
		asked: () => [...new Set(requests.map((r) => r.locationId))],
	};
}
type Fake = ReturnType<typeof fakeHighLevel>;

/** The own-location rule with HighLevel asked through the fake. */
const asking = (fake: Fake, opts: AskOptions = {}): NonNullable<ProofDeps["ownLocations"]> => ({
	ask: (locations, ids) => askOwnLocations(locations, ids, { page: fake.page, token: fake.token, ...opts }),
});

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

test("a split upload in the uploader's own location joins: our listing of it, or HighLevel asked with that location's own token", async () => {
	const model = identityDb();
	const fake = fakeHighLevel(model);
	const row = model.connect(U, OWN);
	const manifest = manifestOf(["own-1", "own-2", "own-3"], [0, 600, 1200]);
	model.manifest(HL, "own-1", manifest, U);
	model.listLocation(OWN, ["own-1"]); // browsed before: our listing holds part 1
	fake.add(OWN, "file", "own-1");
	fake.add(OWN, "folder", "Uploads");
	fake.add(OWN, "file", "own-3", "Uploads");
	fake.add(OWN, "file", "own-2"); // an upload link's part lands at the root (no folder given)

	const proof = await provePartsHeld(
		model.db,
		U,
		["own-1", "own-2", "own-3"].map((fileId, i) => ({ part: i + 1, provider: HL, fileId })),
		{ walk: null, ownLocations: asking(fake) },
	);
	assert.deepEqual([held(proof), proof.unproven, proof.unfinished], [{ 1: "location index", 2: "location", 3: "location" }, [], undefined]);
	assert.deepEqual(
		fake.requests.map((r) => [r.locationId, r.token, r.kind, r.parentId, r.offset, r.limit]),
		[
			[OWN, `token-${OWN}`, "file", null, 0, 1000],
			[OWN, `token-${OWN}`, "folder", null, 0, 1000],
			[OWN, `token-${OWN}`, "file", "Uploads", 0, 1000],
		],
		"newest root files, then the folders breadth first, each with the location's own token; stops once every part is found",
	);
	assert.deepEqual(await ownHighLevelLocations(model.db, U), [{ rowId: row, locationId: OWN }]);

	// The save joins it with the writer as the owner of each part.
	fake.requests.length = 0;
	const { result, warned } = await onQuietly(() =>
		identitySplitParts(model.db, hl("own-1"), manifest, { what: "upload link", userId: U }, { walk: null, ownLocations: asking(fake) }),
	);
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

	// Our listing alone proves it without a request.
	const listed = identityDb();
	const quiet = fakeHighLevel(listed);
	listed.connect(U, OWN);
	listed.listLocation(OWN, ["l-1", "l-2"]);
	const fromIndex = await provePartsHeld(listed.db, U, [{ part: 1, provider: HL, fileId: "l-1" }, { part: 2, provider: HL, fileId: "l-2" }], { walk: null, ownLocations: asking(quiet) });
	assert.deepEqual([held(fromIndex), quiet.requests.length], [{ 1: "location index", 2: "location index" }, 0]);
	assert.deepEqual([listed.tableReads[0], listed.tableReads.at(-1), listed.tableReads.filter((t) => t === "provider_file_index").length], ["provider_file_index", "provider_file_index", 2]);

	// A row our listing marked gone, or a folder of that id, proves nothing; HighLevel's answer has the last word.
	listed.listLocation(OWN, ["g-1"], { gone: true });
	listed.listLocation(OWN, ["f-1"], { type: "folder" });
	quiet.add(OWN, "folder", "f-1");
	const stale = await provePartsHeld(listed.db, U, [{ part: 1, provider: HL, fileId: "g-1" }, { part: 2, provider: HL, fileId: "f-1" }], { walk: null, ownLocations: asking(quiet) });
	assert.deepEqual(stale.unproven, [
		{ part: 1, why: "not listed" },
		{ part: 2, why: "not listed" },
	]);
});

test("a part in a location the author has no connection to is refused and never asked about; a location the client names and a selection's index row prove nothing", async () => {
	const model = identityDb();
	const fake = fakeHighLevel(model);
	model.connect(U, OWN);
	model.connect(V, OTHER);
	fake.add(OWN, "file", "u-1");
	fake.add(OTHER, "file", "v-2");
	model.listLocation(OTHER, ["v-2"]); // our listing of the victim's location holds it
	model.hold(U, ["v-2"], { provider: HL, location: OTHER }); // a pipeline selection: the browser's word, under U's own id
	model.hold(U, ["v-2"], { provider: HL, location: OWN });
	// The client names the victim's location every way a manifest can carry it.
	const base = manifestOf(["u-1", "v-2"], [0, 600]);
	const manifest = {
		...base,
		locationId: OTHER,
		altId: OTHER,
		parts: base.parts.map((p, i) => (i === 1 ? { ...p, url: `https://storage.googleapis.com/msgsndr/${OTHER}/media/v-2.mp4`, locationId: OTHER } : p)),
	};
	model.manifest(HL, "u-1", manifest, U);

	const { result, warned } = await onQuietly(() =>
		identitySplitParts(model.db, hl("u-1"), manifest, { what: "upload link", userId: U }, { walk: null, ownLocations: asking(fake) }),
	);
	assert.deepEqual(result, { refused: "owner", parts: [] });
	assert.deepEqual([model.calls, model.aliases.size], [[], 0]);
	assert.deepEqual(warned, [
		"[source-identity] upload link: the parts of a split upload (HighLevel) were not joined: 1 of 2 parts is not a file this account is known to hold (part 2: not listed among its files)",
	]);
	assert.deepEqual(fake.asked(), [OWN], "only the author's own location is asked");
	assert.ok(fake.requests.every((r) => r.token === `token-${OWN}`));
	assert.doesNotMatch(warned.join("\n"), /u-1|v-2|loc[A-Z]|[0-9a-f]{8}-[0-9a-f]{4}-/, "no file id, location or account in the line");

	// The proof takes no location from its caller at all: the same answer whichever location the manifest named.
	const proof = await provePartsHeld(model.db, U, [{ part: 1, provider: HL, fileId: "v-2" }], { walk: null, ownLocations: { ask: null } });
	assert.deepEqual(proof.unproven, [{ part: 1, why: "location unasked" }], "an own location exists: HighLevel could be asked, but only about it");

	// The victim, who holds that location, proves the same id.
	const theirs = await provePartsHeld(model.db, V, [{ part: 1, provider: HL, fileId: "v-2" }], { walk: null, ownLocations: asking(fake) });
	assert.deepEqual(held(theirs), { 1: "location index" });

	// An author with no location of their own: nothing is asked, as before.
	fake.requests.length = 0;
	const none = await provePartsHeld(model.db, F, [{ part: 1, provider: HL, fileId: "v-2" }], { walk: null, ownLocations: asking(fake) });
	assert.deepEqual([none.unproven, fake.requests.length], [[{ part: 1, why: "not listed" }], 0]);
});

test("a 429 leaves the manifest unjoined and retryable: at the save, in the join script's ledger, and the run stops asking", async () => {
	const model = identityDb();
	const fake = fakeHighLevel(model);
	model.connect(U, OWN);
	fake.add(OWN, "file", "r-1");
	fake.add(OWN, "file", "r-2");
	const manifest = manifestOf(["r-1", "r-2"], [0, 600]);
	model.manifest(HL, "r-1", manifest, U);
	fake.refuseWith(() => 429);

	const save = await onQuietly(() =>
		identitySplitParts(model.db, hl("r-1"), manifest, { what: "split upload", userId: U }, { walk: null, ownLocations: asking(fake) }),
	);
	assert.deepEqual(save.result, { refused: "owner", parts: [] });
	assert.deepEqual([model.calls, model.aliases.size, fake.requests.length], [[], 0, 1]);
	assert.deepEqual(save.warned, [
		"[source-identity] split upload: the parts of a split upload (HighLevel) were not joined: 2 of 2 parts are not a file this account is known to hold (part 1: HighLevel did not finish answering about its own locations, so a later try can prove it; part 2: HighLevel did not finish answering about its own locations, so a later try can prove it); HighLevel: HighLevel answered 429 (rate limit)",
	]);

	// The script, still rate limited: unproven in the ledger, so --retry asks again; the run asks HighLevel nothing more.
	const row: ManifestRow = { id: "00000001", provider: HL, provider_file_id: "r-1", created_by: U, parts_json: manifest };
	const later: ManifestRow = { id: "00000002", provider: HL, provider_file_id: "r-1", created_by: U, parts_json: manifest };
	const lookup = (provider: string, fileId: string): AliasRow | undefined => {
		const a = model.aliases.get(addressKey({ provider, fileId }));
		return a && { provider: a.provider, provider_file_id: a.provider_file_id, canonical_id: a.canonical_id, offset_ms: a.offset_ms, user_id: a.user_id };
	};
	const s = fileState(row, lookup);
	assert.equal(s.state, "to-join");
	const live = { askLocations: true, walkMyFiles: false, budget: 40, maxLocations: 5 };
	const limited = runLookups(model.db, live, { ask: (l, ids, o) => askOwnLocations(l, ids, { ...o, page: fake.page, token: fake.token }) });
	const first = await proveManifest(model.db, s, limited.deps);
	assert.deepEqual(first.unproven.map((u) => u.why), ["location unfinished", "location unfinished"]);
	assert.equal(first.unfinished, "HighLevel answered 429 (rate limit)");
	const asked = fake.requests.length;
	const again = await proveManifest(model.db, fileState(later, lookup), limited.deps);
	assert.deepEqual([again.unproven.map((u) => u.why), fake.requests.length], [["location unfinished", "location unfinished"], asked], "one 429 stops the run's asking");
	assert.deepEqual([limited.requests(), limited.stopped()], [1, "HighLevel answered 429 (rate limit)"]);
	const done = ledgerDone([JSON.stringify({ provider: HL, fileId: "r-1", outcome: "unproven", unproven: first.unproven })]);
	assert.deepEqual(selectForJoin([s], { limit: 50, done }), []);
	assert.deepEqual(selectForJoin([s], { limit: 50, done, retry: true }), [s]);

	// Without --ask-locations the script says HighLevel was not asked.
	const indexOnly = await proveManifest(model.db, s);
	assert.deepEqual(indexOnly.unproven.map((u) => u.why), ["location unasked", "location unasked"]);
	assert.match(unprovenNote(indexOnly, 2), /part 1: not in our listing of its own HighLevel locations, and HighLevel was not asked/);
	assert.deepEqual(INDEX_ONLY, { walk: null, ownLocations: { ask: null } });

	// A later run, HighLevel answering: proven, then joined.
	fake.refuseWith(null);
	const next = runLookups(model.db, live, { ask: (l, ids, o) => askOwnLocations(l, ids, { ...o, page: fake.page, token: fake.token }) });
	const proof = await proveManifest(model.db, s, next.deps);
	assert.deepEqual([held(proof), proof.unproven, next.requests()], [{ 1: "location", 2: "location" }, [], 1]);
	const out = await joinSplitParts(model.db, hl("r-1"));
	assert.deepEqual(joinedUnproven(out, s, proof), []);
	assert.equal(model.aliases.get(addressKey(hl("r-2")))?.canonical_id, await canonicalOf(model.db, hl("r-1")));
});

test("the shared location keeps its own rule: its My Files rows alone, never an own-location listing or HighLevel's answer about it", async () => {
	const model = identityDb();
	const fake = fakeHighLevel(model);
	model.connect(S, SHARED_LOCATION); // support@ is on the shared location's connection
	model.connect(U, OWN);
	fake.add(SHARED_LOCATION, "file", "victim-in-shared");
	model.listLocation(SHARED_LOCATION, ["victim-in-shared"]);
	model.hold(V, ["victim-in-shared"]); // the victim's My Files lists it

	assert.deepEqual(await ownHighLevelLocations(model.db, S), [], "the shared location is no one's own");
	const proof = await provePartsHeld(model.db, S, [{ part: 1, provider: HL, fileId: "victim-in-shared" }], { walk: null, ownLocations: asking(fake) });
	assert.deepEqual([proof.unproven, fake.requests.length], [[{ part: 1, why: "not listed" }], 0]);

	// A SharedStorage part is in the shared location by its name: no own location answers for it.
	fake.add(OWN, "file", "ss-1");
	model.listLocation(OWN, ["ss-1"]);
	model.tableReads.length = 0;
	const shared = await provePartsHeld(model.db, U, [{ part: 1, provider: "SharedStorage", fileId: "ss-1" }], { walk: null, ownLocations: asking(fake) });
	assert.deepEqual([shared.unproven, fake.requests.length, model.tableReads], [[{ part: 1, why: "not listed" }], 0, ["provider_file_index"]]);

	// My Files still proves both providers, as before.
	model.hold(U, ["ss-1"]);
	const mine = await provePartsHeld(model.db, U, [{ part: 1, provider: "SharedStorage", fileId: "ss-1" }, { part: 2, provider: HL, fileId: "ss-1" }], { walk: null, ownLocations: asking(fake) });
	assert.deepEqual([held(mine), fake.requests.length], [{ 1: "index", 2: "index" }, 0]);
});

test("the store gate never opens a part a forger's own location does not hold", async () => {
	const model = identityDb();
	const fake = fakeHighLevel(model);
	model.connect(F, FORGER_LOC);
	model.connect(V, OTHER);
	fake.add(FORGER_LOC, "file", "forger-clip");
	fake.add(OTHER, "file", "victim-talk");
	model.listLocation(FORGER_LOC, ["forger-clip"]); // the forger browsed their own location
	model.listLocation(OTHER, ["victim-talk"]);
	const forged = manifestOf(["forger-clip", "victim-talk"], [0, 600]);
	model.manifest(HL, "forger-clip", forged, F);
	await canonicalOf(model.db, hl("victim-talk")); // the victim's file, indexed on its own

	const { result } = await onQuietly(() =>
		identitySplitParts(model.db, hl("forger-clip"), forged, { what: "split upload", userId: F }, { walk: null, ownLocations: asking(fake) }),
	);
	assert.deepEqual(result, { refused: "owner", parts: [] });
	assert.deepEqual(fake.asked(), [FORGER_LOC]);
	const forgerKey = await canonicalFileKey(await canonicalOf(model.db, hl("forger-clip")));
	const victimKey = await canonicalFileKey(await canonicalOf(model.db, hl("victim-talk")));
	assert.notEqual(forgerKey, victimKey);
	const scope = await storeGate(model.db as unknown as SupabaseClient, F, {}, { reach: reaching([hl("forger-clip")]) });
	assert.deepEqual([...scope.files.keys()], [forgerKey]);
	assert.deepEqual(scope.files.get(forgerKey)?.addresses.map((a) => `${a.fileId}@${a.offsetMs}`), ["forger-clip@0"]);

	// Had the hook joined it (before the proof), the gate would open the victim's part: the report lists that join.
	await addAlias(model.db, hl("forger-clip"), hl("victim-talk"), { offsetMs: 600_000 });
	assert.deepEqual(
		(await unprovenJoins(model.db)).map((r) => [r.firstId, r.part, r.fileId, r.author, r.why]),
		[["forger-clip", 2, "victim-talk", F, LIVE_CHECK]],
		"the forger has a location of their own, so HighLevel decides: it does not list the victim's file",
	);
	const rechecked = await provePartsHeld(model.db, F, [{ part: 1, provider: HL, fileId: "forger-clip" }, { part: 2, provider: HL, fileId: "victim-talk" }], { walk: null, ownLocations: asking(fake) });
	assert.deepEqual([held(rechecked), rechecked.unproven], [{ 1: "location index" }, [{ part: 2, why: "not listed" }]]);
});

test("everyone signed in at a location holds its files alike, newest location first; another client of its agency, an inactive location or an unfinished install holds nothing", async () => {
	const model = identityDb();
	const older = model.connect(U, "locOlder000000000001");
	const own = model.connect(U, OWN, { agency: "the-agency" });
	model.connect(T, OWN); // a teammate at the same location
	model.listLocation(OWN, ["team-1", "team-2"]);
	assert.deepEqual(await ownHighLevelLocations(model.db, U), [
		{ rowId: own, locationId: OWN },
		{ rowId: older, locationId: "locOlder000000000001" },
	]);
	const teammate = await provePartsHeld(model.db, T, [{ part: 1, provider: HL, fileId: "team-1" }, { part: 2, provider: HL, fileId: "team-2" }], { walk: null, ownLocations: { ask: null } });
	assert.deepEqual(held(teammate), { 1: "location index", 2: "location index" }, "the teammate can already open both files in that location");
	// Another client of that agency is on the same connection, for a location of their own.
	const theirs = model.connect(V, OTHER, { agency: "the-agency" });
	assert.deepEqual(await ownHighLevelLocations(model.db, V), [{ rowId: theirs, locationId: OTHER }]);
	const fake = fakeHighLevel(model);
	fake.add(OWN, "file", "team-1");
	const client = await provePartsHeld(model.db, V, [{ part: 1, provider: HL, fileId: "team-1" }], { walk: null, ownLocations: asking(fake) });
	assert.deepEqual([client.unproven, fake.asked()], [[{ part: 1, why: "not listed" }], [OTHER]]);

	model.connect(T, "locInactive000000001", { active: false });
	model.connect(T, "locPending0000000001", { token: "pending" });
	model.connect(T, "locLinking0000000001", { token: "pending-link" });
	model.listLocation("locInactive000000001", ["off-1"]);
	model.listLocation("locPending0000000001", ["pend-1"]);
	assert.deepEqual(
		(await ownHighLevelLocations(model.db, T)).map((l) => l.locationId),
		[OWN],
	);
	const off = await provePartsHeld(model.db, T, [{ part: 1, provider: HL, fileId: "off-1" }, { part: 2, provider: HL, fileId: "pend-1" }], { walk: null, ownLocations: { ask: null } });
	assert.deepEqual(off.unproven, [
		{ part: 1, why: "location unasked" },
		{ part: 2, why: "location unasked" },
	]);

	// Null leaves the rule out; a non-account id is on no connection; a failed read throws rather than proving or refusing.
	assert.deepEqual((await provePartsHeld(model.db, T, [{ part: 1, provider: HL, fileId: "team-1" }], { walk: null, ownLocations: null })).unproven, [{ part: 1, why: "not listed" }]);
	assert.deepEqual(await ownHighLevelLocations(model.db, "location"), []);
	for (const table of ["ghl_connection_users", "ghl_connections", "ghl_subaccount_users", "ghl_locations"]) {
		const down = identityDb({ failTables: [table] });
		down.connect(U, OWN);
		await assert.rejects(provePartsHeld(down.db, U, [{ part: 1, provider: HL, fileId: "x" }], { walk: null }), new RegExp(`could not be read: injected: ${table} is down`));
	}

	// An answer that fails proves nothing, and the walk of My Files still runs after it.
	const walked = await provePartsHeld(model.db, U, [{ part: 1, provider: HL, fileId: "w-1" }, { part: 2, provider: HL, fileId: "w-2" }], {
		walk: async () => new Set(["w-2"]),
		ownLocations: {
			ask: async () => {
				throw new Error("boom");
			},
		},
	});
	assert.deepEqual([held(walked), walked.unproven, walked.unfinished], [{ 2: "walk" }, [{ part: 1, why: "location unfinished" }], "the check failed (boom)"]);
});

test("askOwnLocations: newest first, breadth first, bounded, and it only reads", async () => {
	const model = identityDb();
	const fake = fakeHighLevel(model);
	const a = model.connect(U, OWN);
	const b = model.connect(U, OTHER);
	const locs = [
		{ rowId: b, locationId: OTHER },
		{ rowId: a, locationId: OWN },
	];
	const ask = (ids: string[], opts: AskOptions = {}) => askOwnLocations(locs, ids, { page: fake.page, token: fake.token, ...opts });

	// 2,500 root files: the one asked for is on the third page of 1,000.
	for (let i = 0; i < 2500; i++) fake.add(OTHER, "file", `n-${i}`);
	let out = await ask(["n-20"]);
	assert.deepEqual([[...out.found], out.requests, out.unfinished], [["n-20"], 3, undefined]);
	assert.deepEqual(fake.requests.map((r) => [r.offset, r.limit]), [
		[0, 1000],
		[1000, 1000],
		[2000, 1000],
	]);

	// HighLevel refusing the large page: its documented 100 from then on, the refusal counted.
	fake.requests.length = 0;
	fake.refuseWith((r) => (r.limit > 100 ? 422 : null));
	out = await ask(["n-2350"]);
	assert.deepEqual([[...out.found], out.requests], [["n-2350"], 3]);
	assert.deepEqual(fake.requests.map((r) => [r.offset, r.limit]), [
		[0, 1000],
		[0, 100],
		[100, 100],
	]);
	// Answering no more than 100 a page when asked for 1,000: the listing goes on from what came.
	fake.refuseWith(null);
	fake.requests.length = 0;
	const capped: MediaPage = (req) => fake.page({ ...req, limit: Math.min(req.limit, 100) });
	out = await askOwnLocations(locs, ["n-2250"], { page: capped, token: fake.token });
	assert.deepEqual([[...out.found], out.requests], [["n-2250"], 3]);
	assert.deepEqual(fake.requests.map((r) => r.offset), [0, 100, 200]);

	// Folders breadth first, in the next location when the first does not have it; a folder listed as its own child is not walked again.
	fake.add(OWN, "folder", "A");
	fake.add(OWN, "folder", "A", "A");
	fake.add(OWN, "folder", "B", "A");
	fake.add(OWN, "file", "deep", "B");
	fake.requests.length = 0;
	out = await ask(["deep"]);
	assert.deepEqual([[...out.found], out.unfinished], [["deep"], undefined]);
	assert.deepEqual(
		fake.requests.map((r) => `${r.locationId === OWN ? "own" : "other"}:${r.kind}:${r.parentId ?? "root"}:${r.offset}`),
		[
			"other:file:root:0",
			"other:file:root:1000",
			"other:file:root:2000",
			"other:folder:root:0",
			"own:file:root:0",
			"own:folder:root:0",
			"own:file:A:0",
			"own:folder:A:0",
			"own:file:B:0",
		],
	);

	// Not there at all: every location listed whole, so the answer is complete.
	fake.requests.length = 0;
	out = await ask(["nowhere"]);
	assert.deepEqual([out.found.size, out.unfinished, out.requests], [0, undefined, 10]);

	// The limits: requests, depth, locations, the deadline. What is not found is then unknown, not absent.
	assert.deepEqual(await ask(["nowhere"], { budget: 2 }).then((o) => [o.requests, o.unfinished]), [2, "stopped after 2 HighLevel requests"]);
	assert.equal((await ask(["nowhere"], { maxDepth: 1 })).unfinished, "folders more than 1 levels deep were not listed");
	assert.equal((await ask(["nowhere"], { maxLocations: 1 })).unfinished, "1 of its 2 locations were not asked");
	let clock = 0;
	const tick = () => {
		clock += 10_000;
		return clock;
	};
	const late = await ask(["nowhere"], { deadlineMs: 30_000, now: tick });
	assert.deepEqual([late.requests, late.unfinished], [2, "stopped after 30 s"]);
	const timeouts: number[] = [];
	await askOwnLocations(locs, ["n-0"], {
		token: fake.token,
		deadlineMs: 4_000,
		now: () => 1_000,
		page: async (req) => {
			timeouts.push(req.timeoutMs);
			return fake.page(req);
		},
	});
	assert.ok(timeouts.length > 0 && timeouts.every((t) => t <= 4_000), "no request outlives the deadline");

	// An id listed as a folder is not a file.
	fake.requests.length = 0;
	assert.equal((await ask(["A"])).found.size, 0);

	// A refusal stops the asking; a 429 stops every later call that shares the circuit; nothing throws.
	fake.refuseWith((r) => (r.locationId === OTHER ? 500 : null));
	assert.equal((await ask(["n-1"])).unfinished, "HighLevel answered 500");
	const circuit: { stopped?: string } = {};
	fake.refuseWith(() => 429);
	fake.requests.length = 0;
	assert.equal((await ask(["n-1"], { circuit })).unfinished, "HighLevel answered 429 (rate limit)");
	assert.deepEqual([fake.requests.length, circuit.stopped], [1, "HighLevel answered 429 (rate limit)"]);
	const after = await ask(["n-1"], { circuit });
	assert.deepEqual([after.requests, after.unfinished, fake.requests.length], [0, "HighLevel answered 429 (rate limit)", 1]);
	fake.refuseWith(null);
	const thrown = await askOwnLocations(locs, ["n-1"], {
		token: fake.token,
		page: async () => {
			throw new Error("socket hang up");
		},
	});
	assert.equal(thrown.unfinished, "HighLevel could not be reached");

	// A token that cannot be had: the next location is asked.
	const noToken = await askOwnLocations(locs, ["deep"], {
		page: fake.page,
		token: async (rowId) => {
			if (rowId === b) throw new Error("GHL location is inactive");
			return fake.token(rowId);
		},
	});
	assert.deepEqual([[...noToken.found], noToken.unfinished], [["deep"], undefined]);

	// A full page with nothing new ends a listing (HighLevel ignoring the offset), as the app's own listing does.
	const same: MediaPage = async () => ({ ok: true, rows: Array.from({ length: 100 }, (_, i) => ({ id: `same-${i}`, type: "file" })) });
	const stuck = await askOwnLocations([locs[0]], ["absent"], { token: fake.token, page: same, maxDepth: 0 });
	assert.equal(stuck.requests, 2);

	// The live save's limit.
	assert.equal(LIVE_SAVE_BUDGET, 12);
});

test("mediaPage asks GET /medias/files with the location's token, newest first, and reads only", async () => {
	const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
	const answers = [
		new Response(JSON.stringify({ files: [{ _id: "x1", type: "file" }, null, "junk"] }), { status: 200 }),
		new Response("{}", { status: 429 }),
	];
	const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
		seen.push({ url: String(url), init });
		const next = answers.shift();
		if (!next) throw new Error("offline");
		return next;
	}) as typeof fetch;
	const page = mediaPage(fetchImpl);
	const req = { token: "tok", locationId: OWN, kind: "file" as const, parentId: "folder-1", offset: 100, limit: 100, timeoutMs: 5_000 };
	assert.deepEqual(await page(req), { ok: true, rows: [{ _id: "x1", type: "file" }] });
	assert.deepEqual(await page({ ...req, parentId: null }), { ok: false, status: 429 });
	assert.deepEqual(await page(req), { ok: false, status: 0 });
	const url = new URL(seen[0].url);
	assert.equal(`${url.origin}${url.pathname}`, "https://services.leadconnectorhq.com/medias/files");
	assert.deepEqual(Object.fromEntries(url.searchParams), {
		altType: "location",
		altId: OWN,
		type: "file",
		offset: "100",
		limit: "100",
		sortBy: "createdAt",
		sortOrder: "desc",
		parentId: "folder-1",
	});
	assert.equal(new URL(seen[1].url).searchParams.has("parentId"), false);
	assert.equal(seen[0].init?.method, "GET");
	assert.deepEqual(seen[0].init?.headers, { Accept: "application/json", Authorization: "Bearer tok", Version: "2021-07-28" });

	// Reads only: one GET endpoint, no folder made, nothing uploaded or moved.
	const src = read("integrations/highlevel/own-location-files.ts");
	assert.doesNotMatch(src, /method:\s*"(POST|PUT|PATCH|DELETE)"|upload-file|createFolder|\.insert\(|\.upsert\(|\.update\(|\.delete\(/i);
	assert.deepEqual([...new Set(src.match(/\/medias\/[\w-]*/g))], ["/medias/files"], "one endpoint");
	assert.equal((src.match(/method:/g) ?? []).length, 1);
});

test("the live save asks HighLevel within its limits; the join script asks only when told, and --prove-joined only reads", async () => {
	const src = read("lib/source/identity-write.ts");
	assert.match(
		src,
		/walk: deps\.walk === undefined \? ownFilesWalk\(db\) : deps\.walk,\s*ownLocations: deps\.ownLocations === undefined \? \{ ask: ownLocationsAsk\(\) \} : deps\.ownLocations,/,
	);
	assert.match(src, /await import\("@\/integrations\/highlevel\/browser"\)/, "loaded only when a save needs it");
	assert.match(src, /askOwnLocations\(locations, ids, \{ budget: LIVE_SAVE_BUDGET, deadlineMs: LIVE_SAVE_DEADLINE_MS \}\)/);

	// The run's lookups: none unless asked; one walk per author; HighLevel within each manifest's budget.
	const model = identityDb();
	const fake = fakeHighLevel(model);
	model.connect(U, OWN);
	fake.add(OWN, "file", "p-1");
	fake.add(OWN, "file", "p-2");
	const budgets: AskOptions[] = [];
	const walks: string[] = [];
	const run = (live: { askLocations: boolean; walkMyFiles: boolean }) =>
		runLookups(
			model.db,
			{ ...live, budget: 7, maxLocations: 2 },
			{
				ask: (l, ids, o) => {
					budgets.push(o);
					return askOwnLocations(l, ids, { ...o, page: fake.page, token: fake.token });
				},
				walk: async (user) => {
					walks.push(user);
					return new Set(["m-2"]);
				},
			},
		);
	const off = run({ askLocations: false, walkMyFiles: false });
	assert.deepEqual([off.deps.walk, off.deps.ownLocations?.ask], [null, null]);
	const both = run({ askLocations: true, walkMyFiles: true });
	const row: ManifestRow = { id: "00000001", provider: HL, provider_file_id: "p-1", created_by: U, parts_json: manifestOf(["p-1", "p-2", "m-2"], [0, 600, 1200]) };
	const s = fileState(row, () => undefined);
	const proof = await proveManifest(model.db, s, both.deps);
	assert.deepEqual(held(proof), { 1: "location", 2: "location", 3: "walk" });
	await proveManifest(model.db, s, both.deps);
	assert.deepEqual(walks, [U], "one walk of an author's My Files a run");
	assert.deepEqual(
		budgets.map((o) => [o.budget, o.maxLocations, typeof o.circuit]),
		[
			[7, 2, "object"],
			[7, 2, "object"],
		],
	);
	assert.equal(budgets[0].circuit, budgets[1].circuit, "one circuit for the run");

	// --prove-joined: the parts joined to part 1's file, proven again, in a line with no id unless asked.
	model.manifest(HL, "p-1", row.parts_json, U);
	model.hold(U, ["m-2"]);
	await joinSplitParts(model.db, hl("p-1"));
	const lookup = (provider: string, fileId: string): AliasRow | undefined => {
		const a = model.aliases.get(addressKey({ provider, fileId }));
		return a && { provider: a.provider, provider_file_id: a.provider_file_id, canonical_id: a.canonical_id, offset_ms: a.offset_ms, user_id: a.user_id };
	};
	const joined = fileState(row, lookup);
	assert.deepEqual([...joinedPlaces(joined)], [2, 3]);
	const again = await proveManifest(model.db, joined, both.deps, joinedPlaces(joined));
	const line = provenLine(1, joined, again);
	assert.equal(line, "#1\tHighLevel\t3 parts (part 1 and 2 joined)\tall proven: 2 own location, HighLevel, 1 My Files index");
	assert.doesNotMatch(line, /p-1|p-2|m-2|loc[A-Z]/);
	assert.doesNotMatch(line, UUID);
	const withIds = provenLine(1, joined, { held: new Map([[1, "location"]]), unproven: [{ part: 3, why: "not listed" }] }, true);
	assert.equal(
		withIds,
		`#1\tHighLevel\t2 parts (part 1 and 1 joined)\tnot proven: 1 of 2 parts is not a file this account is known to hold (part 3: not listed among its files)\tproven: 1 own location, HighLevel\tmanifest 00000001\tpart 1 p-1\tauthor ${U}\tunproven 3=m-2`,
	);
	assert.deepEqual([...joinedPlaces(fileState(row, () => undefined))], [], "nothing joined yet");
	assert.deepEqual([...joinedPlaces({ ...joined, state: "refused" })], []);

	// In the script: --prove-joined runs before the ledger is read, and its run joins, splits and writes nothing.
	const script = read("scripts/join-split-parts.ts");
	assert.match(script, /if \(mode === "prove-joined"\) \{\s*await proveJoinedRun\([\s\S]*?return 0;\s*\}\s*const ledgerPath = /);
	const body = script.slice(script.indexOf("async function proveJoinedRun("), script.indexOf("const invokedDirectly"));
	assert.ok(body.length > 200);
	assert.doesNotMatch(body, /joinSplitParts\(|unmerge\(|writeLedger\(|\.rpc\(|\.insert\(|\.update\(|\.upsert\(|\.delete\(/);
	assert.match(script, /mode = has\("prove-joined"\) \? "prove-joined" : has\("go"\)/, "the read-only check wins over --go");
	assert.match(script, /askLocations: has\("live"\) \|\| has\("ask-locations"\)/);
	assert.match(script, /walkMyFiles: has\("live"\) \|\| has\("walk-my-files"\)/);
});

test("the report tells a part HighLevel can still prove from one nothing can, in TypeScript and in its SQL", async () => {
	const model = identityDb();
	model.connect(U, OWN);
	const join = async (first: string, part: string, offsetMs = 600_000) => addAlias(model.db, hl(first), hl(part), { offsetMs });
	const listed = async (author: string, first: string, part: string) => {
		model.manifest(HL, first, manifestOf([first, part], [0, 600]), author);
		await join(first, part);
	};
	// Proven by our listing of U's own location.
	model.listLocation(OWN, ["o1", "o2"]);
	await listed(U, "o1", "o2");
	// Part 1 listed, the part not: HighLevel can still say.
	model.listLocation(OWN, ["q1"]);
	await listed(U, "q1", "q2");
	// The part listed, part 1 not.
	model.listLocation(OWN, ["w2"]);
	await listed(U, "w1", "w2");
	// A selection's row under U's own id is no listing.
	model.hold(U, ["s1", "s2"], { provider: HL, location: OWN });
	await listed(U, "s1", "s2");
	// Part 1 needs a live check, but the part is a path outside U's storage: nothing can prove it.
	model.manifest(HL, "z1", { parts: [{ fileId: "z1", startSec: 0 }, { fileId: `${V}/my-files/z2.mp4`, startSec: 600 }] }, U);
	await join("z1", `${V}/my-files/z2.mp4`);
	// An author with no location of their own: as before.
	model.hold(F, ["x1"]);
	await listed(F, "x1", "x2");
	model.hold(F, ["y2"]);
	await listed(F, "y1", "y2");

	assert.deepEqual(
		(await unprovenJoins(model.db)).map((r) => [r.firstId, r.part, r.fileId, r.why]),
		[
			["q1", 2, "q2", LIVE_CHECK],
			["s1", 2, "s2", LIVE_CHECK_PART_1],
			["w1", 2, "w2", LIVE_CHECK_PART_1],
			["x1", 2, "x2", "not held"],
			["y1", 2, "y2", "part 1 not held"],
			["z1", 2, `${V}/my-files/z2.mp4`, "not held"],
		],
	);
	assert.equal(LIVE_CHECK, "own HighLevel location: needs a live check");
	assert.equal(LIVE_CHECK_PART_1, "part 1: own HighLevel location, needs a live check");
	assert.deepEqual(
		[
			joinWhy(false, undefined, undefined),
			joinWhy(true, "location unasked", "not listed"),
			joinWhy(true, "not listed", "location unasked"),
			joinWhy(true, "location unasked", "location unasked"),
			joinWhy(true, undefined, "location unasked"),
			joinWhy(true, undefined, "location unfinished"),
			joinWhy(true, undefined, undefined),
		],
		["no author", "not held", "part 1 not held", LIVE_CHECK_PART_1, LIVE_CHECK, "not held", null],
	);

	// The SQL: the same listing rule, the same rule of whose locations these are, the two reasons after the ones nothing can prove.
	assert.match(UNPROVEN_JOINS_SQL, /o\.user_id = 'location' and o\.provider = 'HighLevel'\s+and o\.type = 'file' and o\.gone_at is null and o\.file_id = j\.file_id/);
	assert.match(UNPROVEN_JOINS_SQL, /join public\.ghl_locations g on g\.location_id = o\.location_id/);
	assert.match(UNPROVEN_JOINS_SQL, new RegExp(String.raw`g\.is_active and g\.location_id <> '${SHARED_LOCATION}'\s+and g\.access_token not in \('pending', 'pending-link'\)`));
	const [, rule = ""] = /exists \(select 1 from public\.ghl_connections c\s+join public\.ghl_connection_users u on u\.connection_id = c\.id and u\.user_id::text = l\.author\s+([\s\S]*?)\)\)\)\)\)\)/.exec(UNPROVEN_JOINS_SQL) ?? [];
	for (const reason of [
		"where c.company_id = 'loc:' || g.location_id or (c.id = g.connection_id and (",
		"(g.user_id = u.user_id or",
		"(c.user_id = u.user_id and c.user_type = 'Company' and c.access_token not in ('pending', 'pending-link')) or",
		"where s.user_id = u.user_id and (s.location_id = g.location_id or s.company_id in (c.company_id, 'install:' || c.company_id, 'install:' || g.location_id",
	]) {
		assert.ok(rule.replace(/\s+/g, " ").includes(reason), reason);
	}
	const order = ["'part 1 not held'", "'not held'", `'${LIVE_CHECK_PART_1}'`, `'${LIVE_CHECK}'`].map((w) => UNPROVEN_JOINS_SQL.indexOf(w));
	assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])), "nothing-can-prove first, then needs-a-live-check");
	assert.doesNotMatch(UNPROVEN_JOINS_SQL, /information_schema|\b(insert|update|delete|create|alter|drop|grant|truncate)\b/i);
});
