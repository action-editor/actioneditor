import { expect, test } from "@playwright/test";

/**
 * The icon in the browser tab. Every page names one in its head
 * (src/routes/__root.tsx): the site's own from /admin → Design when one is
 * set, and public/icon.svg when none is, as in this build with no keys. A
 * browser asks for /favicon.ico when a page names none, and so does the
 * desktop app when it asks whether the site is there (public/favicon.ico).
 * Neither file is named by code that would fail without it: a missing one
 * shows only as a blank tab.
 */
test("the icon a page names is served, and so is /favicon.ico", async ({ page, request }) => {
	await page.goto("/login", { waitUntil: "domcontentloaded" });
	const href = await page.locator('link[rel="icon"]').first().getAttribute("href");
	expect(href).toBe("/icon.svg");

	const icon = await request.get("/icon.svg");
	expect(icon.status()).toBe(200);
	expect(icon.headers()["content-type"]).toContain("image/svg+xml");
	expect(await icon.text()).toContain("<svg");

	const favicon = await request.get("/favicon.ico");
	expect(favicon.status()).toBe(200);
	expect(favicon.headers()["content-type"]).toMatch(/^image\//);
});
