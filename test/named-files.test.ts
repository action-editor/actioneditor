/**
 * Whose file is it? (lib/media/named-files.ts)
 *
 * What we keep about a file is kept under its id, and most of what makes a file
 * reachable is a name somebody gave: chosen on a pipeline, placed on a template,
 * added to a library, reported after an upload. Two things have to hold at once:
 *
 *   - people who work together lose nothing: a shared pipeline, a shared
 *     HighLevel account, a file handed on, a file whose first transcript a
 *     former colleague made;
 *   - naming a file does not make it yours: its words, its search results, its
 *     address and work saved under its id stay with the people who have it.
 *
 *   pnpm exec tsx --test test/named-files.test.ts
 */

import "./helpers/shared-location";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { importAccountRows } from "../lib/account/import/write";
import { persistTranscribeJob } from "../lib/fleet/transcribe-persist";
import { assertFileJob } from "../lib/mcp/file-job-reach";
import { McpToolError } from "../lib/mcp/types";
import {
	fileStanding,
	listPipelineLibraryFiles,
	listReachableFileRefs,
	listReadableTranscriptFileIds,
	othersFiles,
	reachableFileRefsListing,
	resolveMediaAccess,
} from "../lib/media/access";
import { judgeNamedFiles } from "../lib/media/named-files";
import { assertFileReachable, listReachableKeys } from "../lib/media/search/reachable";
import { EMPTY_PIPELINE_AGENT } from "../lib/pipeline/agent/types";
import { gatherPlannerSources } from "../lib/pipeline/agent/gather-sources";
import { foreignFileIds, selectionByAddress, withOwnFileNames, withWhoAdded } from "../lib/pipeline/selection-names";
import { ANA, addressOf, BEN, CARA, DAN, FILE, HER_TEMPLATE, HIS_TEMPLATE, HL, MY, NOTHING, opened, type Row, SITE_TEMPLATE, world } from "./helpers/file-world";
import { SHARED_GHL_LOCATION_ID } from "./helpers/shared-location";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

// ─── Naming somebody else's file ─────────────────────────────────────────────

test("a file of somebody's My Files stays theirs, whichever way another account names it", async () => {
	const bens = () => world().inMyFiles(BEN, FILE).transcribed(FILE, BEN);
	assert.deepEqual(await opened(bens(), ANA), NOTHING);

	const ways: Record<string, ReturnType<typeof world>> = {
		"chosen on a pipeline": bens().pipeline("p-ana", ANA, [FILE]),
		"chosen on a pipeline shared with somebody else": bens().pipeline("p-ana", ANA, [FILE], { with: [CARA] }),
		"placed on a template": bens().template(HER_TEMPLATE, ANA, FILE).pipeline("p-ana", ANA, [], { templates: [HER_TEMPLATE] }),
		"placed on a template of a pipeline the owner of the file is on": bens().template(HER_TEMPLATE, ANA, FILE).pipeline("p-ana", ANA, [], { templates: [HER_TEMPLATE], with: [BEN] }),
	};
	const library = bens();
	library.tables.library_items.push({ id: "item", library_id: `library-of-${ANA}`, user_id: ANA, source: "ghl", source_id: FILE });
	ways["added to a library"] = library;
	const ledger = bens();
	ledger.tables.storage_objects.push({ id: "so", ghl_media_id: FILE, ghl_location_id: SHARED_GHL_LOCATION_ID, user_id: ANA });
	ways["reported as an upload"] = ledger;

	for (const [way, w] of Object.entries(ways)) {
		assert.deepEqual(await opened(w, ANA), NOTHING, way);
		// The one whose file it is loses nothing by it.
		assert.deepEqual([(await opened(w, BEN)).words, (await opened(w, BEN)).file], [true, true], way);
	}
});

test("only one thing on record is enough: a transcript, an index, a shared file or a listing", async () => {
	const on: Record<string, ReturnType<typeof world>> = {
		"a transcript": world().transcribed(FILE, BEN),
		"a listing of their folder": world().inMyFiles(BEN, FILE),
	};
	for (const table of ["source_vision_index", "source_segment_index"]) {
		const w = world();
		w.tables[table].push({ provider: MY, provider_file_id: FILE, user_id: BEN, status: "done" });
		on[table] = w;
	}
	const catalogued = world();
	catalogued.tables.media_files.push({ id: "cat", provider: MY, source_id: MY, file_id: FILE, owner_id: BEN });
	on["a shared file"] = catalogued;
	for (const [what, w] of Object.entries(on)) {
		w.pipeline("p-ana", ANA, [FILE]);
		assert.deepEqual(await opened(w, ANA), NOTHING, what);
	}
});

test("naming a location of one's own does not open a file of somebody else's location", async () => {
	const w = world().location("L-ana", [ANA]).location("L-ben", [BEN]).inLocation("L-ben", FILE).transcribed(FILE, BEN, HL);
	assert.deepEqual(await opened(w, ANA, HL, "L-ana"), NOTHING);
	assert.deepEqual(await opened(w, ANA, HL, "L-ben"), NOTHING);
	w.pipeline("p-ana", ANA, [FILE], { provider: HL });
	assert.deepEqual(await opened(w, ANA, HL, "L-ana"), NOTHING);
	// A file nobody is on record for in the same question still opens.
	const both = await listReadableTranscriptFileIds(w.db(), ANA, HL, [FILE, "her-own"], "L-ana");
	assert.deepEqual([...both], ["her-own"]);
	assert.deepEqual(await opened(w, BEN, HL, "L-ben"), { words: true, file: true, listed: false });
});

