import path from "node:path";
import { type Page, expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";
import { Account } from "./template-account";
import type { UnsavedCopyHarness } from "./unsaved-copy-entry";

/**
 * The editor saves to the template it has open, whoever put that there.
 *
 * It opens templates without loading the page again, and an AI app opens and starts some in it as well. The editor did
 * not hear of those: its next save, once a minute then and a few seconds after each change now, wrote the new video
 * over the one that had been open. And its page is the router's, which reads a template's row whenever it hears of a
 * new address, and handed that to an editor that had gone on since. Here with the site's router and the real tools of an
 * AI app, in a real browser.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "unsaved-copy-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specResolve(),
		banner: {
			js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };",
		},
		loader: { ".css": "text" },
		logLevel: "silent",
		...specBundleOutput("editor-goes-along"),
	});
	bundle = specBundle(result.outputFiles);
});

const editor = <T>(page: Page, run: (e: UnsavedCopyHarness) => T) =>
	page.evaluate(`(${run})(window.__unsaved)`) as Promise<Awaited<T>>;

const title = (page: Page) => editor(page, (e) => e.title());
const openId = (page: Page) => new URL(page.url()).pathname.split("/").pop();
const offer = (page: Page) => page.getByTestId("unsaved-copy-banner");
const conflict = (page: Page) => page.getByTestId("template-conflict-banner");
const allSaved = (page: Page) => expect.poll(() => editor(page, (e) => e.unsaved()), { timeout: 15_000 }).toBe(false);

/** The site's page of this template, in an account that has these. */
async function start(page: Page, titles: Record<string, string>, id = Object.keys(titles)[0]): Promise<Account> {
	const account = new Account();
	for (const [template, text] of Object.entries(titles)) account.add(template, text);
	await gotoHarness(page);
	await account.serve(page);
	await page.goto(`${HARNESS_ORIGIN}/app/media/editor/${id}`, { waitUntil: "domcontentloaded" });
	await addSpecBundle(page, bundle);
	await editor(page, (e) => e.openPage());
	return account;
}

test("a template opened in place is read once, and what the router sends of it later is not opened over it", async ({ page }) => {
	const account = await start(page, { one: "First video", two: "Second video" });
	await editor(page, (e) => e.openFromMenu("two"));
	expect([await title(page), openId(page)]).toEqual(["Second video", "two"]);
	expect([account.reads, account.pageReads]).toEqual([["two"], ["one"]]);

	// The router hears of the address by the next one that is written, and reads the row that is open here already.
	await editor(page, (e) => {
		e.retitle("Second video, changed");
		e.writeAddress();
	});
	await expect.poll(() => account.pageReads).toEqual(["one", "two"]);
	await editor(page, (e) => e.refresh());
	expect(account.pageReads).toEqual(["one", "two", "two"]);
	expect(await title(page)).toBe("Second video, changed");
	await allSaved(page);
	expect(account.titles()).toEqual({ one: "First video", two: "Second video, changed" });
	expect(account.reads).toEqual(["two"]);
	await editor(page, (e) => e.undo());
	expect(await title(page)).toBe("Second video");
});

test("Back opens the template before, and each has its own changes", async ({ page }) => {
	const account = await start(page, { one: "First video", two: "Second video" });
	await editor(page, (e) => e.retitle("First video, changed"));
	await editor(page, (e) => e.openFromMenu("two"));
	await editor(page, (e) => e.retitle("Second video, changed"));
	await page.evaluate(() => window.history.back());
	await expect.poll(() => title(page), { timeout: 10_000 }).toBe("First video, changed");
	expect(openId(page)).toBe("one");
	expect(account.titles()).toEqual({ one: "First video, changed", two: "Second video, changed" });
	// The page was asked for the first template once, when it was loaded.
	expect(account.pageReads).toEqual(["one"]);

	await page.evaluate(() => window.history.forward());
	await expect.poll(() => title(page), { timeout: 10_000 }).toBe("Second video, changed");
	expect(openId(page)).toBe("two");
	await page.waitForTimeout(1_000);
	await expect(offer(page)).toHaveCount(0);
});

test("a video an AI app starts never lands on the one that is open, and has its own template with the first change", async ({ page }) => {
	const account = await start(page, { one: "First video" });
	await editor(page, (e) => e.retitle("First video, changed"));
	await editor(page, (e) => e.agent.begin("Made by my AI app"));
	// What was open is saved on the way out, and an empty project is not worth a template.
	expect(account.titles()).toEqual({ one: "First video, changed" });
	await page.waitForTimeout(6_000);
	expect([...account.rows.keys()]).toEqual(["one"]);

	await editor(page, (e) => e.agent.addText("Hello"));
	await expect.poll(() => account.titles(), { timeout: 15_000 }).toEqual({ one: "First video, changed", "made-1": "Hello" });
	expect(account.rows.get("made-1")?.name).toBe("Made by my AI app");
	await expect.poll(() => openId(page)).toBe("made-1");

	// The AI app saves it: there, under the name it gives, and not to a second one.
	const saved = await editor(page, (e) => e.agent.save({ name: "Hello video" }));
	expect(saved).toMatchObject({ ok: true, templateId: "made-1", name: "Hello video" });
	expect(account.rows.get("made-1")?.name).toBe("Hello video");
	await editor(page, (e) => e.retitle("Hello again"));
	await expect.poll(() => account.titles(), { timeout: 15_000 }).toEqual({ one: "First video, changed", "made-1": "Hello again" });
});

test("the AI app saves its new video while the editor is giving it a template: it gets one, not two", async ({ page }) => {
	const account = await start(page, { one: "First video" });
	await editor(page, (e) => e.agent.begin("Made by my AI app"));
	account.slow = 2_000;
	await editor(page, (e) => e.agent.addText("Hello"));
	await page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/shotstack-templates"), { timeout: 15_000 });
	const saved = await editor(page, (e) => e.agent.save({ name: "Hello video" }));
	expect(saved).toMatchObject({ templateId: "made-1" });
	await allSaved(page);
	expect(account.titles()).toEqual({ one: "First video", "made-1": "Hello" });
	expect(account.rows.get("made-1")?.name).toBe("Hello video");
});

test("an AI app opens another template: what is changed then is saved there", async ({ page }) => {
	const account = await start(page, { one: "First video", two: "Second video" });
	await editor(page, (e) => e.retitle("First video, changed"));
	await editor(page, (e) => e.agent.open("two"));
	expect([await title(page), openId(page)]).toEqual(["Second video", "two"]);
	await editor(page, (e) => e.retitle("Second video, changed"));
	await expect.poll(() => account.titles(), { timeout: 15_000 }).toEqual({ one: "First video, changed", two: "Second video, changed" });

	// A copy for the AI app: the template it was made of stays as it is from there on.
	const copy = await editor(page, (e) => e.agent.save({ asNew: true, name: "A variation" }));
	expect(copy).toMatchObject({ templateId: "made-1", saved: "created" });
	await expect.poll(() => openId(page)).toBe("made-1");
	await editor(page, (e) => e.retitle("Varied"));
	await expect.poll(() => account.titles(), { timeout: 15_000 }).toEqual({
		one: "First video, changed",
		two: "Second video, changed",
		"made-1": "Varied",
	});
});

test("a template built from a list takes the editor along, and what was open is saved first", async ({ page }) => {
	const account = await start(page, { one: "First video" });
	await editor(page, (e) => e.retitle("First video, changed"));
	const made = await editor(page, (e) => e.agent.author("From a list", "Listed"));
	expect(made).toMatchObject({ templateId: "made-1", elementCount: 1 });
	expect(account.titles()).toEqual({ one: "First video, changed", "made-1": "Listed" });
	await expect.poll(() => openId(page)).toBe("made-1");
	expect(await editor(page, (e) => e.unsaved())).toBe(false);
	await editor(page, (e) => e.retitle("Listed and changed"));
	await expect.poll(() => account.titles(), { timeout: 15_000 }).toEqual({ one: "First video, changed", "made-1": "Listed and changed" });
});

test("an AI app opens the newer version over changes that could not be saved: they are offered, and not written over", async ({ page }) => {
	const account = await start(page, { one: "First video" });
	account.saveElsewhere("one", "Theirs");
	await editor(page, (e) => e.retitle("Mine"));
	await expect(conflict(page)).toBeVisible({ timeout: 15_000 });

	await editor(page, (e) => e.agent.open("one"));
	await expect(conflict(page)).toHaveCount(0);
	expect(await title(page)).toBe("Theirs");
	await expect(offer(page)).toBeVisible();
	await editor(page, (e) => e.agent.addText("More"));
	await allSaved(page);
	await page.getByRole("button", { name: "Bring them back" }).click();
	// It replaces what the AI app has done since, so it asks.
	await offer(page).getByRole("button").first().click();
	await expect.poll(() => title(page), { timeout: 10_000 }).toBe("Mine");
});

test("the person takes the newer version: theirs is let go, and nothing of it is offered", async ({ page }) => {
	const account = await start(page, { one: "First video" });
	account.saveElsewhere("one", "Theirs");
	await editor(page, (e) => e.retitle("Mine"));
	await expect(conflict(page)).toBeVisible({ timeout: 15_000 });
	await page.getByRole("button", { name: "Load newer version" }).click();
	await page.getByRole("button", { name: "Discard and open" }).click();
	await expect(conflict(page)).toHaveCount(0);
	expect(await title(page)).toBe("Theirs");
	expect(await editor(page, (e) => e.unsaved())).toBe(false);
	await page.waitForTimeout(1_500);
	await expect(offer(page)).toHaveCount(0);
	expect(account.titles()).toEqual({ one: "Theirs" });
});

test("back in the tab while a save is on its way: it is nobody else's, and nobody is asked", async ({ page }) => {
	const account = await start(page, { one: "First video" });
	account.slow = 3_000;
	await editor(page, (e) => e.retitle("First video, changed"));
	await page.waitForRequest((request) => request.method() === "PATCH", { timeout: 15_000 });
	await page.evaluate(() => window.dispatchEvent(new Event("focus")));
	await expect.poll(() => account.reads, { timeout: 15_000 }).toEqual(["one"]);
	await allSaved(page);
	await expect(conflict(page)).toHaveCount(0);
	expect(await title(page)).toBe("First video, changed");
	expect(account.saves).toEqual([{ id: "one", title: "First video, changed", status: 200 }]);
});
