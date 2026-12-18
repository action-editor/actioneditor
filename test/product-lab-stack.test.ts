import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { replaceOfferItems } from "../lib/product-lab/store";
import {
	attachStackItem,
	mergeKeepReadyItems,
	packFilename,
	patchStackItem,
	recalcTotalValue,
	removeStackItem,
	reorderStack,
	slugifyFilename,
	type ProductLabStackItem,
} from "../lib/product-lab";

function item(partial: Partial<ProductLabStackItem> & Pick<ProductLabStackItem, "id" | "title">): ProductLabStackItem {
	return {
		role: "bonus",
		kind: "pdf",
		source: "generated",
		brief: "b",
		valueUsd: 10,
		status: "ready",
		sortOrder: 0,
		...partial,
	};
}

{
	const a = item({ id: "a", title: "A", valueUsd: 5, sortOrder: 0 });
	const b = item({ id: "b", title: "B", valueUsd: 7, sortOrder: 1 });
	assert.equal(recalcTotalValue([a, b]), 12);
	const removed = removeStackItem([a, b], "a");
	assert.equal(removed.length, 1);
	assert.equal(removed[0].id, "b");
	assert.equal(removed[0].sortOrder, 0);
	const reordered = reorderStack([a, b], ["b", "a"]);
	assert.deepEqual(reordered.map((i) => i.id), ["b", "a"]);
	assert.equal(reordered[0].sortOrder, 0);
}

{
	const ready = item({ id: "x", title: "X", brief: "old", status: "ready" });
	const patched = patchStackItem([ready], "x", { brief: "new" });
	assert.equal(patched[0].status, "draft");
	assert.equal(patched[0].brief, "new");
	const attached = attachStackItem({
		items: patched,
		title: "Clip.mp4",
		libraryFileId: "lib_1",
		source: "attached",
	});
	assert.equal(attached.length, 2);
	assert.equal(attached[1].kind, "file");
	assert.equal(attached[1].status, "ready");
	assert.equal(attached[1].libraryFileId, "lib_1");
	assert.ok(!attached[1].documentId);
	const withDoc = attachStackItem({
		items: patched,
		title: "Local brief",
		documentId: "doc_1",
		kind: "pdf",
		source: "attached",
	});
	assert.equal(withDoc[1].documentId, "doc_1");
	assert.equal(withDoc[1].kind, "pdf");
}

{
	const ready = item({ id: "ready-pdf", title: "Core PDF", role: "core", kind: "pdf", status: "ready" });
	const draft = item({ id: "old-bonus", title: "Old bonus", role: "bonus", kind: "slideshow", status: "draft" });
	const planned = [
		item({ id: "new-pdf", title: "New PDF", role: "core", kind: "pdf", status: "draft" }),
		item({ id: "new-vid", title: "New video", role: "bonus", kind: "slideshow", status: "draft" }),
	];
	const merged = mergeKeepReadyItems([ready, draft], planned);
	assert.deepEqual(merged.map((i) => i.id), ["ready-pdf", "new-vid"]);
	assert.equal(merged[0].status, "ready");
}

{
	assert.equal(slugifyFilename("Habit Checklist!!"), "habit-checklist");
	const name = packFilename(item({ id: "z", title: "Habit Checklist", role: "core" }), 0, "pdf");
	assert.equal(name, "01-core-habit-checklist.pdf");
	assert.equal(
		packFilename(item({ id: "c", title: "Offer cover", kind: "images", role: "extra" }), 3, "png"),
		"00-cover.png",
	);
}

// A title-only patch leaves every other field alone (it used to null the brief).
{
	const a = item({ id: "a", title: "A", brief: "keep", valueUsd: 9, source: "uploaded" });
	const [patched] = patchStackItem([a], "a", {
		title: "B",
		brief: undefined,
		valueUsd: undefined,
	});
	assert.equal(patched.title, "B");
	assert.equal(patched.brief, "keep");
	assert.equal(patched.valueUsd, 9);
}

type Row = Record<string, unknown>;