test("somebody taken off a location reaches nothing there, though its workflows may still run as them", async () => {
	const w = world().location("L", [ANA], BEN).inLocation("L", FILE).transcribed(FILE, ANA, HL);
	assert.deepEqual(await opened(w, BEN, HL, "L"), NOTHING);
	w.pipeline("p-ben", BEN, [FILE], { provider: HL });
	assert.deepEqual(await opened(w, BEN, HL), NOTHING);
	// Nor do they count as somebody the others work with.
	assert.equal((await judgeNamedFiles(w.db(), CARA, [{ fileId: FILE, accounts: [BEN] }])).get(FILE), "others");
	assert.deepEqual(await opened(w, ANA, HL, "L"), { words: true, file: true, listed: false });
});

test("two clients of one HighLevel agency do not have each other's files, though both are on its connection", async () => {
	const agency = () => world().agency({ "L-ana": [ANA], "L-ben": [BEN] }, [CARA]);
	for (const [what, w] of [
		["listed in his location", agency().inLocation("L-ben", FILE).transcribed(FILE, BEN, HL)],
		["in no listing of ours yet", agency().transcribed(FILE, BEN, HL)],
	] as const) {
		assert.deepEqual(await opened(w, ANA, HL, "L-ben"), NOTHING, what);
		assert.equal((await fileStanding(w.db(), ANA, [FILE])).get(FILE), "others", what);
		// Neither by naming it on a pipeline of hers, nor by naming her own location.
		w.pipeline("p-ana", ANA, [FILE], { provider: HL });
		assert.deepEqual([await opened(w, ANA, HL), await opened(w, ANA, HL, "L-ana")], [NOTHING, NOTHING], what);
		assert.deepEqual(await opened(w, BEN, HL, "L-ben"), { words: true, file: true, listed: false }, what);
		// Somebody of the agency has the files of all its locations.
		assert.deepEqual(await opened(w, CARA, HL, "L-ben"), { words: true, file: true, listed: false }, what);
		assert.equal((await fileStanding(w.db(), CARA, [FILE])).get(FILE), "linked", what);
	}
	// Worked on by somebody who may use several locations, and in no listing: nothing says whose it is, until it is listed.
	const several = () => world().agency({ "L-ana": [ANA], "L-ben": [BEN, DAN], "L-dan": [DAN] }, [CARA]);
	for (const [maker, without] of [[CARA, [ANA, BEN, DAN]], [DAN, [ANA, BEN]]] as const) {
		const w = several().transcribed(FILE, maker, HL);
		for (const who of without) assert.deepEqual([(await fileStanding(w.db(), who, [FILE])).get(FILE), await opened(w, who, HL, who === ANA ? "L-ana" : "L-ben")], ["others", NOTHING]);
		assert.deepEqual(await opened(w, CARA, HL, "L-ben"), { words: true, file: true, listed: false });
		w.inLocation("L-ben", FILE);
		assert.deepEqual([await opened(w, ANA, HL, "L-ana"), await opened(w, BEN, HL, "L-ben")], [NOTHING, { words: true, file: true, listed: false }]);
	}
	// He was taken off, and nobody else is at his location: the agency is still connected, so the file is nobody's to pick up.
	const left = () => world().agency({ "L-ana": [ANA], "L-ben": [] }).inLocation("L-ben", FILE).pipeline("p-ana", ANA, [FILE], { provider: HL });
	for (const w of [left(), left().transcribed(FILE, BEN, HL)]) assert.deepEqual(await opened(w, ANA, HL), NOTHING);
	// Asked for together with one of her own location.
	const hers = "0f9e8d7c-1111-4222-8333-444455557777";
	const both = agency().inLocation("L-ben", FILE).inLocation("L-ana", hers).transcribed(FILE, BEN, HL).transcribed(hers, CARA, HL);
	assert.deepEqual([...(await fileStanding(both.db(), ANA, [FILE, hers]))].sort(), [[FILE, "others"], [hers, "linked"]]);
	// What cannot be read opens nothing.
	const w = agency().inLocation("L-ben", FILE).transcribed(FILE, BEN, HL);
	for (const down of ["ghl_connections", "ghl_connection_users", "ghl_locations", "ghl_subaccount_users"]) {
		assert.equal(await resolveMediaAccess(w.db(down), BEN, { provider: HL, sourceId: "L-ben", fileId: FILE }), null, down);
		assert.equal((await listReadableTranscriptFileIds(w.db(down), CARA, HL, [FILE], "L-ben").catch(() => new Set())).size, 0, down);
	}
});

// ─── Working together ────────────────────────────────────────────────────────

test("everybody on a shared pipeline has its files, whoever brought or transcribed them", async () => {
	const all = { words: true, file: true, listed: true };
	// The owner's file, for the person the pipeline is shared with.
	assert.deepEqual(await opened(world().inMyFiles(BEN, FILE).transcribed(FILE, BEN).pipeline("p-ben", BEN, [FILE], { with: [ANA] }), ANA), all);
	// A colleague's file on a pipeline of one's own.
	assert.deepEqual(await opened(world().inMyFiles(BEN, FILE).transcribed(FILE, BEN).pipeline("p-ana", ANA, [FILE], { with: [BEN] }), ANA), all);
	// One colleague's file, transcribed by a second, for a third.
	assert.deepEqual(await opened(world().inMyFiles(BEN, FILE).transcribed(FILE, CARA).pipeline("p-dan", DAN, [FILE], { with: [ANA, BEN, CARA] }), ANA), all);
	// A clip on the owner's template.
	const placed = world().inMyFiles(BEN, FILE).transcribed(FILE, BEN).template(HIS_TEMPLATE, BEN, FILE).pipeline("p-ben", BEN, [], { templates: [HIS_TEMPLATE], with: [ANA] });
	assert.deepEqual(await opened(placed, ANA), all);
});

