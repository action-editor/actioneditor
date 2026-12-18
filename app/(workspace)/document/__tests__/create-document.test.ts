import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createBlankDocument } from "../lib/model/create-document";

describe("createBlankDocument", () => {
	it("marks processing as browser-local", () => {
		const doc = createBlankDocument({ id: "document_test" });
		assert.equal(doc.id, "document_test");
		assert.equal(doc.version, 1);
		assert.equal(doc.kind, "pages");
		assert.equal(doc.processingLocale, "browser-local");
		assert.equal(doc.pages.length, 1);
		assert.equal(doc.elements.length, 0);
	});
});