/** Just enough of the query builder for the writes under test. */
function fakeDb(tables: Record<string, Row[]>, failOn?: (table: string, op: string, rows: Row[]) => boolean) {
	const from = (table: string) => {
		const filters: Array<(r: Row) => boolean> = [];
		let op = "select";
		let payload: Row[] = [];
		const q = {
			select: () => q,
			eq: (k: string, v: unknown) => (filters.push((r) => r[k] === v), q),
			in: (k: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[k])), q),
			order: () => q,
			limit: () => q,
			insert: (rows: Row | Row[]) => ((op = "insert"), (payload = [rows].flat()), q),
			upsert: (rows: Row[]) => ((op = "upsert"), (payload = rows), q),
			update: (patch: Row) => ((op = "update"), (payload = [patch]), q),
			delete: () => ((op = "delete"), q),
			maybeSingle: () => run().then((r) => ({ ...r, data: (r.data as Row[])[0] ?? null })),
			single: () => run().then((r) => ({ ...r, data: (r.data as Row[])[0] ?? null })),
			// biome-ignore lint/suspicious/noThenProperty: a fake of a thenable query builder
			then: (ok: (v: unknown) => unknown, no?: (e: unknown) => unknown) => run().then(ok, no),
		};
		const run = async (): Promise<{ data: unknown; error: unknown }> => {
			const rows = (tables[table] ??= []);
			const hits = rows.filter((r) => filters.every((f) => f(r)));
			if (op !== "select" && failOn?.(table, op, payload)) {
				return { data: null, error: new Error(`${op} refused`) };
			}
			if (op === "insert") rows.push(...payload);
			if (op === "upsert") {
				for (const row of payload) {
					const hit = rows.find((r) => r.id === row.id);
					if (hit) Object.assign(hit, row);
					else rows.push(row);
				}
			}
			if (op === "update") for (const r of hits) Object.assign(r, payload[0]);
			if (op === "delete") tables[table] = rows.filter((r) => !hits.includes(r));
			return { data: hits, error: null };
		};
		return q;
	};
	return { from } as unknown as SupabaseClient;
}

const OFFER = "11111111-1111-4111-8111-111111111111";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

async function storeTests() {
	// A refused write leaves the offer's list as it was.
	{
		const tables = { product_lab_stack_items: [{ id: A, offer_id: OFFER, title: "keep" }] as Row[] };
		const db = fakeDb(tables, (_t, op) => op === "upsert");
		await assert.rejects(replaceOfferItems(db, OFFER, [item({ id: A, title: "changed" })]));
		assert.equal(tables.product_lab_stack_items.length, 1, "the row survives a failed write");
		assert.equal(tables.product_lab_stack_items[0].title, "keep");
	}
	// Kept rows update, new rows insert, dropped rows go, other offers are untouched.
	{
		const other = { id: C, offer_id: "other", title: "theirs" };
		const tables = {
			product_lab_stack_items: [
				{ id: A, offer_id: OFFER, title: "a" },
				{ id: B, offer_id: OFFER, title: "b" },
				other,
			] as Row[],
		};
		await replaceOfferItems(fakeDb(tables), OFFER, [
			item({ id: A, title: "a2" }),
			item({ id: "not-a-uuid", title: "new" }),
		]);
		const mine = tables.product_lab_stack_items.filter((r) => r.offer_id === OFFER);
		assert.deepEqual(mine.map((r) => r.title).sort(), ["a2", "new"]);
		assert.ok(tables.product_lab_stack_items.includes(other));
		const added = mine.find((r) => r.title === "new");
		assert.match(String(added?.id), /^[0-9a-f-]{36}$/, "a new row gets a real id");
	}
	// An empty list empties the offer.
	{
		const tables = { product_lab_stack_items: [{ id: A, offer_id: OFFER, title: "a" }] as Row[] };
		await replaceOfferItems(fakeDb(tables), OFFER, []);
		assert.equal(tables.product_lab_stack_items.length, 0);
	}
}

storeTests().then(
	() => console.log("product-lab-stack: ok"),
	(err) => {
		console.error(err);
		process.exit(1);
	},
);