test("a file handed on: from a pipeline shared with somebody who uses it on one of their own", async () => {
	const all = { words: true, file: true, listed: true };
	const twice = world()
		.inMyFiles(CARA, FILE)
		.transcribed(FILE, CARA)
		.pipeline("p-cara", CARA, [FILE], { with: [BEN] })
		.pipeline("p-ben", BEN, [FILE], { with: [ANA] });
	assert.deepEqual(await opened(twice, ANA), all);
	// And once more.
	const thrice = world()
		.inMyFiles(DAN, FILE)
		.transcribed(FILE, DAN)
		.pipeline("p-dan", DAN, [FILE], { with: [CARA] })
		.pipeline("p-cara", CARA, [FILE], { with: [BEN] })
		.pipeline("p-ben", BEN, [FILE], { with: [ANA] });
	assert.deepEqual(await opened(thrice, ANA), all);
	// A file somebody shared with the one who hands it on.
	const shared = world().inMyFiles(CARA, FILE).transcribed(FILE, CARA).pipeline("p-ben", BEN, [FILE], { with: [ANA] });
	const catalogued = { id: "cat", provider: MY, source_id: MY, file_id: FILE, owner_id: CARA, name: "talk.mp4" };
	shared.tables.media_files.push(catalogued);
	shared.tables.media_shares.push({ file_id: "cat", user_id: BEN, role: "viewer", file: catalogued });
	assert.deepEqual(await opened(shared, ANA), all);
	// Somebody who only named it hands on nothing.
	const named = world().inMyFiles(CARA, FILE).transcribed(FILE, CARA).pipeline("p-ben", BEN, [FILE], { with: [ANA] });
	assert.deepEqual(await opened(named, ANA), NOTHING);
	assert.deepEqual(await opened(named, BEN), NOTHING);
	// Nor does one's own work on the file make somebody who named it a link to it.
	named.tables.source_vision_index.push({ provider: MY, provider_file_id: FILE, user_id: ANA, status: "done" });
	assert.deepEqual(await opened(named, ANA), NOTHING);
});

test("a file a colleague brought stays the pipeline's after they left it", async () => {
	const w = world().inMyFiles(BEN, FILE).transcribed(FILE, BEN).pipeline("p-ana", ANA, [], { with: [BEN, DAN] });
	const entry = (extra: Row = {}) => ({ fileId: FILE, provider: MY, sourceId: MY, name: "talk.mp4", url: addressOf(FILE), ...extra });
	const kept = await withOwnFileNames(w.db(), { userId: BEN, ownerId: ANA, prevSettings: {}, nextSettings: { selectedFiles: { a: entry() } } });
	assert.deepEqual(kept.selectedFiles, { a: entry({ addedBy: BEN }) });
	w.tables.pipeline_configs[0].generation_settings = kept;
	w.tables.pipeline_shares = w.tables.pipeline_shares.filter((row) => row.user_id !== BEN);
	const all = { words: true, file: true, listed: true };
	assert.deepEqual(await opened(w, ANA), all);
	assert.deepEqual(await opened(w, DAN), all, "and everybody else's on it");
	// Without that, nothing says the file was given.
	w.tables.pipeline_configs[0].generation_settings = { selectedFiles: { a: entry() } };
	assert.deepEqual(await opened(w, ANA), NOTHING);

	// Only the server says it: what a browser sends is dropped, and what is stored is kept.
	const sent = await withOwnFileNames(w.db(), { userId: ANA, ownerId: ANA, prevSettings: {}, nextSettings: { selectedFiles: { a: entry({ addedBy: BEN }) } } });
	assert.deepEqual(Object.values(sent.selectedFiles), [entry({ fileId: addressOf(FILE) })], "somebody else's file is chosen by its address, whoever is said to have added it");
	assert.deepEqual(withWhoAdded({ a: entry({ addedBy: BEN }) }, {}, null), { a: entry() });
	assert.deepEqual(withWhoAdded({ a: entry({ addedBy: CARA }) }, { a: entry({ addedBy: BEN }) }, CARA), { a: entry({ addedBy: BEN }) });
	assert.deepEqual(withWhoAdded({ a: entry() }, { a: entry({ addedBy: BEN }) }, null), { a: entry({ addedBy: BEN }) }, "a save that leaves it out");
	assert.deepEqual(withWhoAdded({ a: entry({ addedBy: CARA }) }, { a: entry() }, CARA), { a: entry() }, "a file the owner chose before is not somebody else's to have added");
	const same = { a: entry({ addedBy: BEN }), b: { fileId: "x" } };
	assert.equal(withWhoAdded(same, same, CARA), same);
});

test("a file kept by its link goes by whose My Files item it is", async () => {
	const all = { words: true, file: true, listed: true };
	const bens = (source = "url") => world().item(BEN, FILE, source).transcribed(FILE, BEN, source === "url" ? "url" : "Share");
	for (const [source, provider] of [["url", "url"], ["share", "Share"]]) {
		assert.deepEqual(await opened(bens(source), ANA, provider), NOTHING);
		assert.deepEqual(await opened(bens(source).pipeline("p-ana", ANA, [FILE], { provider }), ANA, provider), NOTHING);
		assert.deepEqual(await opened(bens(source).pipeline("p-ben", BEN, [FILE], { provider, with: [ANA] }), ANA, provider), all);
		assert.deepEqual(await opened(bens(source).pipeline("p-ana", ANA, [FILE], { provider, with: [BEN] }), ANA, provider), all);
	}
	// Nothing kept for it yet: still theirs, so nobody else's words get under its id.
	const fresh = () => world().item(BEN, FILE);
	assert.equal((await fileStanding(fresh().db(), ANA, [FILE])).get(FILE), "others");
	assert.deepEqual(await opened(fresh().pipeline("p-ben", BEN, [FILE], { provider: "url", with: [ANA] }), ANA, "url"), all);
	// Asked about together with a file that turns out to be nobody's.
	const stray = fresh();
	stray.tables.provider_file_index.push({ user_id: BEN, provider: MY, location_id: SHARED_GHL_LOCATION_ID, file_id: "stray", type: "file", parent_id: "a-folder-of-anas", gone_at: null });
	assert.deepEqual(Object.fromEntries(await fileStanding(stray.db(), ANA, [FILE, "stray"])), { [FILE]: "others", stray: "clear" });
	assert.equal((await fileStanding(world().item(BEN, FILE).db(), BEN, [FILE])).get(FILE), "clear");
	// One's own link that somebody else worked on, and has nothing to do with one any more.
	const own = world().item(ANA, FILE).transcribed(FILE, BEN, "url");
	assert.equal((await fileStanding(own.db(), ANA, [FILE])).get(FILE), "held");
	assert.deepEqual(await opened(own.pipeline("p-ana", ANA, [FILE], { provider: "url" }), ANA, "url"), all);
});

