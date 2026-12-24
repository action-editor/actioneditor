import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import type ExcelJSModule from "exceljs";
import { addSpecBundle, gotoHarness, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * Merge Data → Import CSV or Excel in a real browser: an .xlsx comes in as
 * Excel shows it (dates, money, percentages, saved formula values) under a
 * title row, a row hidden by a filter is left out and the toast says so, a
 * workbook with two filled sheets asks which one (then axe on that chooser,
 * light and dark), and a CSV still imports.
 */

const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

let bundle: SpecBundle;
let css: string;

async function appCss(): Promise<string> {
	const require = createRequire(import.meta.filename);
	const tailwindPath = require.resolve("@tailwindcss/postcss");
	const postcss = createRequire(tailwindPath)("postcss");
	const tailwind = require("@tailwindcss/postcss");
	const from = path.join(import.meta.dirname, "..", "..", "app", "globals.css");
	const out = await postcss([(tailwind.default ?? tailwind)()]).process(await readFile(from, "utf8"), { from });
	return out.css;
}

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "merge-table-import-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specResolve(),
		banner: { js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };" },
		loader: { ".css": "text" },
		logLevel: "silent",
		...specBundleOutput("merge-table-import"),
	});
	bundle = specBundle(result.outputFiles);
	css = await appCss();
});

/**
 * ExcelJS's one-file build. Its Node entry requires uuid, which is an ES
 * module since uuid 12, and a require of an ES module fails under
 * Playwright's loader ("is from a module not been linked"): no test of the
 * suite could start. The one-file build carries its own copy.
 */
function excelJs(): typeof ExcelJSModule {
	return createRequire(import.meta.filename)("exceljs/dist/exceljs.min.js");
}

async function workbook(secondSheet: boolean): Promise<Buffer> {
	const wb = new (excelJs().Workbook)();
	const ws = wb.addWorksheet("Leads");
	ws.addRow(["Spring leads"]);
	ws.addRow(["First Name", "PRICE", "OFF", "SIGNED", "TOTAL"]);
	const r = ws.addRow(["Ana", 9, 0.2, new Date(Date.UTC(2026, 11, 2)), { formula: "B3*2", result: 18 }]);
	r.getCell(2).numFmt = '"$"#,##0.00';
	r.getCell(3).numFmt = "0%";
	r.getCell(4).numFmt = "m/d/yyyy";
	r.getCell(5).numFmt = '"$"#,##0.00';
	ws.addRow(["Filtered out", 1]).hidden = true;
	ws.addRow(["Bo", 15]);
	if (secondSheet) {
		const w2 = wb.addWorksheet("Partners");
		w2.addRow(["FIRST_NAME", "PRICE"]);
		w2.addRow(["Cy", 5]);
	}
	return Buffer.from(await wb.xlsx.writeBuffer());
}

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

async function open(page: Page, theme: "light" | "dark") {
	await gotoHarness(page);
	await page.addStyleTag({ content: css });
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__mergeTable?.mount)).toBe("function");
	await page.evaluate((t) => window.__mergeTable.mount(t), theme);
	await expect(page.getByRole("button", { name: "Import CSV or Excel" })).toBeVisible();
}

const created = (page: Page) => page.evaluate(() => window.__mergeTable.created);
const toasts = (page: Page) => page.evaluate(() => window.__mergeTable.toasts());
const fileInput = (page: Page) => page.locator("input[type=file][accept*='.xlsx']");

test("an .xlsx imports as Excel shows it; a filtered row is left out and said so", async ({ page }) => {
	await open(page, "light");
	await fileInput(page).setInputFiles({ name: "Spring Leads.xlsx", mimeType: XLSX_TYPE, buffer: await workbook(false) });
	await expect.poll(async () => (await created(page)).length).toBe(1);
	const [imp] = await created(page);
	expect(imp?.name).toBe("Spring Leads");
	expect(imp?.data.rows.map((r) => r.values)).toEqual([
		{ FIRST_NAME: "Ana", PRICE: "$9.00", OFF: "20%", SIGNED: "12/2/2026", TOTAL: "$18.00" },
		{ FIRST_NAME: "Bo", PRICE: "15", OFF: "", SIGNED: "", TOTAL: "" },
	]);
	const done = (await toasts(page)).find((n) => n.type === "success");
	expect(done?.title).toBe("Imported 2 rows");
	expect(done?.message).toContain("1 row hidden in Excel was left out.");
});

for (const theme of ["light", "dark"] as const) {
	test(`a workbook with two filled sheets asks which one (${theme})`, async ({ page }) => {
		await open(page, theme);
		await fileInput(page).setInputFiles({ name: "Leads.xlsx", mimeType: XLSX_TYPE, buffer: await workbook(true) });
		const dialog = page.getByRole("dialog", { name: "Which sheet?" });
		await expect(dialog).toBeVisible();
		await expect(dialog.getByText("Leads has more than one sheet with rows. Pick the one to import.")).toBeVisible();
		await expect(dialog.getByRole("button", { name: /Leads\s*2 rows/ })).toBeVisible();

		const axe = await new AxeBuilder({ page }).include("[role=dialog]").withTags(WCAG_TAGS).analyze();
		expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(", ")}`)).toEqual([]);

		await dialog.getByRole("button", { name: /Partners\s*1 row/ }).click();
		await expect(dialog).toBeHidden();
		await expect.poll(async () => (await created(page)).map((c) => c.name)).toEqual(["Leads – Partners"]);
		expect((await created(page))[0]?.data.rows.map((r) => r.values)).toEqual([{ FIRST_NAME: "Cy", PRICE: "5" }]);
	});
}

test("closing the sheet chooser imports nothing; a CSV still imports", async ({ page }) => {
	await open(page, "light");
	await fileInput(page).setInputFiles({ name: "Leads.xlsx", mimeType: XLSX_TYPE, buffer: await workbook(true) });
	await expect(page.getByRole("dialog", { name: "Which sheet?" })).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByRole("dialog")).toBeHidden();
	expect(await created(page)).toEqual([]);
	expect((await toasts(page)).filter((n) => n.type === "error")).toEqual([]);

	await fileInput(page).setInputFiles({ name: "leads.csv", mimeType: "text/csv", buffer: Buffer.from('FIRST_NAME,PRICE\nAna,"$9.00"\n') });
	await expect.poll(async () => (await created(page)).map((c) => c.name)).toEqual(["leads"]);
	expect((await created(page))[0]?.data.rows[0]?.values).toEqual({ FIRST_NAME: "Ana", PRICE: "$9.00" });
});
