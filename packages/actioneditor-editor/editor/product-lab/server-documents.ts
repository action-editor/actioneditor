/**
 * A stack item's editable document on the server (app/api/product-lab/…/items/[itemId]/document):
 * sent after it is built or edited here, fetched when it is opened in a browser that does not hold
 * the newest copy. Pictures placed in a document travel with it as base64. The caller reads and
 * writes this browser's document store (the panel), so this file only talks to the server.
 */
import { ITEM_DOCUMENT_MAX_BYTES } from "@/lib/product-lab/item-document-store";

type Stored = { id: string; updatedAt: string; kind?: string; assets?: Array<{ id: string }> };

function toBase64(bytes: ArrayBuffer): string {
	const view = new Uint8Array(bytes);
	let out = "";
	for (let i = 0; i < view.length; i += 0x8000) out += String.fromCharCode(...view.subarray(i, i + 0x8000));
	return btoa(out);
}

function fromBase64(text: string): ArrayBuffer {
	const raw = atob(text);
	const view = new Uint8Array(raw.length);
	for (let i = 0; i < raw.length; i++) view[i] = raw.charCodeAt(i);
	return view.buffer;
}

/**
 * Keeps `record` on the server. "ok", "no-pictures" (kept, but its pictures were too large to go
 * with it), "too-large" (not kept), or "failed" (offline, no access, a database not yet updated).
 */
export async function pushItemDocument(
	offerId: string,
	itemId: string,
	record: Stored,
	loadAsset: (documentId: string, assetId: string) => Promise<ArrayBuffer | null>,
	fetchImpl: typeof fetch = fetch,
): Promise<"ok" | "no-pictures" | "too-large" | "failed"> {
	const assets: Record<string, string> = {};
	for (const asset of record.assets ?? []) {
		const bytes = await loadAsset(record.id, asset.id).catch(() => null);
		if (bytes) assets[asset.id] = toBase64(bytes);
	}
	let dropped = false;
	let body = JSON.stringify({ record, assets });
	if (body.length > ITEM_DOCUMENT_MAX_BYTES && Object.keys(assets).length) {
		body = JSON.stringify({ record });
		dropped = true;
	}
	if (body.length > ITEM_DOCUMENT_MAX_BYTES) return "too-large";
	try {
		const res = await fetchImpl(`/api/product-lab/offers/${offerId}/items/${itemId}/document`, {
			method: "PUT",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body,
		});
		if (res.status === 413) return "too-large";
		if (!res.ok) return "failed";
		return dropped ? "no-pictures" : "ok";
	} catch {
		return "failed";
	}
}

/** The server's copy of the item's document, its pictures saved through `saveAsset`. Null when it has none. */
export async function pullItemDocument<T extends Stored>(
	offerId: string,
	itemId: string,
	saveAsset: (documentId: string, assetId: string, bytes: ArrayBuffer) => Promise<void>,
	fetchImpl: typeof fetch = fetch,
): Promise<T | null> {
	try {
		const res = await fetchImpl(`/api/product-lab/offers/${offerId}/items/${itemId}/document`, { credentials: "include" });
		if (!res.ok) return null;
		const json = (await res.json()) as { document?: { record?: T; assets?: Record<string, string> } | null };
		const record = json.document?.record;
		if (!record?.id) return null;
		for (const [assetId, data] of Object.entries(json.document?.assets ?? {})) {
			await saveAsset(record.id, assetId, fromBase64(data)).catch(() => {});
		}
		return record;
	} catch {
		return null;
	}
}