test("an id an AI app made up is its first user's; one that looks like storage's says nothing there", async () => {
	const all = { words: true, file: true, listed: true };
	const word = "interview";
	for (const provider of ["url", "LocalBrowser", "my-drive"]) {
		const w = world().transcribed(word, BEN, provider).pipeline("p-ana", ANA, [word], { provider });
		assert.deepEqual(await opened(w, ANA, provider, undefined, word), NOTHING, provider);
	}
	const page = world().transcribed(word, BEN, "Website").pipeline("p-ana", ANA, [word], { provider: "Website" });
	assert.deepEqual(await opened(page, ANA, "Website", undefined, word), all, "a site's pages are those of everybody who has the pipeline");
	// Somebody else's words under the id of one's own file, which no listing of ours has yet, do not take it away.
	for (const id of [FILE, "6aebd2f1fd27ee9265fd1ca6"]) {
		const w = world().transcribed(id, BEN, "url").transcribed(id, BEN, "Editor").transcribed(id, ANA).pipeline("p-ana", ANA, [id]);
		assert.deepEqual(await opened(w, ANA, MY, undefined, id), all, id);
	}
});

test("colleagues in one HighLevel account have each other's work", async () => {
	const office = () => world().location("L", [ANA, BEN]).transcribed(FILE, BEN, HL);
	// Listed in the location they share, or a file no listing of ours has yet.
	assert.deepEqual(await opened(office().inLocation("L", FILE), ANA, HL, "L"), { words: true, file: true, listed: false });
	assert.equal((await fileStanding(office().inLocation("L", FILE).db(), ANA, [FILE])).get(FILE), "linked", "the row stays the colleague's");
	assert.deepEqual(await opened(office(), ANA, HL, "L"), { words: true, file: true, listed: false });
	assert.deepEqual(await opened(office().pipeline("p-ana", ANA, [FILE], { provider: HL }), ANA, HL), { words: true, file: true, listed: true });
	// A colleague of the pipeline's owner did the work.
	const unlisted = () => world().location("L", [BEN, CARA]).transcribed(FILE, CARA, HL).pipeline("p-ben", BEN, [FILE], { provider: HL, with: [ANA] });
	for (const outside of [unlisted().inLocation("L", FILE), unlisted()]) {
		assert.deepEqual(await opened(outside, ANA, HL), { words: true, file: true, listed: true });
		assert.equal((await judgeNamedFiles(outside.db(), ANA, [{ fileId: FILE, accounts: [BEN] }])).get(FILE), "linked", "with nobody else asked");
	}
	// Work by somebody who has left the account: with no listing, nothing says that it was done here.
	const alone = world().location("L", [ANA]).transcribed(FILE, BEN, HL).pipeline("p-ana", ANA, [FILE], { provider: HL });
	assert.deepEqual(await opened(alone, ANA, HL, "L"), NOTHING);
	// Or the file is in a location one still reaches.
	const left = world().location("L", [ANA]).inLocation("L", FILE).transcribed(FILE, BEN, HL).pipeline("p-ana", ANA, [FILE], { provider: HL });
	assert.deepEqual(await opened(left, ANA, HL, "L"), { words: true, file: true, listed: true });
	assert.equal((await fileStanding(left.db(), ANA, [FILE])).get(FILE), "held");
	// An upload of theirs to a location one reaches, which no listing has yet.
	const uploaded = world().location("L", [ANA]).transcribed(FILE, BEN, HL).pipeline("p-ana", ANA, [FILE], { provider: HL });
	uploaded.tables.storage_objects.push({ id: "so", ghl_media_id: FILE, ghl_location_id: "L", user_id: BEN });
	assert.deepEqual(await opened(uploaded, ANA, HL), { words: true, file: true, listed: true });
});

test("one's own file stays one's own after somebody else worked on it", async () => {
	const w = world().inMyFiles(ANA, FILE).transcribed(FILE, BEN);
	assert.equal((await fileStanding(w.db(), ANA, [FILE])).get(FILE), "held");
	assert.deepEqual(await opened(w, ANA), { words: true, file: true, listed: false });
	w.pipeline("p-ana", ANA, [FILE]);
	assert.deepEqual(await opened(w, ANA), { words: true, file: true, listed: true });
	// Whoever worked on it once keeps their own words, and no more of the file than that.
	assert.deepEqual(await opened(w, BEN), { words: true, file: false, listed: false });
	// Two people made something for it; one's own part does not make the other's one's own.
	const both = world().inMyFiles(BEN, FILE).transcribed(FILE, BEN).pipeline("p-ana", ANA, [FILE]);
	both.tables.source_vision_index.push({ provider: MY, provider_file_id: FILE, user_id: ANA, status: "done" });
	assert.deepEqual(await opened(both, ANA), NOTHING);
});

