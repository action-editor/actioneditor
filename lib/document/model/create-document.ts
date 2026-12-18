import { newId } from "./ids";
import { defaultPageSize } from "./page-sizes";
import type { DocumentModel, DocumentPageSize } from "./types";

export function createBlankDocument(options?: {
	id?: string;
	title?: string;
	pageSize?: DocumentPageSize;
}): DocumentModel {
	const now = new Date().toISOString();
	const pageId = newId("page");
	return {
		id: options?.id ?? newId("document"),
		version: 1,
		kind: "pages",
		title: options?.title ?? "Untitled document",
		createdAt: now,
		updatedAt: now,
		pageSize: options?.pageSize ?? defaultPageSize(),
		pages: [{ id: pageId, order: 0 }],
		elements: [],
		groups: [],
		pageGroups: [],
		assets: [],
		sourceKind: "blank",
		processingLocale: "browser-local",
	};
}

export function touchDocument(doc: DocumentModel): DocumentModel {
	return { ...doc, updatedAt: new Date().toISOString() };
}
