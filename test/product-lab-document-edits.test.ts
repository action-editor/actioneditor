import assert from "node:assert/strict";
import { documentEdited, markDocumentSynced } from "../packages/actioneditor-editor/editor/product-lab/document-edits";

const store = new Map<string, string>();
const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };

// A document just built: nothing to write back.
const built = { id: "doc_1", createdAt: "2026-12-14T10:00:00.000Z", updatedAt: "2026-12-14T10:00:00.000Z" };
assert.equal(documentEdited(built, storage), false);

// Edited in the document editor: the offer's file is behind.
const edited = { ...built, updatedAt: "2026-12-14T10:05:00.000Z" };
assert.equal(documentEdited(edited, storage), true);

// Once the file is written again it is in step, until the next edit.
markDocumentSynced(edited, storage);
assert.equal(documentEdited(edited, storage), false);
assert.equal(documentEdited({ ...edited, updatedAt: "2026-12-14T10:09:00.000Z" }, storage), true);

// No storage (private mode): an edited document still counts as edited.
assert.equal(documentEdited(edited, null), true);
markDocumentSynced(edited, null);

console.log("product-lab-document-edits: ok");