test("nobody else on record: a name is enough, as it always was", async () => {
	const all = { words: true, file: true, listed: true };
	// Nothing kept yet; a row from before rows had an owner; only one's own work.
	assert.deepEqual(await opened(world().pipeline("p-ana", ANA, [FILE]), ANA), all);
	assert.deepEqual(await opened(world().transcribed(FILE, null).pipeline("p-ana", ANA, [FILE]), ANA), all);
	assert.deepEqual(await opened(world().transcribed(FILE, ANA).pipeline("p-ana", ANA, [FILE]), ANA), all);
	// A HighLevel account nobody is connected to any more, with or without one's own work on it.
	assert.deepEqual(await opened(world().inLocation("L-gone", FILE).transcribed(FILE, ANA, HL).pipeline("p-ana", ANA, [FILE], { provider: HL }), ANA, HL), all);
	assert.deepEqual(await opened(world().inLocation("L-gone", FILE).pipeline("p-ana", ANA, [FILE], { provider: HL }), ANA, HL), all);
	// A listing filed under somebody whose own folder does not lead to it says nothing about whose it is.
	const stray = world().pipeline("p-ana", ANA, [FILE]);
	stray.tables.provider_file_index.push({ user_id: BEN, provider: MY, location_id: SHARED_GHL_LOCATION_ID, file_id: FILE, type: "file", parent_id: "a-folder-of-anas", gone_at: null });
	assert.deepEqual(await opened(stray, ANA), all);
});

test("a file somebody shared, and a clip on a template the site gives everybody, need no more", async () => {
	const shared = world().inMyFiles(BEN, FILE).transcribed(FILE, BEN);
	const catalogued = { id: "cat", provider: MY, source_id: MY, file_id: FILE, owner_id: BEN, name: "talk.mp4" };
	shared.tables.media_files.push(catalogued);
	shared.tables.media_shares.push({ file_id: "cat", user_id: ANA, role: "viewer", file: catalogued });
	assert.deepEqual(await opened(shared, ANA), { words: true, file: true, listed: true });
	assert.equal((await fileStanding(shared.db(), ANA, [FILE])).get(FILE), "linked");
	const builtIn = world().inMyFiles(BEN, FILE).transcribed(FILE, BEN).template(SITE_TEMPLATE, null, FILE).pipeline("p-ana", ANA, [], { templates: [SITE_TEMPLATE] });
	assert.deepEqual(await opened(builtIn, ANA), { words: true, file: true, listed: true });
});

// ─── When it cannot be read ──────────────────────────────────────────────────

test("a read that fails hands nothing out, and says so", async () => {
	const w = world().inMyFiles(BEN, FILE).transcribed(FILE, BEN).pipeline("p-ana", ANA, [FILE]);
	const warn = console.warn;
	console.warn = () => {};
	try {
		for (const down of ["external_media_transcripts", "source_vision_index", "source_segment_index", "media_files", "provider_file_index"]) {
			await assert.rejects(fileStanding(w.db(down), ANA, [FILE]), /could not be read/, down);
			assert.deepEqual([...(await othersFiles(w.db(down), ANA, [FILE]))], [FILE], down);
			const listing = await reachableFileRefsListing(w.db(down), ANA);
			assert.deepEqual([listing.files.size, listing.complete, listing.incomplete], [0, false, "failed"], down);
			await assert.rejects(foreignFileIds(w.db(down), { userId: ANA, prevSettings: {}, nextSettings: { selectedFiles: { a: { fileId: FILE } } } }), /could not be read/, down);
		}
		// Where it is named could not be read either: that is not the same as nowhere.
		await assert.rejects(fileStanding(w.db("pipeline_configs"), ANA, [FILE]), /where the files are named could not be read/);
	} finally {
		console.warn = warn;
	}
});

test("a read that fails once is asked again: a hiccup closes nobody's file to them", async () => {
	const w = world().inMyFiles(BEN, FILE).transcribed(FILE, BEN).pipeline("p-ben", BEN, [FILE], { with: [ANA] });
	const tables = ["external_media_transcripts", "source_vision_index", "source_segment_index", "library_items", "media_files", "provider_file_index"];
	const standing = await Promise.all(tables.map(async (down) => (await fileStanding(w.db(down, true), ANA, [FILE])).get(FILE)));
	assert.deepEqual(standing, tables.map(() => "linked"));
	const own = world().inMyFiles(ANA, FILE).transcribed(FILE, BEN);
	const held = await Promise.all(["users", "provider_file_walks"].map(async (down) => (await fileStanding(own.db(down, true), ANA, [FILE])).get(FILE)));
	assert.deepEqual(held, ["held", "held"], "and so is whether one's own folder has it");
});

// ─── Search and addresses ────────────────────────────────────────────────────

test("search leaves somebody else's file out, by a pipeline and by an index row of one's own", async () => {
	const indexed = (w: ReturnType<typeof world>, pipelineId: string) => {
		w.tables.source_vision_index.push({ id: "v1", provider: HL, provider_file_id: FILE, user_id: ANA, pipeline_id: pipelineId, status: "done" });
		return w;
	};
	const searched = async (w: ReturnType<typeof world>) => {
		const found = await listReachableKeys(w.db(), ANA, {}, { ownSharedStorageListing: async () => ({ files: [], fromIndex: true, complete: true, asOf: 0 }) });
		const one = await assertFileReachable(w.db(), ANA, { provider: HL, fileId: FILE }).then(
			() => true,
			() => false,
		);
		return [found.fileIds.includes(FILE), one];
	};
	const bens = () => world().location("L-ben", [BEN]).inLocation("L-ben", FILE).transcribed(FILE, BEN, HL);
	assert.deepEqual(await searched(indexed(bens().pipeline("p-ana", ANA, [FILE], { provider: HL }), "p-ana")), [false, false]);
	// Indexed once on a pipeline it was taken off again.
	assert.deepEqual(await searched(indexed(bens().pipeline("p-ana", ANA, []), "p-ana")), [false, false]);
	assert.deepEqual(await searched(indexed(bens().pipeline("p-ben", BEN, [], { with: [ANA] }), "p-ben")), [true, true], "on a pipeline of the owner's that is still shared");
	assert.deepEqual(await searched(indexed(world().pipeline("p-ana", ANA, []), "p-ana")), [true, true], "a file of nobody else's");
	const down = await listReachableKeys(indexed(bens().pipeline("p-ana", ANA, []), "p-ana").db("media_files"), ANA, {}, { ownSharedStorageListing: async () => ({ files: [], fromIndex: true, complete: true, asOf: 0 }) });
	assert.equal(down.fileIds.includes(FILE), false);
	assert.ok(down.gaps?.some((gap) => gap.source === "indexed" && gap.how === "failed"), "and the search says something was not read");
});

