/**
 * On-device persistence for page documents, workbooks, and binary assets.
 * Nothing here uploads to a server — IndexedDB only.
 */
import { del, get, keys, set } from "idb-keyval";
import type { DocumentModel } from "../model/types";
import type { LocalListItem, LocalRecordKind, WorkbookModel } from "../sheet/types";

export type LocalRecord = DocumentModel | WorkbookModel;

const DOC_PREFIX = "document-editor:v1:doc:";
const ASSET_PREFIX = "document-editor:v1:asset:";
const INDEX_KEY = "document-editor:v1:index";

function docKey(id: string): string {
	return `${DOC_PREFIX}${id}`;
}

function assetKey(documentId: string, assetId: string): string {
	return `${ASSET_PREFIX}${documentId}:${assetId}`;
}

function isWorkbook(rec: LocalRecord): rec is WorkbookModel {
	return (rec as WorkbookModel).kind === "workbook";
}

function normalizeRecord(rec: LocalRecord): LocalRecord {
	if (isWorkbook(rec)) return rec;
	// Migrate Phase 0 page docs that lack kind/sourceKind.
	const doc = rec as DocumentModel;
	return {
		...doc,
		kind: doc.kind ?? "pages",
		sourceKind:
			doc.sourceKind ??
			(doc.sourcePdfAssetId || doc.sourceAssetId ? "pdf" : "blank"),
		sourceAssetId: doc.sourceAssetId ?? doc.sourcePdfAssetId,
	};
}

function toListItem(rec: LocalRecord): LocalListItem {
	const normalized = normalizeRecord(rec);
	if (isWorkbook(normalized)) {
		return {
			id: normalized.id,
			kind: "workbook",
			title: normalized.title,
			updatedAt: normalized.updatedAt,
			unitCount: normalized.sheets.length,
			sourceName: normalized.sourceFileName,
		};
	}
	const source =
		normalized.sourceFileName ??
		(normalized.sourceAssetId
			? normalized.assets.find((a) => a.id === normalized.sourceAssetId)?.name
			: normalized.sourcePdfAssetId
				? normalized.assets.find((a) => a.id === normalized.sourcePdfAssetId)
						?.name
				: undefined);
	return {
		id: normalized.id,
		kind: "pages",
		title: normalized.title,
		updatedAt: normalized.updatedAt,
		unitCount: normalized.pages.length,
		sourceName: source,
	};
}

/** @deprecated Prefer LocalListItem — kept for older imports. */
export type DocumentListItem = LocalListItem & {
	pageCount: number;
};

function toLegacyListItem(item: LocalListItem): DocumentListItem {
	return { ...item, pageCount: item.unitCount };
}

export async function listLocalDocuments(): Promise<DocumentListItem[]> {
	const index = (await get<Array<LocalListItem | DocumentListItem>>(INDEX_KEY)) ?? [];
	return index
		.map((item) => {
			const unitCount =
				"unitCount" in item && typeof item.unitCount === "number"
					? item.unitCount
					: "pageCount" in item && typeof item.pageCount === "number"
						? item.pageCount
						: 0;
			const kind = (item as LocalListItem).kind ?? "pages";
			return toLegacyListItem({
				id: item.id,
				kind: kind as LocalRecordKind,
				title: item.title,
				updatedAt: item.updatedAt,
				unitCount,
				sourceName: item.sourceName,
			});
		})
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function writeIndex(items: LocalListItem[]): Promise<void> {
	await set(INDEX_KEY, items);
}

export async function saveLocalDocument(doc: LocalRecord): Promise<void> {
	const normalized = normalizeRecord(doc);
	await set(docKey(normalized.id), normalized);
	const index = await listLocalDocuments();
	const next: LocalListItem[] = index
		.filter((item) => item.id !== normalized.id)
		.map((item) => ({
			id: item.id,
			kind: (item.kind ?? "pages") as LocalRecordKind,
			title: item.title,
			updatedAt: item.updatedAt,
			unitCount: item.unitCount ?? item.pageCount,
			sourceName: item.sourceName,
		}));
	next.unshift(toListItem(normalized));
	await writeIndex(next);
}

export async function loadLocalDocument(
	id: string,
): Promise<LocalRecord | null> {
	const rec = await get<LocalRecord>(docKey(id));
	if (!rec) return null;
	return normalizeRecord(rec);
}

export async function deleteLocalDocument(id: string): Promise<void> {
	await del(docKey(id));
	const index = await listLocalDocuments();
	await writeIndex(
		index
			.filter((item) => item.id !== id)
			.map(
				(item): LocalListItem => ({
					id: item.id,
					kind: (item.kind ?? "pages") as LocalRecordKind,
					title: item.title,
					updatedAt: item.updatedAt,
					unitCount: item.unitCount ?? item.pageCount,
					sourceName: item.sourceName,
				}),
			),
	);

	const allKeys = await keys();
	const prefix = `${ASSET_PREFIX}${id}:`;
	await Promise.all(
		allKeys
			.filter((k) => typeof k === "string" && k.startsWith(prefix))
			.map((k) => del(k)),
	);
}

export async function saveLocalAsset(
	documentId: string,
	assetId: string,
	bytes: ArrayBuffer | Uint8Array,
): Promise<void> {
	const copy =
		bytes instanceof ArrayBuffer
			? bytes.slice(0)
			: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
	await set(assetKey(documentId, assetId), copy);
}

export async function loadLocalAsset(
	documentId: string,
	assetId: string,
): Promise<ArrayBuffer | null> {
	const data = await get<ArrayBuffer>(assetKey(documentId, assetId));
	return data ?? null;
}

export async function loadLocalAssetBlob(
	documentId: string,
	assetId: string,
	mime: string,
): Promise<Blob | null> {
	const data = await loadLocalAsset(documentId, assetId);
	if (!data) return null;
	return new Blob([data], { type: mime });
}
