import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createBlankDocument } from "../lib/model/create-document";
import { newId } from "../lib/model/ids";

describe("page model helpers", () => {
	it("supports add/reorder/delete page structures", () => {
		const doc = createBlankDocument({ id: "doc_pages" });
		const p2 = { id: newId("page"), order: 1 };
		const p3 = { id: newId("page"), order: 2 };
		let pages = [...doc.pages, p2, p3];
		assert.equal(pages.length, 3);

		// move last to middle
		const last = pages[2]!;
		pages = [pages[0]!, last, pages[1]!].map((p, i) => ({ ...p, order: i }));
		assert.equal(pages[1]?.id, last.id);

		// delete middle
		pages = pages
			.filter((p) => p.id !== last.id)
			.map((p, i) => ({ ...p, order: i }));
		assert.equal(pages.length, 2);
		assert.equal(pages[0]?.order, 0);
		assert.equal(pages[1]?.order, 1);
	});
});