test("a pipeline's list gives our own listing's address only for a file that may be opened", async () => {
	const url = async (w: ReturnType<typeof world>) => (await listPipelineLibraryFiles(w.db(), ANA)).find((file) => file.id === FILE)?.url;
	assert.equal(await url(world().inMyFiles(BEN, FILE).pipeline("p-ana", ANA, [FILE])), addressOf(FILE), "the address it was chosen with");
	assert.equal(await url(world().inMyFiles(BEN, FILE).pipeline("p-ben", BEN, [FILE], { with: [ANA] })), `https://listed.example/${FILE}`);
	assert.equal(await url(world().inMyFiles(ANA, FILE).pipeline("p-ana", ANA, [FILE])), `https://listed.example/${FILE}`);
	const shared = read("app/api/media/file/[fileId]/route.ts");
	assert.match(shared, /\.eq\("source_id", file\.file_id\)\s*\.eq\("user_id", file\.owner_id\)/, "a shared file's address comes from its owner's library item, not from anybody's");
});

// ─── Work on a file ──────────────────────────────────────────────────────────

test("a job on somebody else's file is refused before it starts", async () => {
	const refused = async (w: ReturnType<typeof world>, tool: string, args: Row) =>
		assertFileJob(w.db(), ANA, tool, args).then(
			() => null,
			(err: unknown) => (err instanceof McpToolError ? err.status : err),
		);
	const bens = world().inMyFiles(BEN, FILE).transcribed(FILE, BEN).pipeline("p-ana", ANA, [FILE]);
	for (const tool of ["source_transcribe", "source_rechunk", "clip_generate_ideas"]) {
		assert.equal(await refused(bens, tool, { provider: MY, fileId: FILE }), 404, tool);
		// The provider is the caller's word too. By its address the file may be worked on, under an id of one's own.
		assert.equal(await refused(bens, tool, { provider: "url", fileId: FILE }), 409, tool);
		assert.equal(await refused(world().pipeline("p-ana", ANA, [FILE]), tool, { provider: MY, fileId: FILE }), null, tool);
		assert.equal(await refused(world().inMyFiles(BEN, FILE).pipeline("p-ben", BEN, [FILE], { with: [ANA] }), tool, { provider: MY, fileId: FILE }), null, tool);
	}
	// An id of the callers' own making that somebody else's transcript is kept under: another one is asked for.
	const taken = world().transcribed("my-video", BEN, "url").transcribed("mine", ANA, "url").transcribed("unclaimed", null, "url");
	assert.equal(await refused(taken, "source_transcribe", { provider: "url", fileId: "my-video" }), 409);
	assert.equal(await refused(taken, "source_transcribe", { provider: "another-name", fileId: "my-video" }), 409);
	assert.equal(await refused(taken, "clip_generate_ideas", { provider: MY, fileId: "my-video" }), 404, "a clip run reads the id's words under any provider");
	const together = world().transcribed("my-video", BEN, "url").pipeline("p-ben", BEN, ["my-video"], { provider: "url", with: [ANA] });
	assert.equal(await refused(together, "clip_generate_ideas", { provider: "url", fileId: "my-video" }), null, "a colleague's, on a pipeline they share");
	assert.equal(await refused(taken, "source_transcribe", { provider: "url", fileId: "mine" }), null);
	assert.equal(await refused(taken, "source_transcribe", { provider: "url", fileId: "unclaimed" }), null);
	assert.equal(await refused(taken, "source_transcribe", { provider: "url", fileId: "new" }), null);
	// The editor's own ids look like storage's. The words are still their first writer's, and nobody else would get them.
	const inEditor = world().transcribed(FILE, BEN, "Editor");
	assert.equal(await refused(inEditor, "source_transcribe", { provider: "Editor", fileId: FILE }), 409);
	assert.equal(await refused(inEditor, "clip_generate_ideas", { provider: MY, fileId: FILE }), null, "and hold up no work on a file of that id");
	// What cannot be read is said as that, not as a missing file.
	const down = await assertFileJob(world().db("source_vision_index"), ANA, "source_transcribe", { provider: MY, fileId: FILE }).catch((err: unknown) => err as McpToolError);
	assert.deepEqual([down?.status, /could not be looked up/.test(down?.message ?? "")], [500, true]);
	// Not asked: a file on the person's own computer, a job on no file, another tool.
	const nothing = { from: () => assert.fail("nothing is read") } as unknown as SupabaseClient;
	await assertFileJob(nothing, ANA, "source_transcribe", { provider: "Local", fileId: FILE });
	await assertFileJob(nothing, ANA, "clip_generate_ideas", {});
	await assertFileJob(nothing, ANA, "editor_export_video", { fileId: FILE });

	// Asked wherever a job row for such a tool is made, before it is.
	const relay = read("lib/mcp/relay.ts");
	const dispatch = relay.slice(relay.indexOf("export async function dispatchBrowserJob("));
	assert.ok(dispatch.indexOf("if (!opts.fileChecked) await assertFileJob(supabase, opts.userId, opts.tool, opts.args);") > 0);
	const handoff = read("app/api/transcribe-handoff/route.ts");
	assert.ok(handoff.indexOf("await assertFileJob(supabase, userId, tool, args);") > 0 && handoff.indexOf("await assertFileJob(") < handoff.indexOf(".insert("));
	const offload = read("app/api/source-transcribe/offload/route.ts");
	assert.ok(offload.indexOf("await assertFileJob(") > 0 && offload.indexOf("await assertFileJob(") < offload.indexOf("fileChecked: true"));
	assert.ok(offload.indexOf("await assertFileJob(") < offload.indexOf('.from("external_media_transcripts")'), "before the parts of a split file are read by its id");
});

