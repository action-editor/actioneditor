/**
 * Whether a document was edited in the document editor since the offer's file was last written
 * from it. The offer keeps a PDF or sheet exported from the document; the document itself lives in
 * this browser and changes under it. A document nobody touched has `updatedAt` equal to
 * `createdAt`; once its file is written again, the version it was written from is remembered here
 * (per browser, like the document).
 */
type Stamped = { id: string; createdAt: string; updatedAt: string };
type Store = Pick<Storage, "getItem" | "setItem">;

const KEY = "product-lab:doc-synced:";

function safeStorage(): Store | null {
	try {
		return typeof localStorage === "undefined" ? null : localStorage;
	} catch {
		return null;
	}
}

/** The offer's file is older than the document. */
export function documentEdited(doc: Stamped, storage: Store | null = safeStorage()): boolean {
	let synced: string | null = null;
	try {
		synced = storage?.getItem(KEY + doc.id) ?? null;
	} catch {
		/* private mode */
	}
	return doc.updatedAt !== (synced ?? doc.createdAt);
}

/** The offer's file now holds this version of the document. */
export function markDocumentSynced(doc: Stamped, storage: Store | null = safeStorage()): void {
	try {
		storage?.setItem(KEY + doc.id, doc.updatedAt);
	} catch {
		/* private mode or full */
	}
}
