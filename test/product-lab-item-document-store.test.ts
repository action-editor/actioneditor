import assert from "node:assert/strict";
import { planToDocument, planToWorkbook } from "../lib/document/from-plan";
import {
	ITEM_DOCUMENT_MAX_BYTES,
	ItemDocumentError,
	loadItemDocument,
	parseItemDocumentBundle,
	saveItemDocument,
} from "../lib/product-lab/item-document-store";
import { pullItemDocument, pushItemDocument } from "../packages/actioneditor-editor/editor/product-lab/server-documents";

const doc = planToDocument({ title: "Plan", kind: "planner", sections: [{ title: "Phase one", body: "Pick the goal." }] });
const wb = planToWorkbook({ title: "Tracker", kind: "tracker", habits: ["Post"] });

/** A table in memory that answers the calls the store makes. */
function fakeSupabase() {
	const rows = new Map<string, Record<string, unknown>>();
	const client = {
		from: () => ({
			upsert: async (row: Record<string, unknown>) => {
				rows.set(String(row.item_id), row);
				return { error: null };
			},
			select: () => {
				const where: Record<string, unknown> = {};
				const q = {
					eq: (col: string, value: unknown) => {
						where[col] = value;
						return q;
					},
					maybeSingle: async () => {
						const row = rows.get(String(where.item_id));
						return { data: row && row.offer_id === where.offer_id ? row : null, error: null };
					},
				};
				return q;
			},
		}),
	};
	return { client: client as never, rows };
}

async function main() {
	// What a browser sends is checked before it is kept.
	assert.equal(parseItemDocumentBundle({ record: doc }).record.id, doc.id);
	assert.equal(parseItemDocumentBundle({ record: wb }).record.kind, "workbook");
	for (const bad of [null, {}, { record: [] }, { record: { id: "", kind: "pages" } }, { record: { id: "x", kind: "video" } }, { record: { id: "x", kind: "pages" } }]) {
		assert.throws(() => parseItemDocumentBundle(bad), ItemDocumentError);
	}
	const huge = { record: { ...doc, title: "x".repeat(ITEM_DOCUMENT_MAX_BYTES) } };
	assert.throws(() => parseItemDocumentBundle(huge), (e: unknown) => e instanceof ItemDocumentError && e.status === 413);
	// Only strings are pictures.
	assert.deepEqual(parseItemDocumentBundle({ record: doc, assets: { a: "QUJD", b: 5 } }).assets, { a: "QUJD" });

	// Kept and read back; another offer's id does not read it.
	const db = fakeSupabase();
	await saveItemDocument(db.client, { offerId: "offer-1", itemId: "item-1", bundle: parseItemDocumentBundle({ record: doc, assets: { a: "QUJD" } }), userId: "u1" });
	const back = await loadItemDocument(db.client, { offerId: "offer-1", itemId: "item-1" });
	assert.equal(back?.record.id, doc.id);
	assert.deepEqual(back?.assets, { a: "QUJD" });
	assert.equal(await loadItemDocument(db.client, { offerId: "offer-2", itemId: "item-1" }), null);
	assert.equal(await loadItemDocument(db.client, { offerId: "offer-1", itemId: "item-9" }), null);

	// The browser side: a document with a picture goes up and comes back whole.
	const sent: { url: string; method?: string; body?: string }[] = [];
	let stored: unknown = null;
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		sent.push({ url, method: init?.method, body: init?.body as string | undefined });
		if (init?.method === "PUT") {
			stored = parseItemDocumentBundle(JSON.parse(init.body as string));
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}
		return new Response(JSON.stringify({ document: stored }), { status: 200 });
	}) as unknown as typeof fetch;
	const picture = new Uint8Array([137, 80, 78, 71, 0, 255, 1, 2]).buffer;
	const withPicture = { ...doc, assets: [{ id: "asset-1", mime: "image/png", name: "a.png", byteLength: 8 }] };
	assert.equal(await pushItemDocument("offer-1", "item-1", withPicture, async () => picture, fetchImpl), "ok");
	assert.equal(sent[0].url, "/api/product-lab/offers/offer-1/items/item-1/document");
	const saved: Record<string, ArrayBuffer> = {};
	const pulled = await pullItemDocument<typeof withPicture>("offer-1", "item-1", async (docId, assetId, bytes) => void (saved[`${docId}:${assetId}`] = bytes), fetchImpl);
	assert.equal(pulled?.id, doc.id);
	assert.deepEqual([...new Uint8Array(saved[`${doc.id}:asset-1`])], [137, 80, 78, 71, 0, 255, 1, 2]);

	// Pictures too large to travel: the document still goes, without them.
	const big = new Uint8Array(ITEM_DOCUMENT_MAX_BYTES).buffer;
	assert.equal(await pushItemDocument("offer-1", "item-1", withPicture, async () => big, fetchImpl), "no-pictures");
	assert.equal(JSON.parse(sent.at(-1)?.body ?? "{}").assets, undefined);
	// The document itself too large: nothing is sent.
	const before = sent.length;
	assert.equal(await pushItemDocument("offer-1", "item-1", { ...doc, title: "x".repeat(ITEM_DOCUMENT_MAX_BYTES) } as never, async () => null, fetchImpl), "too-large");
	assert.equal(sent.length, before);
	// A server that refuses, or none: said, not thrown.
	assert.equal(await pushItemDocument("o", "i", doc, async () => null, (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch), "failed");
	assert.equal(await pullItemDocument("o", "i", async () => {}, (async () => { throw new Error("offline"); }) as unknown as typeof fetch), null);
	assert.equal(await pullItemDocument("o", "i", async () => {}, (async () => new Response(JSON.stringify({ document: null }), { status: 200 })) as unknown as typeof fetch), null);

	console.log("product-lab-item-document-store: ok");
}

void main().catch((e) => {
	console.error(e);
	process.exit(1);
});