test("a finished job's words are not saved over somebody else's, and a file of one's own takes its row back", async () => {
	const saved = async (w: ReturnType<typeof world>, provider = MY, fileId = FILE) => {
		const written: Row[] = [];
		const failed = await persistTranscribeJob(w.writable(written) as never, {
			userId: ANA,
			tool: "source_transcribe",
			args: { provider, fileId, name: "talk.mp4" },
			status: "done",
			result: { transcript: { text: "hello there", words: [{ text: "hello", start: 0, end: 0.4 }, { text: "there", start: 0.4, end: 0.8 }] } },
		} as Parameters<typeof persistTranscribeJob>[1]).then(
			() => null,
			(err: Error) => err.message,
		);
		return { failed, rows: written.filter((row) => row.table === "external_media_transcripts") };
	};
	const others = await saved(world().inMyFiles(BEN, FILE).transcribed(FILE, BEN).pipeline("p-ana", ANA, [FILE]));
	assert.deepEqual([others.failed, others.rows.length], ["File not found", 0]);
	const own = await saved(world().inMyFiles(ANA, FILE).transcribed(FILE, BEN));
	assert.deepEqual([own.failed, own.rows.length, own.rows[0]?.created_by], [null, 1, ANA]);
	const colleague = await saved(world().inMyFiles(BEN, FILE).transcribed(FILE, BEN).pipeline("p-ben", BEN, [FILE], { with: [ANA] }));
	assert.deepEqual([colleague.failed, colleague.rows.length, "created_by" in (colleague.rows[0] ?? {})], [null, 1, false], "a colleague's row stays the colleague's");
	const first = await saved(world());
	assert.deepEqual([first.failed, first.rows[0]?.created_by], [null, ANA]);
	// The same under a link's id, and under one somebody else made up first.
	assert.equal((await saved(world().item(ANA, FILE).transcribed(FILE, BEN, "url"), "url")).rows[0]?.created_by, ANA);
	assert.equal((await saved(world().item(BEN, FILE).transcribed(FILE, BEN, "url"), "url")).failed, "File not found");
	assert.equal((await saved(world().transcribed("interview", BEN, "url"), "url", "interview")).failed, "File not found");
	// A page's words are everybody's who has the pipeline.
	const page = await saved(world().transcribed("page-1", BEN, "Website"), "Website", "page-1");
	assert.deepEqual([page.failed, page.rows.length, "created_by" in (page.rows[0] ?? {})], [null, 1, false]);
});

// ─── Putting a file on a pipeline ────────────────────────────────────────────

test("an id gets onto a pipeline only for a file of one's own; somebody else's is chosen by its address", async () => {
	const entry = (fileId: string, extra: Row = {}) => ({ fileId, provider: MY, sourceId: MY, name: "talk.mp4", url: addressOf(fileId), ...extra });
	const w = world().inMyFiles(BEN, FILE).transcribed(FILE, BEN).inMyFiles(ANA, "her-own");
	const next = {
		subtitles: { on: true },
		selectedFiles: {
			"SharedStorage:theirs": entry(FILE, { parts: [{ fileId: FILE }], totalDurationSec: 60 }),
			"SharedStorage:her-own": entry("her-own"),
			"SharedStorage:no-address": { ...entry(FILE), url: null },
		},
	};
	const kept = await withOwnFileNames(w.db(), { userId: ANA, ownerId: ANA, prevSettings: {}, nextSettings: next });
	assert.deepEqual(kept.subtitles, { on: true });
	assert.deepEqual(
		Object.values(kept.selectedFiles).map((file) => [file.fileId, file.url, "parts" in file, "totalDurationSec" in file]),
		[
			[addressOf(FILE), addressOf(FILE), false, false],
			["her-own", addressOf("her-own"), false, false],
		],
	);
	assert.equal(JSON.stringify(kept).includes(`"fileId":"${FILE}"`), false);

	// What makes it matter: a person can be put on a pipeline without being asked.
	w.pipeline("p-ana", ANA, [], { with: [BEN] });
	w.tables.pipeline_configs[0].generation_settings = kept;
	assert.deepEqual(await opened(w, ANA), NOTHING);

	// Files the pipeline already has are not asked about again, nor is a save that adds none.
	const nothing = { from: () => assert.fail("nothing is read") } as unknown as SupabaseClient;
	assert.equal(await withOwnFileNames(nothing, { userId: ANA, ownerId: ANA, prevSettings: next, nextSettings: next }), next);
	assert.deepEqual(await withOwnFileNames(nothing, { userId: ANA, ownerId: ANA, prevSettings: next, nextSettings: { subtitles: {} } }), { subtitles: {} });
	// Somebody the file's owner works with may add it.
	const together = world().inMyFiles(BEN, FILE).transcribed(FILE, BEN).pipeline("p-ben", BEN, [FILE], { with: [ANA] });
	assert.equal((await foreignFileIds(together.db(), { userId: ANA, prevSettings: {}, nextSettings: next })).size, 0);
	// An address that is itself the name somebody's work is kept under is no way round it.
	const byAddress = world().inMyFiles(BEN, FILE).transcribed(addressOf(FILE), BEN);
	const left = await withOwnFileNames(byAddress.db(), { userId: ANA, ownerId: ANA, prevSettings: {}, nextSettings: { selectedFiles: { a: entry(FILE) } } });
	assert.deepEqual(left.selectedFiles, {});
	assert.deepEqual(selectionByAddress({ selectedFiles: { a: entry("x") } }, new Set([FILE])), { selectedFiles: { a: entry("x") } });
});

