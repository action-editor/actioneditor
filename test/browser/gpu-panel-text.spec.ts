/**
 * The GPU studio page (workers/gpu-panel/gpu-panel.html, as the AWS panel serves it) in every language: each text it
 * shows before sign-in, on its settings, and in every job's form is in page-text.json, and the page itself is
 * marked with the language. The texts its script adds later (job lists, messages) are checked in Node by
 * test/gpu-panel-page-text.test.ts.
 */
import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { awsPanelPage } from "../../scripts/gpu-panel-page";

const LANGS = Object.keys(JSON.parse(readFileSync("workers/gpu-panel/page-text.json", "utf8")).languages).filter((l) => l !== "en");

for (const lang of LANGS) {
	test(`GPU studio page in ${lang}: no English left untranslated`, async ({ page }) => {
		const html = awsPanelPage(undefined, lang);
		const errors: string[] = [];
		page.on("pageerror", (e) => errors.push(e.message));
		await page.route("**/*", (route) =>
			new URL(route.request().url()).pathname.startsWith("/api/")
				? route.fulfill({ status: 401, contentType: "application/json", body: "{}" })
				: route.fulfill({ status: 200, contentType: "text/html", body: html }),
		);
		await page.goto("http://panel.test/");
		await expect(page.locator("html")).toHaveAttribute("lang", lang);
		await page.evaluate(() => {
			document.getElementById("login")?.classList.add("hidden");
			document.getElementById("app")?.classList.remove("hidden");
		});
		const kinds = await page.evaluate(() => [...(document.getElementById("kind") as HTMLSelectElement).options].map((o) => o.value));
		expect(kinds.length).toBeGreaterThan(3);
		for (const kind of kinds) await page.selectOption("#kind", kind);
		await page.waitForTimeout(200);
		const missing = await page.evaluate(() => [...(window as unknown as { __pageText: { missing: Set<string> } }).__pageText.missing]);
		expect(missing).toEqual([]);
		expect(errors).toEqual([]);
	});
}

test("GPU studio page: every job's form passes axe, light and dark", async ({ browser }) => {
	const html = awsPanelPage(undefined, "en");
	for (const colorScheme of ["light", "dark"] as const) {
		const context = await browser.newContext({ colorScheme });
		const page = await context.newPage();
		await page.route("**/*", (route) =>
			new URL(route.request().url()).pathname.startsWith("/api/")
				? route.fulfill({ status: 401, contentType: "application/json", body: "{}" })
				: route.fulfill({ status: 200, contentType: "text/html", body: html }),
		);
		await page.goto("http://panel.test/");
		expect((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id), `${colorScheme} sign-in`).toEqual([]);
		await page.evaluate(() => {
			document.getElementById("login")?.classList.add("hidden");
			document.getElementById("app")?.classList.remove("hidden");
		});
		const kinds = await page.evaluate(() => [...(document.getElementById("kind") as HTMLSelectElement).options].map((o) => o.value));
		for (const kind of kinds) {
			await page.selectOption("#kind", kind);
			const found = (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
			expect(found, `${colorScheme} ${kind}`).toEqual([]);
		}
		await context.close();
	}
});
