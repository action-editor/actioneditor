import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as XLSX from "xlsx";
import { detectOfficeFormat } from "../lib/io/detect-office-format";

/**
 * Smoke: SheetJS can build a legacy .xls book that our open path understands.
 * Full openLocalXlsFile needs a browser + IDB; here we validate the BIFF/OLE
 * shape that detect + open-xls rely on.
 */
describe("legacy .xls parse shape", () => {
	it("round-trips a SheetJS-written .xls buffer with OLE magic", async () => {
		const aoa = [
			["Item", "Qty"],
			["Widgets", 3],
			["Gadgets", 5],
			["Total", 8],
		];
		const ws = XLSX.utils.aoa_to_sheet(aoa);
		const book = XLSX.utils.book_new();
		XLSX.utils.book_append_sheet(book, ws, "Inventory");
		const written = XLSX.write(book, { bookType: "xls", type: "array" });
		const u8 =
			written instanceof ArrayBuffer
				? new Uint8Array(written)
				: written instanceof Uint8Array
					? written
					: new Uint8Array(written as ArrayBuffer);

		assert.ok(u8.byteLength > 0);
		assert.equal(u8[0], 0xd0);
		assert.equal(u8[1], 0xcf);
		assert.equal(u8[2], 0x11);
		assert.equal(u8[3], 0xe0);

		const loaded = XLSX.read(u8, { type: "array" });
		assert.deepEqual(loaded.SheetNames, ["Inventory"]);
		const sheet = loaded.Sheets.Inventory!;
		assert.equal(sheet.A1?.v ?? sheet.A1?.w, "Item");
		assert.equal(sheet.B2?.v, 3);
		assert.equal(sheet.B4?.v, 8);

		const copy = new Uint8Array(u8.byteLength);
		copy.set(u8);
		const fmt = await detectOfficeFormat(
			new Blob([copy], { type: "application/vnd.ms-excel" }),
			"inventory.xls",
		);
		assert.equal(fmt, "xls");
	});
});