test("every way a file gets onto a pipeline asks first", () => {
	const settings = read("app/api/pipeline-configs/route.ts");
	const post = settings.slice(settings.indexOf("export async function POST("), settings.indexOf("export async function PATCH("));
	assert.match(post, /generation_settings: await withOwnFileNames\(supabase, \{/);
	const patch = settings.slice(settings.indexOf("export async function PATCH("));
	assert.ok(patch.indexOf("mergedSettings = await withOwnFileNames(supabase, { userId, ownerId: pipelineOwnerId, prevSettings: prev, nextSettings: mergedSettings });") > 0);
	assert.ok(patch.indexOf("withOwnFileNames(") < patch.indexOf(".update("), "before it is written");
	const tool = read("lib/mcp/tools/sources.ts");
	const select = tool.slice(tool.indexOf('name: "source_select_for_pipeline"'));
	assert.match(select, /if \(\(await fileStanding\(ctx\.supabase, ctx\.userId, \[fileId\]\)\)\.get\(fileId\) === "others"\) \{\s*throw new McpToolError\("File not found", 404\);/);
	// Each of the three places there that saves a selection notes who added a file.
	assert.equal(tool.match(/const selectedFiles = withWhoAdded\(files, gen\.selectedFiles, adderOn\(ctx, (?:ownerId|existing\?\.user_id)\)\);/g)?.length, 3);
	assert.equal(tool.match(/generation_settings: (?:\{ \.\.\.gen, selectedFiles \}|next),/g)?.length, 3);
	assert.match(read("app/api/recorder/complete/route.ts"), /othersFiles\(supabase, claims\.userId, \[body\.fileId\]\)/);
	assert.match(read("app/api/upload-link/complete/route.ts"), /othersFiles\(supabase, claims\.userId, \[body\.fileId\]\)/);
});

test("a pipeline from an account's export file is saved with no more of others' files than any other", async () => {
	const w = world().inMyFiles(BEN, FILE).transcribed(FILE, BEN);
	const written: Row[] = [];
	const files = {
		a: { fileId: FILE, provider: MY, sourceId: MY, name: "theirs.mp4", url: addressOf(FILE), addedBy: BEN },
		b: { fileId: "her-own", provider: MY, sourceId: MY, name: "hers.mp4", url: addressOf("her-own"), addedBy: BEN },
	};
	const rows = [
		{ id: "90000000-0000-4000-8000-000000000001", name: "Moved", generation_settings: { subtitles: { on: true }, selectedFiles: files } },
		{ id: "90000000-0000-4000-8000-000000000002", name: "Without files", generation_settings: { subtitles: { on: true } } },
		{ id: "90000000-0000-4000-8000-000000000003", name: "Without settings", generation_settings: null },
	];
	const result = await importAccountRows(w.writable(written) as never, ANA, "pipeline_configs", rows);
	assert.deepEqual([result.imported, result.failed, written.length], [3, 0, 3]);
	const settings = written.map((row) => row.generation_settings as { subtitles?: unknown; selectedFiles?: Record<string, Row> } | null);
	assert.deepEqual(Object.values(settings[0]?.selectedFiles ?? {}).map((file) => [file.fileId, "addedBy" in file]), [[addressOf(FILE), false], ["her-own", false]]);
	assert.deepEqual([settings[0]?.subtitles, settings[1], settings[2]], [{ on: true }, { subtitles: { on: true } }, null]);
});

test("a run plans from the files that are the account's to use", async () => {
	const video = (fileId: string, name: string) => ({ fileId, provider: MY, sourceId: MY, name, url: addressOf(fileId), contentType: "video/mp4" });
	const note = (fileId: string) => ({ fileId, provider: MY, sourceId: MY, name: `${fileId}.txt`, url: `https://notes.example/${fileId}`, contentType: "text/plain" });
	const w = world().inMyFiles(BEN, FILE).transcribed(FILE, BEN).inMyFiles(BEN, "his-note").inMyFiles(ANA, "her-video").transcribed("her-video", ANA);
	for (const row of w.tables.external_media_transcripts) {
		row.transcript_text = `the words of ${row.provider_file_id}, long enough to count as a transcript of a talk`;
		row.transcript_json = { text: row.transcript_text, words: [] };
	}
	const chosen = [video(FILE, "his.mp4"), video("her-video", "hers.mp4"), note("his-note"), note("her-note")];
	const gathered = await gatherPlannerSources({
		supabase: w.db() as never,
		pipelineId: "p-ana",
		selectedFiles: chosen,
		agent: EMPTY_PIPELINE_AGENT,
		fetchText: async (url) => `read from ${url}`,
		userId: ANA,
	});
	assert.deepEqual(gathered.footage.map((file) => file.fileId), ["her-video"]);
	assert.deepEqual(gathered.blocks.map((block) => block.id).sort(), ["her-note", "her-video"]);
	await assert.rejects(
		gatherPlannerSources({ supabase: w.db("media_files") as never, pipelineId: "p-ana", selectedFiles: chosen, agent: EMPTY_PIPELINE_AGENT, userId: ANA }),
		/could not be read/,
		"and not from a guess",
	);
});
