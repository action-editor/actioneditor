/**
 * A guest's Product Lab offers, kept in this browser (IndexedDB). Nothing here
 * talks to the server. Built files stay as documents in the local /document
 * store; the offer keeps their document ids.
 */
import { del, get, set } from "idb-keyval";
import type { ProductLabIntake, ProductLabPlan, ProductLabStackItem } from "@/lib/product-lab";

export type LocalOffer = {
	id: string;
	name: string;
	updatedAt: string;
	intake: ProductLabIntake;
	plan: ProductLabPlan | null;
	items: ProductLabStackItem[];
	salesCopy?: string;
};

const OFFER_PREFIX = "product-lab:v1:offer:";
const INDEX_KEY = "product-lab:v1:index";

export const LOCAL_OFFER_PREFIX = "local_offer_";

export function isLocalOfferId(id: string | null | undefined): boolean {
	return !!id && id.startsWith(LOCAL_OFFER_PREFIX);
}

export function newLocalOfferId(): string {
	const rand =
		typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
			? crypto.randomUUID()
			: Math.random().toString(36).slice(2);
	return `${LOCAL_OFFER_PREFIX}${rand}`;
}

type IndexRow = { id: string; name: string; updatedAt: string; itemCount: number };

async function readIndex(): Promise<IndexRow[]> {
	const rows = (await get<IndexRow[]>(INDEX_KEY)) ?? [];
	return Array.isArray(rows) ? rows : [];
}

export async function listLocalOffers(): Promise<IndexRow[]> {
	const rows = await readIndex();
	return [...rows].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getLocalOffer(id: string): Promise<LocalOffer | null> {
	return (await get<LocalOffer>(`${OFFER_PREFIX}${id}`)) ?? null;
}

export async function saveLocalOffer(offer: Omit<LocalOffer, "updatedAt">): Promise<LocalOffer> {
	const saved: LocalOffer = { ...offer, updatedAt: new Date().toISOString() };
	await set(`${OFFER_PREFIX}${offer.id}`, saved);
	const rows = (await readIndex()).filter((r) => r.id !== offer.id);
	rows.push({ id: saved.id, name: saved.name, updatedAt: saved.updatedAt, itemCount: saved.items.length });
	await set(INDEX_KEY, rows);
	return saved;
}

export async function deleteLocalOffer(id: string): Promise<void> {
	await del(`${OFFER_PREFIX}${id}`);
	await set(
		INDEX_KEY,
		(await readIndex()).filter((r) => r.id !== id),
	);
}

export async function duplicateLocalOffer(id: string): Promise<LocalOffer | null> {
	const source = await getLocalOffer(id);
	if (!source) return null;
	const name = `${source.name} copy`;
	return saveLocalOffer({
		...source,
		id: newLocalOfferId(),
		name,
		plan: source.plan ? { ...source.plan, name } : null,
	});
}
