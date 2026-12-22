/**
 * The reconcile pass decides whether to delete a user's footage, so its bias has
 * to be provable: anything referenced, anything young, and anything it cannot
 * fully identify must survive. These tests pin that direction, and pin that the
 * script cannot delete without two explicit flags.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { isDeletable, type LedgerObject } from "../lib/storage/object-ledger";
import {
	isReferenced,
	planReconcile,
	RECONCILE_MIN_AGE_DAYS,
	REFERENCE_SOURCES,
} from "../lib/storage/reconcile";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const DAY = 86_400_000;
const NOW = Date.parse("2026-08-06T00:00:00Z");
const old = new Date(NOW - 100 * DAY).toISOString();

function obj(over: Partial<LedgerObject> = {}): LedgerObject {
	return {
		id: "row-1",
		userId: "u1",
		provider: "ghl",
		url: "https://cdn.example/media/abc.mp4",
		ghlMediaId: "ghl-1",
		ghlLocationId: "loc-1",
		supabaseBucket: null,
		supabasePath: null,
		store: "highlevel",
		ref: { media_id: "ghl-1", location_id: "loc-1" },
		sizeBytes: 1_000_000,
		kind: "render",
		createdAt: old,
		...over,
	};
}

const plan = (
	objects: LedgerObject[],
	referenceText: string,
	minAgeDays?: number,
) =>
	planReconcile({
		objects,
		referenceText,
		sources: ["shotstack_templates"],
		now: NOW,
		minAgeDays,
	});

test("an object a saved template still points at is never a candidate", () => {
	const o = obj();
	// This is the shape a template's `edit` JSON has: the URL inside asset.src.
	const templateJson = JSON.stringify({
		edit: { timeline: { tracks: [{ clips: [{ asset: { src: o.url } }] }] } },
	});
	const report = plan([o], templateJson);
	assert.equal(report.candidates.length, 0);
	assert.equal(report.referenced, 1);
});

test("a reference by provider id counts, not just by URL", () => {
	const o = obj({ ghlMediaId: "ghl-xyz" });
	assert.equal(isReferenced(o, JSON.stringify({ media_id: "ghl-xyz" })), true);

	const sup = obj({
		provider: "supabase",
		ghlMediaId: null,
		ghlLocationId: null,
		supabaseBucket: "post-media",
		supabasePath: "u1/proj/file.mp4",
	});
	assert.equal(isReferenced(sup, "…u1/proj/file.mp4…"), true);
});

test("a young object is protected even with no references at all", () => {
	const young = obj({ createdAt: new Date(NOW - 2 * DAY).toISOString() });
	const report = plan([young], "");
	assert.equal(report.candidates.length, 0);
	assert.equal(report.tooYoung, 1);
	// An upload records itself before the template that will reference it saves,
	// so "no references yet" and "abandoned" look identical on day one.
	assert.ok(
		RECONCILE_MIN_AGE_DAYS >= 7,
		"the window has to outlast a slow job",
	);
});

test("an unreferenced, aged object with full identity is the only candidate", () => {
	const report = plan([obj()], "unrelated text");
	assert.equal(report.candidates.length, 1);
	assert.equal(report.candidates[0].reason, "unreferenced");
	assert.equal(report.candidateBytes, 1_000_000);
});

test("an object we cannot identify is reported, never deleted", () => {
	// Recorded before identity capture existed: URL only.
	const partial = obj({ ghlMediaId: null, ghlLocationId: null });
	assert.equal(isDeletable(partial), false);
	const report = plan([partial], "");
	assert.equal(report.candidates.length, 0);
	assert.deepEqual(
		report.notDeletable.map((o) => o.id),
		["row-1"],
		"it still shows up, so the gap is visible rather than silent",
	);
});

test("an object with no URL is treated as in use", () => {
	// Nothing to match against means no evidence of disuse.
	assert.equal(isReferenced(obj({ url: "" }), ""), true);
});

test("every place that persists a media URL is searched", () => {
	const tables = REFERENCE_SOURCES.map((s) => s.table);
	// These names are verified against the live schema rather than guessed. A table
	// that does not exist reads as "no references found", which is the one way this
	// pass could authorize a delete it should not.
	for (const required of [
		"shotstack_templates",
		"shotstack_renders",
		"library_items",
		"pipeline_queue",
		"ghl_scheduled_posts",
		"tts_cloned_voices",
	]) {
		assert.ok(tables.includes(required), `${required} must be searched`);
	}
	// Templates keep URLs inside a JSON blob, so the blob column itself is scanned
	// rather than a list of known fields that a new editor feature could outgrow.
	const templates = REFERENCE_SOURCES.find(
		(s) => s.table === "shotstack_templates",
	);
	assert.ok(templates?.columns.includes("edit"));
	// A saved media library row is the most direct reference an object can have.
	const library = REFERENCE_SOURCES.find(
		(s) => s.table === "library_items",
	);
	assert.ok(library?.columns.includes("url"));
});

test("a non-UUID user id is named as the cause, not repeated per table", async () => {
	// storage_objects.user_id is text while most reference tables use uuid, so a
	// non-UUID id makes six of seven sources unreadable at once. That has to read
	// as one clear cause, since the alternative is six cast errors that look like
	// unrelated flakiness.
	const { collectReferenceText, isUuidShaped } = await import(
		"../lib/storage/reconcile"
	);
	assert.equal(isUuidShaped("00000000-0000-4000-8000-00000000dead"), true);
	assert.equal(isUuidShaped("__ledger_selftest__"), false);

	const queried: string[] = [];
	const fake = {
		from(table: string) {
			queried.push(table);
			return {
				select: () => ({
					eq: () => Promise.resolve({ data: [], error: null }),
				}),
			};
		},
	} as never;

	const missing: string[] = [];
	const { sources } = await collectReferenceText(
		fake,
		"not-a-uuid",
		(table, message) => {
			missing.push(`${table}: ${message}`);
		},
	);

	assert.ok(
		missing.length >= 6,
		"every uuid-keyed source reports itself unreadable",
	);
	assert.ok(
		missing.every((m) => m.includes("is not a UUID")),
		"and says why in words a reader can act on",
	);
	assert.deepEqual(
		sources,
		["pipeline_queue"],
		"only the text-keyed table was actually searched",
	);
	assert.ok(
		!queried.includes("shotstack_templates"),
		"a query guaranteed to fail is not sent",
	);
});

test("deleting needs two explicit flags, and a failed source blocks it", () => {
	const script = read("scripts/reconcile-storage-orphans.ts");
	assert.ok(
		/const APPLY =\s*args\.includes\("--apply"\) && args\.includes\("--yes"\)/.test(
			script,
		),
		"--apply alone must not delete",
	);
	assert.ok(
		/\[dry-run\] would delete/.test(script),
		"the default run says what it would do",
	);
	assert.ok(
		/refusing to delete when a source could not be read/.test(script),
		"an unreadable reference table protected nothing, so nothing may be deleted",
	);
	assert.ok(
		/COULD NOT SEARCH/.test(script),
		"and the report says so loudly rather than looking clean",
	);
});

test("the ledger records what a delete needs, per provider", () => {
	assert.equal(isDeletable(obj()), true, "GHL needs media id + location id");
	assert.equal(isDeletable(obj({ ghlLocationId: null })), false);
	assert.equal(
		isDeletable(
			obj({
				provider: "supabase",
				supabaseBucket: "b",
				supabasePath: "p",
				ghlMediaId: null,
				ghlLocationId: null,
			}),
		),
		true,
		"Supabase needs bucket + path",
	);
	assert.equal(
		isDeletable(
			obj({ provider: "supabase", supabaseBucket: "b", supabasePath: null }),
		),
		false,
	);
});

test("identity is recorded at every upload choke point", () => {
	const myFiles = read("lib/my-files/upload.ts");
	assert.ok(
		/async function storeMyFile[\s\S]{0,3000}recordStorageObject\(\{[\s\S]{0,300}ghlMediaId: result\.ghl\?\.mediaId/.test(myFiles),
		"the byte-upload path records the GHL file id it alone knows",
	);
	assert.ok(
		/uploadForUserByUrl[\s\S]{0,900}ledgerRecord\(/.test(read("integrations/highlevel/url-copy.ts")),
		"and so does the copy from a URL",
	);
	const presigned = read("lib/upload/presigned.ts");
	assert.ok(
		/if \(storeLedger\) await recordStorageObject\(\{\s*\.\.\.storeLedger\.ledger,/.test(presigned),
		"the confirm path records what the store said it holds",
	);
	assert.ok(!/supabasePath/.test(presigned), "and never a Supabase file of the browser's word");

	// Recording must never be able to fail an upload that already succeeded.
	const ledger = read("lib/storage/object-ledger.ts");
	assert.ok(
		/catch \(err\) \{\s*\n\s*console\.warn\("\[storage-ledger\] record failed:/.test(
			ledger,
		),
		"a bookkeeping failure is logged, not thrown",
	);
});

test("a later account store's object is deletable only with a ref and a store that deletes", () => {
	const s3 = obj({ provider: "s3", store: "s3", ghlMediaId: null, ghlLocationId: null, ref: { key: "u1/a.mp4" } });
	assert.equal(isDeletable(s3), false, "no store says it can delete");
	assert.equal(isDeletable(s3, (store) => store === "s3"), true);
	assert.equal(isDeletable({ ...s3, ref: null }, () => true), false, "no ref");
});
