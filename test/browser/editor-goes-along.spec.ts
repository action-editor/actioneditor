import { readFile } from "node:fs/promises";
import path from "node:path";
import { type Page, expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";
import { Account, edit, editWithField, fallbackIn, type Row, textsIn } from "./template-account";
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

type EditorWindow = { __unsaved: UnsavedCopyHarness };

const editor = <T>(page: Page, run: (e: UnsavedCopyHarness) => T) =>
	page.evaluate(`(${run})(window.__unsaved)`) as Promise<Awaited<T>>;

const title = (page: Page) => editor(page, (e) => e.title());
const openId = (page: Page) => new URL(page.url()).pathname.split("/").pop();
const offer = (page: Page) => page.getByTestId("unsaved-copy-banner");
const conflict = (page: Page) => page.getByTestId("template-conflict-banner");
const allSaved = (page: Page) => expect.poll(() => editor(page, (e) => e.unsaved()), { timeout: 15_000 }).toBe(false);

/** The texts in each copy of unsaved changes this browser keeps. */
const keptTexts = (page: Page) =>
	page
		.evaluate(
			() =>
				new Promise<string[]>((resolve, reject) => {
					const opened = indexedDB.open("openreel-unsaved");
					opened.onerror = () => reject(opened.error);
					opened.onsuccess = () => {
						const all = opened.result.transaction("copies").objectStore("copies").getAll();
						all.onerror = () => reject(all.error);
						all.onsuccess = () => resolve(all.result.map((copy: { edit: string }) => copy.edit));
						opened.result.close();
					};
				}),
		)
		.then((edits) => edits.map((kept) => textsIn(JSON.parse(kept)).sort()));

/** The site's page of the first of these templates, in an account that has them. */
async function start(page: Page, titles: Record<string, string>, rows: Record<string, Partial<Row>> = {}): Promise<Account> {
	const account = new Account();
	for (const [template, text] of Object.entries(titles)) account.add(template, text, rows[template]);
	await gotoHarness(page);
	await account.serve(page);
	await openPage(page, Object.keys(titles)[0]);
	return account;
}

async function openPage(page: Page, id: string): Promise<void> {
	await page.goto(`${HARNESS_ORIGIN}/app/media/editor/${id}`, { waitUntil: "domcontentloaded" });
	await addSpecBundle(page, bundle);
	await editor(page, (e) => e.openPage());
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

test("an AI app saves while the person opens another template: that one is not written over the first", async ({ page }) => {
	const account = await start(page, { one: "First video", two: "Second video" });
	account.slow = 2_000;
	await editor(page, (e) => e.retitle("First video, changed"));
	// The editor's own save is on its way, and the AI app's waits for its turn.
	await page.waitForRequest((request) => request.method() === "PATCH", { timeout: 15_000 });
	const saving = editor(page, (e) =>
		e.agent.save({ templateId: "one" }).then(
			() => "saved",
			(err: Error) => err.message,
		),
	);
	await editor(page, (e) => e.openInPlace("two"));
	expect(await saving).toContain("Nothing was saved: the editor went on to another project");
	expect(account.titles()).toEqual({ one: "First video, changed", two: "Second video" });
	expect([await title(page), openId(page)]).toEqual(["Second video", "two"]);
});

test("a template saved elsewhere is read again in the tab that comes back to it, and nothing is asked", async ({ page }) => {
	const account = await start(page, { one: "First video" });
	account.saveElsewhere("one", "Theirs");
	await page.evaluate(() => window.dispatchEvent(new Event("focus")));
	await expect.poll(() => title(page), { timeout: 10_000 }).toBe("Theirs");
	await page.waitForTimeout(1_500);
	await expect(offer(page)).toHaveCount(0);
	await expect(conflict(page)).toHaveCount(0);
	expect(account.saves).toEqual([]);
});

test("a newer version of the template is not read over the video an AI app has begun in its place", async ({ page }) => {
	const account = await start(page, { one: "First video" });
	await editor(page, (e) => e.agent.begin("Made by my AI app"));
	account.saveElsewhere("one", "Theirs");
	await page.evaluate(() => window.dispatchEvent(new Event("focus")));
	await page.waitForTimeout(1_500);
	expect(await title(page)).toBeNull();
	await editor(page, (e) => e.agent.addText("Hello"));
	await expect.poll(() => account.titles(), { timeout: 15_000 }).toEqual({ one: "Theirs", "made-1": "Hello" });
});

test("a change made in the last moment before a newer version takes its place is offered", async ({ page }) => {
	const account = await start(page, { one: "First video" });
	// Theirs has a drawing that is read from its own address, after the editor saw that nothing was changed here.
	const drawing = `${HARNESS_ORIGIN}/media/mark.svg`;
	let send = () => {};
	const asked = new Promise<void>((resolve) => {
		void page.route(drawing, async (route) => {
			resolve();
			await new Promise<void>((go) => {
				send = go;
			});
			await route.fulfill({ status: 200, contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><path d="M0 0h9v9z"/></svg>' });
		});
	});
	account.saveElsewhere("one", "Theirs");
	const theirs = account.rows.get("one")?.edit as ReturnType<typeof edit>;
	theirs.timeline.tracks.push({ clips: [{ asset: { type: "svg", src: drawing }, start: 0, length: 6 }] } as never);
	await page.evaluate(() => window.dispatchEvent(new Event("focus")));
	await asked;
	await editor(page, (e) => e.retitle("Mine"));
	send();
	await expect.poll(() => title(page), { timeout: 10_000 }).toBe("Theirs");
	await expect(offer(page)).toBeVisible();
	await page.getByRole("button", { name: "Bring them back" }).click();
	await expect.poll(() => title(page), { timeout: 10_000 }).toBe("Mine");
});

for (const [what, elsewhere, nextChanged] of [
	["saved when that is open", false, false],
	["refused when that is open", true, false],
	["refused when that is open and changed", true, true],
] as const) {
	test(`a change made while the next template is on its way is ${what}: it is about the one before`, async ({ page }) => {
		const account = await start(page, { one: "First video", two: "Second video" });
		if (elsewhere) account.saveElsewhere("one", "Somebody else's");
		account.arrives.two = 6_000;
		account.slow = 3_000;
		await editor(page, async (e) => {
			const opening = e.openFromMenu("two");
			await new Promise((r) => setTimeout(r, 500));
			e.retitle("Changed on the way out");
			await opening;
		});
		// Its save began by itself, and the answer is on its way.
		expect([await title(page), account.saves.length]).toEqual(["Second video", 1]);
		if (nextChanged) await editor(page, (e) => e.addText("Added"));
		await page.waitForTimeout(8_000);
		await expect(conflict(page)).toHaveCount(0);
		await expect.poll(() => editor(page, (e) => e.unsaved())).toBe(false);
		expect(await editor(page, (e) => e.titles())).toEqual(nextChanged ? ["Added", "Second video"] : ["Second video"]);
		expect(account.saves.map(({ id, status }) => [id, status])).toEqual([["one", elsewhere ? 409 : 200], ...(nextChanged ? [["two", 200]] : [])]);
		// Nor is it read again, for a newer version of the other one.
		expect(account.reads.filter((id) => id === "two")).toHaveLength(1);
		await editor(page, (e) => e.openFromMenu("one"));
		await page.waitForTimeout(1_000);
		await expect(offer(page)).toHaveCount(elsewhere ? 1 : 0);
		expect(await title(page)).toBe(elsewhere ? "Somebody else's" : "Changed on the way out");
	});
}

test("a save says which template it went to, for the export that renders it, a new video's too", async ({ page }) => {
	const account = await start(page, { one: "First video" });
	expect(await editor(page, (e) => e.saveForExport())).toBe("one");
	await editor(page, async (e) => {
		e.autoSave(false);
		await e.agent.begin("Made by my AI app");
		await e.agent.addText("Hello");
	});
	expect(await editor(page, (e) => e.saveForExport())).toBe("made-1");
	expect(account.titles()).toEqual({ one: "First video", "made-1": "Hello" });
});

/** An account on the page of a built-in, which it may not write to. */
async function startOnBuiltin(page: Page, more: Partial<Row> = {}): Promise<Account> {
	const account = new Account();
	account.add("theirs", "As they made it", { is_builtin: true, mine: false, ...more });
	await gotoHarness(page);
	await account.serve(page);
	await openPage(page, "theirs");
	return account;
}

test("an export's save of a built-in goes on in the copy, in this page: another page would end the export", async ({ page }) => {
	const account = await startOnBuiltin(page);
	await editor(page, (e) => e.retitle("With my change"));
	await expect.poll(() => keptTexts(page)).toEqual([["With my change"]]);
	expect(await editor(page, (e) => e.saveForExport())).toBe("theirs-clone");
	expect([openId(page), await title(page), await editor(page, (e) => e.unsaved())]).toEqual(["theirs-clone", "With my change", false]);
	expect(account.pageReads).toEqual(["theirs"]);
	// It is the account's own, and saved by itself like any other.
	await editor(page, (e) => e.retitle("And another"));
	await allSaved(page);
	expect(account.titles()).toEqual({ theirs: "As they made it", "theirs-clone": "And another" });
	expect(await keptTexts(page)).toEqual([]);
});

test("a template is saved and left for another page at once: it is filed in its pipeline all the same", async ({ page }) => {
	const account = await start(page, { one: "First video" });
	Object.assign(account, { pipeline: "pipe-1", filing: 3_000 });
	await editor(page, (e) => {
		e.onPipeline("pipe-1");
		e.retitle("First video, changed");
	});
	const asked = page.waitForRequest("**/api/pipeline-configs**");
	await page.getByRole("button", { name: "Save template", exact: true }).click();
	await asked;
	await page.waitForTimeout(300);
	// The copy is filed at once, and its page would open long before the first one is.
	account.filing = 0;
	await editor(page, (e) => void e.clone());
	await page.waitForURL("**/app/media/editor/one-clone");
	expect(account.filed).toContain("one");
});

test("another text for a merge field is saved like any change, though the project itself is the same", async ({ page }) => {
	const account = await start(page, { one: "", two: "Second video" }, { one: { edit: editWithField("First video") } });
	// Long enough open that no save of anything else is on its way.
	await page.waitForTimeout(5_500);
	expect(await editor(page, (e) => e.unsaved())).toBe(false);
	await editor(page, (e) => e.setFallback("TITLE", "Another text"));
	expect(await editor(page, (e) => e.unsaved())).toBe(true);
	await allSaved(page);
	expect(account.saves).toHaveLength(1);

	// And when the template is left at once.
	await editor(page, (e) => e.setFallback("TITLE", "And another"));
	await editor(page, (e) => e.openFromMenu("two"));
	expect(account.saves).toHaveLength(2);
});

/** An account whose template "one" has the merge field TITLE, which a table row fills, and another template. */
const startWithField = (page: Page) => start(page, { one: "", two: "Second video" }, { one: { edit: editWithField("First video") } });

/** What "one" is saved as: its texts, and what TITLE shows without a row. */
function savedAs(account: Account): [string[], string | undefined] {
	const has = account.rows.get("one")?.edit;
	// An undo step made under the row has its clip as it was then.
	expect(JSON.stringify(has, (_, value) => (value?.find === "EDIT_HISTORY" ? undefined : value))).not.toContain("From the row");
	return [textsIn(has).sort(), fallbackIn(has)];
}

test("a table row on the canvas is no change, and is in no save of the template it was shown on", async ({ page }) => {
	const account = await startWithField(page);
	await editor(page, (e) => e.showRow({ TITLE: "From the row" }));
	expect(await editor(page, (e) => [e.title(), e.rowShown(), e.rowPicked()])).toEqual(["From the row", true, "row-1"]);
	await page.waitForTimeout(5_500);
	expect(await editor(page, (e) => e.unsaved())).toBe(false);
	expect(account.saves).toEqual([]);

	// Only looked at: nothing to save on the way to another one, and the row does not come along.
	await editor(page, (e) => e.openFromMenu("two"));
	expect([await title(page), await editor(page, (e) => e.rowShown())]).toEqual(["Second video", false]);
	expect(account.saves).toEqual([]);
	await editor(page, (e) => e.openFromMenu("one"));
	await page.waitForTimeout(1_000);
	await expect(offer(page)).toHaveCount(0);

	// Changed while it is shown: saved once the person takes the row off, as the template is without it.
	await editor(page, async (e) => {
		await e.showRow({ TITLE: "From the row" });
		await e.agent.addText("Added");
	});
	await page.waitForTimeout(5_500);
	expect(account.saves).toEqual([]);
	await editor(page, (e) => e.showRow(null));
	await expect.poll(() => account.saves.length, { timeout: 15_000 }).toBe(1);
	expect(savedAs(account)).toEqual([["Added", "{{ TITLE }}"], "First video"]);
});

// It may suit that row alone, and the template is every row's.
const waysOut: Array<[string, (e: UnsavedCopyHarness) => unknown, "auto-save off"?]> = [
	["the person opens another template", (e) => e.openFromMenu("two")],
	["the person, who has auto-save switched off, opens another template", (e) => e.openFromMenu("two"), "auto-save off"],
	["an AI app opens another template", (e) => e.agent.open("two")],
	["an AI app starts a new video", (e) => e.agent.begin("Made by my AI app")],
	["an AI app builds a template from a list", (e) => e.agent.author("Made by my AI app", "Hello")],
	["the person goes on to another page of the site", (e) => e.leave()],
];
for (const [what, goOn, off] of waysOut) {
	test(`changed under a table row, then ${what}: it is not saved for every row but offered, without the row's own text`, async ({ page }) => {
		const account = await startWithField(page);
		if (off) await editor(page, (e) => e.autoSave(false));
		await editor(page, async (e) => {
			await e.showRow({ TITLE: "From the row" });
			await e.agent.addText("Added");
		});
		await editor(page, goOn);
		expect(await editor(page, (e) => [e.rowShown(), e.rowPicked()])).toEqual([false, null]);
		await page.waitForTimeout(1_000);
		expect(account.saves.filter((save) => save.id === "one")).toEqual([]);
		for (const row of account.rows.values()) expect(JSON.stringify(row.edit)).not.toContain("From the row");

		if (off) await editor(page, (e) => e.autoSave(true));
		await openPage(page, "one");
		await expect(offer(page)).toBeVisible();
		expect(await editor(page, (e) => e.titles())).toEqual(["First video"]);
		await page.getByRole("button", { name: "Bring them back" }).click();
		await expect(offer(page)).toHaveCount(0);
		expect(await editor(page, (e) => e.titles())).toEqual(["Added", "First video"]);
		await allSaved(page);
		expect(savedAs(account)).toEqual([["Added", "{{ TITLE }}"], "First video"]);
	});
}

test("what was done to a title under a table row is undone once the row is off: the template keeps its own words", async ({ page }) => {
	const account = await startWithField(page);
	const now = () => editor(page, (e) => [e.title(), e.size()]);
	expect(await now()).toEqual(["First video", 56]);
	await editor(page, async (e) => {
		await e.showRow({ TITLE: "From the row" });
		e.enlarge(90);
	});
	// Left alone for a moment, it is a step of its own.
	await page.waitForTimeout(800);
	await editor(page, async (e) => {
		e.retitle("Typed over it");
		await e.showRow(null);
	});
	const steps = [];
	for (const way of ["undo", "undo", "redo", "redo"] as const) {
		await page.evaluate((to) => (window as unknown as EditorWindow).__unsaved[to](), way);
		steps.push(await now());
	}
	expect(steps).toEqual([["First video", 90], ["First video", 56], ["First video", 90], ["First video", 90]]);
	await allSaved(page);
	expect(savedAs(account)).toEqual([["{{ TITLE }}"], "First video"]);
	// A step from before the row takes back its own change alone, and the row's words stay on the canvas.
	await editor(page, async (e) => {
		await e.showRow({ TITLE: "From the row" });
		await e.undo();
		await e.undo();
	});
	expect(await now()).toEqual(["From the row", 56]);
});

test("another template does not open: the one with a table row on it stays as it was shown", async ({ page }) => {
	const account = await startWithField(page);
	await editor(page, async (e) => {
		await e.showRow({ TITLE: "From the row" });
		await e.agent.addText("Added");
	});
	account.online = false;
	await editor(page, (e) => e.openFromMenu("two").catch(() => {}));
	account.online = true;
	expect(await editor(page, (e) => [e.titles(), e.rowShown()])).toEqual([["Added", "From the row"], true]);
	expect([openId(page), account.saves]).toEqual(["one", []]);
	await editor(page, (e) => e.showRow(null));
	await allSaved(page);
	expect(savedAs(account)).toEqual([["Added", "{{ TITLE }}"], "First video"]);
});

test("the page is reloaded with a table row on the canvas: what was changed is offered, without the row", async ({ page }) => {
	const account = await startWithField(page);
	await editor(page, (e) => e.showRow({ TITLE: "From the row" }));
	await page.reload({ waitUntil: "domcontentloaded" });
	await openPage(page, "one");
	await page.waitForTimeout(1_500);
	await expect(offer(page)).toHaveCount(0);

	await editor(page, async (e) => {
		await e.showRow({ TITLE: "From the row" });
		await e.agent.addText("Added");
	});
	await page.reload({ waitUntil: "domcontentloaded" });
	await openPage(page, "one");
	await expect(offer(page)).toBeVisible();
	expect(account.saves).toEqual([]);
	await page.getByRole("button", { name: "Bring them back" }).click();
	await expect(offer(page)).toHaveCount(0);
	expect(await editor(page, (e) => e.titles())).toEqual(["Added", "First video"]);
	await allSaved(page);
	expect(savedAs(account)).toEqual([["Added", "{{ TITLE }}"], "First video"]);
});

test("the tab is hidden with a table row on the canvas: the row stays, and what was changed under it is kept, not saved", async ({ page }) => {
	const account = await startWithField(page);
	await editor(page, async (e) => {
		await e.showRow({ TITLE: "From the row" });
		e.hideTab();
	});
	expect([await title(page), await editor(page, (e) => e.rowShown()), await keptTexts(page)]).toEqual(["From the row", true, []]);

	// A phone may end a hidden tab without another word.
	await editor(page, async (e) => {
		await e.agent.addText("Added");
		e.hideTab();
	});
	expect(await keptTexts(page)).toEqual([["Added", "{{ TITLE }}"]]);
	await page.waitForTimeout(5_500);
	expect(account.saves).toEqual([]);
	expect(await editor(page, (e) => [e.titles(), e.rowShown()])).toEqual([["Added", "From the row"], true]);
});

test("a Generate run while a table row is shown: the row is there again when it ends, and goes as it would have", async ({ page }) => {
	const account = await startWithField(page);
	await editor(page, async (e) => {
		await e.showRow({ TITLE: "From the row" });
		await e.generate("two", () => e.hideTab());
	});
	expect(await editor(page, (e) => [e.titles(), e.rowShown(), e.unsaved()])).toEqual([["From the row"], true, false]);
	await editor(page, async (e) => {
		await e.agent.addText("Added");
		await e.generate("two", () => e.hideTab());
	});
	expect(await keptTexts(page)).toEqual([["Added", "{{ TITLE }}"]]);
	await page.waitForTimeout(5_500);
	expect(account.saves).toEqual([]);
	await editor(page, (e) => e.showRow(null));
	expect(await editor(page, (e) => e.titles())).toEqual(["Added", "First video"]);
	await allSaved(page);
	expect(savedAs(account)).toEqual([["Added", "{{ TITLE }}"], "First video"]);
});

test("the editor is closed while a Generate run goes on, with a table row shown: opened again, it has the template and saves it", async ({ page }) => {
	const account = await startWithField(page);
	await editor(page, async (e) => {
		await e.showRow({ TITLE: "From the row" });
		e.addText("Added");
		await e.generate("two", () => e.leave());
		await e.openPage();
	});
	expect(await editor(page, (e) => [e.titles(), e.rowShown(), e.rowPicked()])).toEqual([["First video"], false, null]);
	await expect(offer(page)).toBeVisible();
	await page.getByRole("button", { name: "Discard them" }).click();
	await editor(page, (e) => e.addText("Added later"));
	await allSaved(page);
	expect(savedAs(account)).toEqual([["Added later", "{{ TITLE }}"], "First video"]);
});

const rowButton = (page: Page) => page.getByRole("button", { name: "Save as this row’s template" });

/** A row of a pipeline's table on the template all its rows are made from, and a change made for that row. */
async function changedForOneRow(page: Page, server: Partial<Account> = {}): Promise<Account> {
	const account = await startWithField(page);
	Object.assign(account, { pipeline: "pipe-1" }, server);
	await editor(page, async (e) => {
		e.onPipeline("pipe-1");
		await e.showRow({ TITLE: "From the row" });
		e.addText("Added");
	});
	return account;
}

test("a table row is given a template of its own: that has what was changed for it, and no other row's video has", async ({ page }) => {
	// Each takes longer than the editor waits before it saves a change by itself.
	const account = await changedForOneRow(page, { forking: 5_500, slow: 5_500 });
	await rowButton(page).click();
	await expect.poll(() => openId(page), { timeout: 25_000 }).toBe("own-row-1");
	await openPage(page, "own-row-1");
	// It has the row as it was shown, its own text too.
	expect(await editor(page, (e) => [e.titles(), e.rowShown(), e.rowPicked(), e.unsaved()])).toEqual([["Added", "From the row"], false, null, false]);
	const own = account.rows.get("own-row-1")?.edit;
	expect([textsIn(own).sort(), fallbackIn(own)]).toEqual([["Added", "{{ TITLE }}"], "From the row"]);
	// Nothing for the others: no save, no offer, and no group of the pipeline made from it.
	expect(account.saves.map((save) => save.id)).toEqual(["own-row-1"]);
	expect(account.filed).toEqual([]);
	account.slow = 0;
	await editor(page, (e) => e.openFromMenu("one"));
	await page.waitForTimeout(1_000);
	await expect(offer(page)).toHaveCount(0);
	expect(await editor(page, (e) => e.titles())).toEqual(["First video"]);
	expect(savedAs(account)).toEqual([["{{ TITLE }}"], "First video"]);
});

test("a change made just before a table row is picked is saved in the template, and what follows it is that row's alone", async ({ page }) => {
	const account = await startWithField(page);
	Object.assign(account, { pipeline: "pipe-1", slow: 1_000 });
	await editor(page, async (e) => {
		e.onPipeline("pipe-1");
		e.addText("Before");
		await e.showRow({ TITLE: "From the row" });
		e.addText("Added");
	});
	expect(savedAs(account)).toEqual([["Before", "{{ TITLE }}"], "First video"]);
	await rowButton(page).click();
	await expect.poll(() => openId(page), { timeout: 15_000 }).toBe("own-row-1");
	expect(textsIn(account.rows.get("own-row-1")?.edit).sort()).toEqual(["Added", "Before", "{{ TITLE }}"]);
	await openPage(page, "one");
	await page.waitForTimeout(1_000);
	await expect(offer(page)).toHaveCount(0);
	expect(savedAs(account)).toEqual([["Before", "{{ TITLE }}"], "First video"]);
});

test("the last table row picked is shown when the template takes long to save, and none once the template is left", async ({ page }) => {
	const account = await startWithField(page);
	account.slow = 4_000;
	await editor(page, (e) => {
		e.addText("Before");
		for (const row of ["row-1", "row-2"]) void e.showRow({ TITLE: `From ${row}` }, row);
	});
	await expect.poll(() => editor(page, (e) => e.titles()), { timeout: 5_000 }).toEqual(["Before", "From row-2"]);
	expect(await editor(page, (e) => e.rowPicked())).toBe("row-2");
	expect(account.saves.length).toBe(1);

	// "No row" pressed while one is on its way.
	await editor(page, (e) => e.showRow(null));
	await allSaved(page);
	await editor(page, (e) => {
		e.addText("Another");
		void e.showRow({ TITLE: "From row-1" });
		return e.showRow(null);
	});
	await page.waitForTimeout(3_500);
	expect(await editor(page, (e) => [e.titles(), e.rowShown(), e.rowPicked()])).toEqual([["Another", "Before", "First video"], false, null]);
	await allSaved(page);

	// And another template opened: by the menu, which waits for the save, and into the page as it is, which does not.
	await editor(page, (e) => {
		e.addText("A third");
		void e.showRow({ TITLE: "From row-1" });
		return e.openFromMenu("two");
	});
	await page.waitForTimeout(3_500);
	const second = [["Second video"], false, null];
	expect(await editor(page, (e) => [e.titles(), e.rowShown(), e.rowPicked()])).toEqual(second);
	await editor(page, (e) => e.openFromMenu("one"));
	await editor(page, (e) => {
		e.addText("A fourth");
		void e.showRow({ TITLE: "From row-1" });
		return e.openInPlace("two");
	});
	await page.waitForTimeout(3_500);
	expect(await editor(page, (e) => [e.titles(), e.rowShown(), e.rowPicked()])).toEqual(second);
	await expect.poll(() => savedAs(account)).toEqual([["A fourth", "A third", "Another", "Before", "{{ TITLE }}"], "First video"]);
});

test("a table row's own template cannot be saved: the change is still that row's alone, and a second try has it", async ({ page }) => {
	const account = await changedForOneRow(page, { broken: "own-row-1" });
	await rowButton(page).click();
	await expect(page.getByText("The database is away")).toBeVisible();
	await page.waitForTimeout(5_500);
	expect(await editor(page, (e) => [e.titles(), e.rowShown()])).toEqual([["Added", "From the row"], true]);
	expect([openId(page), account.saves.filter((save) => save.id === "one")]).toEqual(["one", []]);
	account.broken = null;
	await rowButton(page).click();
	await expect.poll(() => openId(page), { timeout: 15_000 }).toBe("own-row-1");
	expect(textsIn(account.rows.get("own-row-1")?.edit).sort()).toEqual(["Added", "{{ TITLE }}"]);
	expect(savedAs(account)).toEqual([["{{ TITLE }}"], "First video"]);
});

/** The question that comes before a table row's own template is saved over. */
const replaceQuestion = (page: Page) => page.getByRole("alertdialog", { name: "Replace this row’s own template?" });

/** A table row that somebody has worked on in a template of its own, and a change made for it elsewhere. */
async function changedForRowWithItsOwn(page: Page): Promise<Account> {
	const account = await changedForOneRow(page);
	account.add("own-row-1", "Worked on for an hour", { name: "First video — row", kind: "fork", merge_row_id: "row-1" });
	return account;
}

test("a table row has a template of its own already: that is replaced when the person says so, and not before", async ({ page }) => {
	const account = await changedForRowWithItsOwn(page);
	await rowButton(page).click();
	await expect(replaceQuestion(page)).toContainText(/“First video — row”, last saved Jan 1, 2027.*what it holds now is lost/);
	// Enter is no, as Escape is.
	await page.keyboard.press("Enter");
	await expect(replaceQuestion(page)).toHaveCount(0);
	await expect(rowButton(page)).toBeEnabled();
	// Read once: "Saved" would be there for two seconds.
	expect(await page.getByRole("button", { name: "Save template" }).textContent()).toBe("Save");
	await expect(page.getByText("Could not save")).toHaveCount(0);
	expect([account.saves, account.titles()["own-row-1"], openId(page)]).toEqual([[], "Worked on for an hour", "one"]);
	expect(await editor(page, (e) => [e.titles(), e.rowShown()])).toEqual([["Added", "From the row"], true]);

	await rowButton(page).click();
	await replaceQuestion(page).getByRole("button", { name: "Replace" }).click();
	await expect.poll(() => openId(page), { timeout: 15_000 }).toBe("own-row-1");
	expect(account.saves.map((save) => save.id)).toEqual(["own-row-1"]);
	expect(textsIn(account.rows.get("own-row-1")?.edit).sort()).toEqual(["Added", "{{ TITLE }}"]);
});

test("a table row's own template is saved elsewhere while the person is asked whether to replace it: they are asked anew", async ({ page }) => {
	const account = await changedForRowWithItsOwn(page);
	await rowButton(page).click();
	await expect(replaceQuestion(page)).toBeVisible();
	account.saveElsewhere("own-row-1", "Worked on for two hours");
	await replaceQuestion(page).getByRole("button", { name: "Replace" }).click();
	await expect(page.getByText("This row’s own template was saved somewhere else meanwhile, so it was not replaced. Try again if you still want to replace it.")).toBeVisible();
	expect(account.titles()["own-row-1"]).toBe("Worked on for two hours");
	// Nothing is wrong with the template that is open, whose banner would load it again without the change.
	await expect(conflict(page)).toHaveCount(0);
	expect(await editor(page, (e) => [e.titles(), e.rowShown()])).toEqual([["Added", "From the row"], true]);

	await rowButton(page).click();
	await replaceQuestion(page).getByRole("button", { name: "Replace" }).click();
	await expect.poll(() => openId(page), { timeout: 15_000 }).toBe("own-row-1");
	expect(textsIn(account.rows.get("own-row-1")?.edit).sort()).toEqual(["Added", "{{ TITLE }}"]);
});

test("a table row's own template was open here before it was saved elsewhere: the person's yes is for the one it is now", async ({ page }) => {
	const account = await startWithField(page);
	account.pipeline = "pipe-1";
	account.add("own-row-1", "Worked on for an hour", { kind: "fork", merge_row_id: "row-1" });
	await editor(page, (e) => e.openFromMenu("own-row-1"));
	await editor(page, (e) => e.openFromMenu("one"));
	account.saveElsewhere("own-row-1", "Worked on for two hours");
	await editor(page, async (e) => {
		e.onPipeline("pipe-1");
		await e.showRow({ TITLE: "From the row" });
		e.addText("Added");
	});
	await rowButton(page).click();
	await replaceQuestion(page).getByRole("button", { name: "Replace" }).click();
	await expect.poll(() => openId(page), { timeout: 15_000 }).toBe("own-row-1");
	expect(textsIn(account.rows.get("own-row-1")?.edit).sort()).toEqual(["Added", "{{ TITLE }}"]);
	await expect(conflict(page)).toHaveCount(0);
});

test("another table row is shown while the person is asked whether to replace the first one's own template: it is not put into that", async ({ page }) => {
	const account = await changedForRowWithItsOwn(page);
	await rowButton(page).click();
	await expect(replaceQuestion(page)).toBeVisible();
	await editor(page, (e) => e.showRow({ TITLE: "From another row" }, "row-2"));
	await replaceQuestion(page).getByRole("button", { name: "Replace" }).click();
	await expect(page.getByText("This row is no longer the one shown, so nothing was saved for it.")).toBeVisible();
	expect([account.saves, account.titles()["own-row-1"]]).toEqual([[], "Worked on for an hour"]);
});

test("a table row's own template that is open is saved from the row's menu like any: nobody is asked, and a newer version is not replaced", async ({ page }) => {
	const account = new Account();
	account.pipeline = "pipe-1";
	account.add("own-row-1", "", { edit: editWithField("From the row"), kind: "fork", merge_row_id: "row-1" });
	await gotoHarness(page);
	await account.serve(page);
	await openPage(page, "own-row-1");
	await editor(page, async (e) => {
		e.onPipeline("pipe-1");
		e.showTab("own-row-1");
		await e.showRow({ TITLE: "From the row" });
		e.addText("Added");
	});
	const saveFromMenu = async () => {
		await page.locator("[data-tour='merge-row-picker'] button").first().click();
		await page.locator("#merge-row-picker-menu").getByRole("button", { name: "Save as this row’s template" }).click();
	};
	await saveFromMenu();
	await expect.poll(() => account.saves.map((save) => save.id)).toEqual(["own-row-1"]);
	await expect(replaceQuestion(page)).toHaveCount(0);
	expect(textsIn(account.rows.get("own-row-1")?.edit).sort()).toEqual(["Added", "{{ TITLE }}"]);

	account.saveElsewhere("own-row-1", "Worked on elsewhere");
	await editor(page, (e) => e.addText("Added later"));
	await saveFromMenu();
	await expect(conflict(page)).toBeVisible();
	expect(account.titles()["own-row-1"]).toBe("Worked on elsewhere");
});

test("another template is opened while a table row is given its own: that one is not written into it", async ({ page }) => {
	const account = await changedForOneRow(page, { forking: 3_000 });
	await rowButton(page).click();
	await editor(page, (e) => e.openFromMenu("two"));
	await expect(page.getByText("Another template was opened meanwhile")).toBeVisible({ timeout: 10_000 });
	expect([await title(page), openId(page), account.saves]).toEqual(["Second video", "two", []]);
	expect(textsIn(account.rows.get("own-row-1")?.edit)).toEqual(["{{ TITLE }}"]);
	// What was changed for the row is kept, as whenever a template is left like this.
	await openPage(page, "one");
	await expect(offer(page)).toBeVisible();
});

// The second answer takes longer than an opening waits for a save (lib/template/save-turn.ts).
for (const slow of [2_500, 17_000]) {
	test(`another template is opened while a table row's own is saved for ${slow / 1000} seconds: that one is not written into it, and stays open`, async ({ page }) => {
		test.setTimeout(60_000);
		const account = await changedForOneRow(page, { slow });
		await rowButton(page).click();
		await expect.poll(() => account.saves.length).toBe(1);
		const answered = page.waitForTimeout(slow + 6_000);
		await editor(page, (e) => e.openFromMenu("two"));
		expect(await title(page)).toBe("Second video");
		await answered;
		expect(await editor(page, (e) => [e.titles(), e.unsaved()])).toEqual([["Second video"], false]);
		expect([openId(page), account.saves.map((save) => save.id)]).toEqual(["two", ["own-row-1"]]);
		expect(textsIn(account.rows.get("own-row-1")?.edit).sort()).toEqual(["Added", "{{ TITLE }}"]);
	});
}

test("what was saved as a table row's own template is not offered on the one it was made on", async ({ page }) => {
	const account = await changedForOneRow(page, { slow: 2_500 });
	await rowButton(page).click();
	await expect.poll(() => account.saves.length).toBe(1);
	await editor(page, (e) => e.openFromMenu("two"));
	await editor(page, (e) => e.openFromMenu("one"));
	await page.waitForTimeout(1_000);
	await expect(offer(page)).toHaveCount(0);
	expect(await editor(page, (e) => e.titles())).toEqual(["First video"]);
});

test("a Generate run that starts while a table row's own template is being saved is not cut off by it", async ({ page }) => {
	const account = await changedForOneRow(page, { slow: 2_500 });
	await rowButton(page).click();
	await expect.poll(() => account.saves.length).toBe(1);
	await editor(page, (e) => e.generate("two", () => new Promise((end) => setTimeout(end, 4_000))));
	expect(await editor(page, (e) => [e.titles(), e.rowShown(), e.unsaved()])).toEqual([["Added", "From the row"], true, false]);
	expect([openId(page), account.saves.map((save) => save.id)]).toEqual(["one", ["own-row-1"]]);
	expect(textsIn(account.rows.get("own-row-1")?.edit).sort()).toEqual(["Added", "{{ TITLE }}"]);
	// "Clone" copies the template that is open, and not the one the row was given.
	await editor(page, (e) => void e.clone());
	await page.waitForURL("**/app/media/editor/one-clone");
});

test("a table row's own template is asked for twice, and by both of its buttons: it is made and saved once", async ({ page }) => {
	const account = await changedForOneRow(page, { forking: 3_000 });
	await editor(page, (e) => e.showTab("one"));
	await rowButton(page).dblclick();
	await expect(rowButton(page)).toBeDisabled();
	await page.locator("[data-tour='merge-row-picker'] button").first().click();
	await page.locator("#merge-row-picker-menu").getByRole("button", { name: "Save as this row’s template" }).click();
	await expect.poll(() => openId(page), { timeout: 15_000 }).toBe("own-row-1");
	expect([account.forks, account.saves.map((save) => save.id)]).toEqual([1, ["own-row-1"]]);
});

test("what is changed for a table row while its own template is being saved is in that too, and the row as it is shown", async ({ page }) => {
	const account = await changedForOneRow(page, { slow: 2_500 });
	await rowButton(page).click();
	await expect.poll(() => account.saves.length).toBe(1);
	await editor(page, (e) => e.addText("Added later"));
	await expect.poll(() => openId(page), { timeout: 15_000 }).toBe("own-row-1");
	const own = account.rows.get("own-row-1")?.edit;
	expect([textsIn(own).sort(), fallbackIn(own)]).toEqual([["Added", "Added later", "{{ TITLE }}"], "From the row"]);
});

test("another table row is asked for its own template while the first is given one: it is told to wait, and is in neither", async ({ page }) => {
	const account = await changedForOneRow(page, { forking: 3_000, slow: 2_500 });
	await editor(page, (e) => e.showTab("one"));
	await rowButton(page).click();
	await expect(rowButton(page)).toBeDisabled();
	await editor(page, (e) => e.showRow({ TITLE: "From another row" }, "row-2"));
	await page.locator("[data-tour='merge-row-picker'] button").first().click();
	await page.locator("#merge-row-picker-menu").getByRole("button", { name: "Save as this row’s template" }).click();
	await expect(page.getByText("Another row is still being saved as its own template")).toBeVisible();
	await expect.poll(() => account.saves.length, { timeout: 10_000 }).toBe(1);
	await editor(page, (e) => e.addText("For the other row"));
	await expect.poll(() => openId(page), { timeout: 15_000 }).toBe("own-row-1");
	expect([account.forks, account.saves.map((save) => save.id)]).toEqual([1, ["own-row-1"]]);
	const own = account.rows.get("own-row-1")?.edit;
	expect([textsIn(own).sort(), fallbackIn(own)]).toEqual([["Added", "{{ TITLE }}"], "First video"]);
	await openPage(page, "one");
	await expect(offer(page)).toBeVisible();
});

test("a video an AI app has just started is saved when it is left with a table row shown on it, without the row", async ({ page }) => {
	const account = await startWithField(page);
	await editor(page, async (e) => {
		e.autoSave(false);
		await e.agent.begin("Made by my AI app");
		await e.agent.addText("Hello");
		e.bindTitle("TITLE");
		await e.showRow({ TITLE: "From the row" });
	});
	expect(await editor(page, (e) => [e.titles(), e.rowShown()])).toEqual([["From the row"], true]);
	await editor(page, (e) => e.openFromMenu("two"));
	const made = account.rows.get("made-1");
	expect([made?.name, textsIn(made?.edit), fallbackIn(made?.edit)]).toEqual(["Made by my AI app", ["{{ TITLE }}"], "Hello"]);
	expect(JSON.stringify(made?.edit)).not.toContain("From the row");
	expect(savedAs(account)).toEqual([["{{ TITLE }}"], "First video"]);
	expect(await title(page)).toBe("Second video");
});

test("a table row put on the canvas while an AI app's save waits for its turn is not written into the template", async ({ page }) => {
	const account = await startWithField(page);
	account.slow = 2_000;
	await editor(page, (e) => e.addText("Added"));
	await page.waitForRequest((request) => request.method() === "PATCH", { timeout: 15_000 });
	const save = (id: string) =>
		page.evaluate(
			(templateId) =>
				(window as unknown as EditorWindow).__unsaved.agent.save({ templateId }).then(
					() => "saved",
					(err: Error) => err.message,
				),
			id,
		);
	const saving = save("one");
	await editor(page, (e) => e.showRow({ TITLE: "From the row" }));
	expect(await saving).toContain("Nothing was saved: a Merge Data row is shown on this template");
	expect(savedAs(account)).toEqual([["Added", "{{ TITLE }}"], "First video"]);
	// Asked while the row is there already: the same words, which name what does work.
	expect(await save("one")).toMatch(/pipeline_fork_row gives the row its own template; open that one \(editor_open\).*editor_preview_merge_row \{ off: true \}/);
});

test("an AI app sees which table row is shown and takes it off, and says so when something was changed for it", async ({ page }) => {
	const account = await startWithField(page);
	await editor(page, (e) => e.autoSave(false));
	const row = { rowId: "row-1", index: 1, label: "From the row" };
	const shown = () => editor(page, async (e) => [e.titles(), await e.agent.shownRow()]);
	// The title is the table's: words that are typed there go with the row, and the app is told them.
	const typed = await editor(page, async (e) => {
		await e.showRow({ TITLE: "From the row" });
		e.retitle("Typed over it");
		return [await e.agent.row({ off: true }), await e.agent.row({ off: true, forEveryRow: true })];
	});
	expect(typed).toEqual([
		expect.stringContaining("Only words or a file put into a clip the row fills go with the row"),
		{ ok: true, shownRow: null, wentWithRow: [{ clipId: expect.any(String), text: "Typed over it" }] },
	]);
	expect(await shown()).toEqual([["First video"], null]);
	// A change from before the row is the template's, saved or not: nothing is asked.
	await editor(page, async (e) => {
		e.addText("Before");
		await e.showRow({ TITLE: "From the row" });
	});
	expect(await shown()).toEqual([["Before", "From the row"], row]);
	expect(await editor(page, (e) => e.agent.row({}))).toMatchObject({ shownRow: row, rows: [{ rowId: "row-1" }] });
	expect(await editor(page, (e) => e.agent.row({ off: true }))).toEqual({ ok: true, shownRow: null });
	expect(await shown()).toEqual([["Before", "First video"], null]);
	expect(await editor(page, (e) => e.rowPicked())).toBeNull();

	// Of what was changed under it nobody knows yet for whom it is, on the next row either.
	await editor(page, async (e) => {
		await e.showRow({ TITLE: "From the row" });
		e.addText("Added");
		await e.agent.row({ index: 1 });
	});
	expect(await editor(page, (e) => e.agent.row({ off: true }))).toMatch(/^The row is still shown: something was changed.*pipeline_fork_row.*\{ off: true, forEveryRow: true \}/);
	expect(await shown()).toEqual([["Added", "Before", "From the row"], row]);
	expect(await editor(page, (e) => e.agent.row({ off: true, forEveryRow: true }))).toEqual({ ok: true, shownRow: null });
	expect(await shown()).toEqual([["Added", "Before", "First video"], null]);
	expect(account.saves).toEqual([]);
	await editor(page, (e) => e.agent.save({ templateId: "one" }));
	expect(savedAs(account)).toEqual([["Added", "Before", "{{ TITLE }}"], "First video"]);
});

test("a copy of a title made while a table row fills it has the template's text once the row is gone", async ({ page }) => {
	const account = await startWithField(page);
	await editor(page, async (e) => {
		await e.showRow({ TITLE: "From the row" });
		e.addText("From the row");
		e.addText("The person's own");
		await e.showRow(null);
	});
	expect(await editor(page, (e) => e.titles())).toEqual(["First video", "First video", "The person's own"]);
	await allSaved(page);
	const saved = account.rows.get("one")?.edit;
	expect([textsIn(saved).sort(), fallbackIn(saved)]).toEqual([["First video", "The person's own", "{{ TITLE }}"], "First video"]);
});

test("on a table row's own template another row is only looked at, and so is every row on the next template", async ({ page }) => {
	const own = { edit: editWithField("Made for one row"), kind: "fork", merge_row_id: "row-1" };
	const account = await start(page, { one: "First video", own: "", shared: "" }, { own, shared: { edit: editWithField("For every row") } });
	await editor(page, async (e) => {
		await e.openFromMenu("own");
		await e.showRow({ TITLE: "From another row" }, "row-2");
		e.addText("Added");
	});
	// What Save would do here is said where it is pressed.
	await expect(rowButton(page)).toBeVisible();
	await page.waitForTimeout(5_500);
	expect(account.saves).toEqual([]);
	await editor(page, (e) => e.showRow({ TITLE: "From its own row" }));
	await expect(rowButton(page)).toHaveCount(0);
	await editor(page, (e) => e.showRow(null));
	await allSaved(page);
	const saved = account.rows.get("own")?.edit;
	expect([textsIn(saved).sort(), fallbackIn(saved)]).toEqual([["Added", "{{ TITLE }}"], "Made for one row"]);

	// Opened by its page, in an editor of its own.
	await editor(page, async (e) => {
		e.leave();
		window.history.replaceState(null, "", "/app/media/editor/shared");
		await e.openPage();
		await e.showRow({ TITLE: "From the row" });
	});
	await expect(rowButton(page)).toBeVisible();
	await page.waitForTimeout(5_500);
	expect(account.saves.filter((save) => save.id === "shared")).toEqual([]);
	expect(await editor(page, (e) => [e.rowShown(), e.unsaved()])).toEqual([true, false]);
});

for (const byItsPage of [false, true]) {
	test(`on a table row's own template, opened ${byItsPage ? "by its page" : "in place"}, the row is saved as it is shown, and so is taking it off`, async ({ page }) => {
		const own = { edit: editWithField("Without the row"), kind: "fork", merge_row_id: "row-1" };
		const account = await start(page, byItsPage ? { own: "" } : { one: "First video", own: "" }, { own });
		if (!byItsPage) await editor(page, (e) => e.openFromMenu("own"));
		const saved = () => JSON.stringify(account.rows.get("own")?.edit);
		await editor(page, (e) => e.showRow({ TITLE: "From the row" }));
		await allSaved(page);
		expect(saved()).toContain("From the row");
		await editor(page, (e) => e.showRow(null));
		expect(await editor(page, (e) => e.unsaved())).toBe(true);
		await allSaved(page);
		expect(saved()).not.toContain("From the row");
	});
}

test("a table row whose video is still on its way when the template is left puts nothing on the next one", async ({ page }) => {
	const own = `${HARNESS_ORIGIN}/media/own.webm`;
	const late = `${HARNESS_ORIGIN}/media/late.webm`;
	const made = edit("First video");
	const bound = {
		...made,
		timeline: { ...made.timeline, tracks: [...made.timeline.tracks, { clips: [{ asset: { type: "video", src: "{{ CLIP_SRC }}" }, start: 0, length: 6 }] }] },
		merge: [{ find: "CLIP_SRC", replace: own }],
	};
	const body = await readFile(path.join(import.meta.dirname, "fixtures", "vision-preview-60s.webm"));
	const account = new Account();
	account.add("one", "", { edit: bound });
	account.add("two", "Second video");
	await gotoHarness(page);
	await account.serve(page);
	await page.route(own, (route) => route.fulfill({ status: 200, contentType: "video/webm", body }));
	let send = () => {};
	const asked = new Promise<void>((resolve) => {
		void page.route(late, async (route) => {
			resolve();
			await new Promise<void>((go) => {
				send = go;
			});
			await route.fulfill({ status: 200, contentType: "video/webm", body });
		});
	});
	await openPage(page, "one");
	await editor(page, (e) => {
		(window as unknown as { row: Promise<void> }).row = e.showRow({ CLIP_SRC: "https://harness.test/media/late.webm" });
	});
	await asked;
	await editor(page, (e) => e.openFromMenu("two"));
	send();
	await page.evaluate(() => (window as unknown as { row: Promise<void> }).row);
	expect(await editor(page, (e) => [e.title(), e.files(), e.rowShown(), e.unsaved()])).toEqual(["Second video", 0, false, false]);
	expect(account.saves).toEqual([]);
});

/** A template with narration nobody has made yet: the editor makes it as the template opens. */
const narrated = (text: string) => {
	const made = edit(text);
	return {
		...made,
		timeline: {
			...made.timeline,
			tracks: [...made.timeline.tracks, { clips: [{ asset: { type: "text-to-speech", text: "Hello there", voice: "af_heart" }, start: 0, length: 4 }] }],
		},
	};
};

/** The voice, in the place of the model that the editor would download. */
const withVoice = (page: Page) =>
	page.addInitScript(() => {
		Object.assign(window, {
			__CFS_aiLoaded: () => ({ tts: true, stt: true }),
			__CFS_ttsGenerate: async () => ({ blob: new Blob([new Uint8Array(4_000)], { type: "audio/wav" }), duration: 2 }),
		});
	});

test("looking at a built-in whose narration was made as it opened makes no copy of it", async ({ page }) => {
	const account = new Account();
	account.add("theirs", "", { edit: narrated("As they made it"), is_builtin: true, mine: false });
	account.add("two", "Second video");
	await gotoHarness(page);
	await account.serve(page);
	await withVoice(page);
	await openPage(page, "theirs");
	// Its length is for a save to write, and there is none of somebody else's template.
	expect(await editor(page, (e) => e.unsaved())).not.toBe(false);
	await editor(page, (e) => e.openFromMenu("two"));
	expect([...account.rows.keys()]).toEqual(["theirs", "two"]);

	await editor(page, (e) => e.openFromMenu("theirs"));
	await editor(page, (e) => e.retitle("With my change"));
	await editor(page, (e) => e.openFromMenu("two"));
	expect([...account.rows.keys()]).toEqual(["theirs", "two", "theirs-clone"]);
});

test("a built-in that was just opened is saved to its copy, and the editor goes there, while a picture of it is still on its way", async ({ page }) => {
	const picture = `${HARNESS_ORIGIN}/media/picture.png`;
	const made = edit("As they made it");
	const tracks = [...made.timeline.tracks, { clips: [{ asset: { type: "image", src: picture }, start: 0, length: 6 }] }];
	const account = await start(page, { one: "First video" });
	account.add("theirs", "", { edit: { ...made, timeline: { ...made.timeline, tracks } }, is_builtin: true, mine: false });
	// It never arrives.
	const asked = new Promise<void>((resolve) => void page.route(picture, () => resolve()));
	await editor(page, (e) => void e.openFromMenu("theirs"));
	await asked;
	await expect.poll(() => title(page)).toBe("As they made it");
	await editor(page, (e) => e.retitle("With my change"));
	await page.getByRole("button", { name: "Save template", exact: true }).click();
	await page.waitForURL("**/app/media/editor/theirs-clone");
	expect(account.titles()).toEqual({ one: "First video", theirs: "As they made it", "theirs-clone": "With my change" });
});

test("what is changed while a built-in's first Save is on its way is in its copy too", async ({ page }) => {
	const account = await startOnBuiltin(page);
	await editor(page, (e) => e.retitle("With my change"));
	account.slow = 2_500;
	await page.getByRole("button", { name: "Save template", exact: true }).click();
	await expect.poll(() => account.saves.length).toBe(1);
	await editor(page, (e) => e.retitle("And another"));
	await page.waitForURL("**/app/media/editor/theirs-clone");
	expect(account.titles()).toEqual({ theirs: "As they made it", "theirs-clone": "And another" });
});

test("a built-in is cloned while its first Save is on its way: the clone has the change too", async ({ page }) => {
	const account = await startOnBuiltin(page);
	await editor(page, (e) => e.retitle("With my change"));
	account.slow = 2_500;
	await page.getByRole("button", { name: "Save template", exact: true }).click();
	await expect.poll(() => account.saves.length).toBe(1);
	await editor(page, (e) => void e.clone());
	await page.waitForURL("**/app/media/editor/theirs-clone-clone");
	expect(account.titles()).toEqual({ theirs: "As they made it", "theirs-clone": "With my change", "theirs-clone-clone": "With my change" });
});

/** A guest's project, as the guest page hands it to the editor. */
const guestRow = (id: string, text: string) => ({ id, name: text, edit: edit(text), updatedAt: null, guest: true });

async function startAsGuest(page: Page): Promise<void> {
	await gotoHarness(page);
	await page.goto(`${HARNESS_ORIGIN}/guest`, { waitUntil: "domcontentloaded" });
	await addSpecBundle(page, bundle);
}

test("a guest's video is kept when an AI app starts or opens another one at once", async ({ page }) => {
	await startAsGuest(page);
	await page.evaluate((row) => (window as unknown as EditorWindow).__unsaved.open(row), guestRow("local_one", "First video"));
	// Never saved, and a text is all there is in it.
	await editor(page, async (e) => {
		e.retitle("First video, changed");
		await e.guestAgent.begin("Second");
		await e.agent.addText("Second video");
	});
	const second = openId(page) ?? "";
	expect(second).not.toBe("local_one");
	// The second one, a moment after its first change, makes way for the first.
	await editor(page, (e) => e.guestAgent.open("local_one"));
	expect(await title(page)).toBe("First video, changed");
	expect(openId(page)).toBe("local_one");
	expect(await editor(page, (e) => e.onThisDevice())).toEqual({ local_one: ["First video, changed"], [second]: ["Second video"] });
	await page.waitForTimeout(1_000);
	await expect(offer(page)).toHaveCount(0);
});

test("a guest's change is saved before an AI app starts another video, though narration was made as theirs opened", async ({ page }) => {
	await withVoice(page);
	for (const changed of [false, true]) {
		await startAsGuest(page);
		await page.evaluate((row) => (window as unknown as EditorWindow).__unsaved.open(row), { ...guestRow("local_one", "First video"), edit: narrated("First video") });
		// What is saved of it cannot be told: the narration is for the first save to write.
		expect(await editor(page, (e) => e.unsaved())).toBe(null);
		if (changed) await editor(page, (e) => e.retitle("First video, changed"));
		await editor(page, (e) => e.guestAgent.begin("Second"));
		const { local_one: kept } = await editor(page, (e) => e.onThisDevice());
		if (changed) expect(kept).toContain("First video, changed");
		else expect(kept, "only looked at").toBe(undefined);
	}
});

test("a guest's change under a table row is kept when an AI app starts another video, and that app may not save the row's text", async ({ page }) => {
	await startAsGuest(page);
	const mine = { ...guestRow("local_one", ""), edit: editWithField("First video") };
	await page.evaluate((row) => (window as unknown as EditorWindow).__unsaved.open(row), mine);
	await editor(page, (e) => e.agent.addText("Mine"));
	await allSaved(page);
	await editor(page, async (e) => {
		await e.showRow({ TITLE: "From the row" });
		await e.agent.addText("Added");
	});
	const refused = await editor(page, (e) => e.agent.save({}).then(String, (err: Error) => err.message));
	expect(refused).toMatch(/a Merge Data row is shown on this template(?!.*pipeline_fork_row)/);
	await editor(page, (e) => e.guestAgent.begin("Second"));
	const second = openId(page) ?? "";
	expect(await editor(page, (e) => e.onThisDevice())).toEqual({ local_one: ["Mine", "{{ TITLE }}"], [second]: [] });

	await startAsGuest(page);
	await page.evaluate((row) => (window as unknown as EditorWindow).__unsaved.open(row), mine);
	await expect(offer(page)).toBeVisible();
	await page.getByRole("button", { name: "Bring them back" }).click();
	await expect(offer(page)).toHaveCount(0);
	expect(await editor(page, (e) => e.titles())).toEqual(["Added", "First video", "Mine"]);
});

test("an AI app that saves, or starts a video, while a guest's editor is still opening the last one does not empty that", async ({ page }) => {
	await startAsGuest(page);
	await page.evaluate((row) => (window as unknown as EditorWindow).__unsaved.open(row), guestRow("local_one", "First video"));
	await editor(page, (e) => e.retitle("First video, saved"));
	await allSaved(page);
	for (const call of ["save", "begin"] as const) {
		await startAsGuest(page);
		await page.evaluate(
			([row, what]) => {
				const { callWhileOpening, guestAgent, agent } = (window as unknown as EditorWindow).__unsaved;
				return callWhileOpening(row, async () => {
					if (what === "save") return agent.save({});
					await guestAgent.begin("Second");
					await agent.addText("Second video");
				});
			},
			[guestRow("local_one", "First video, saved"), call] as const,
		);
		await allSaved(page);
		const kept = await editor(page, (e) => e.onThisDevice());
		expect(kept.local_one, call).toEqual(["First video, saved"]);
		if (call === "begin") expect(Object.values(kept)).toContainEqual(["Second video"]);
	}
});

test("an AI app that saves while an account's editor is still opening a template does not empty it", async ({ page }) => {
	const account = new Account();
	const row = account.add("one", "First video");
	await gotoHarness(page);
	await account.serve(page);
	await page.goto(`${HARNESS_ORIGIN}/app/media/editor/one`, { waitUntil: "domcontentloaded" });
	await addSpecBundle(page, bundle);
	// No editor is there yet: there is nothing it could save.
	await expect(editor(page, (e) => e.agent.save({ templateId: "one" }))).rejects.toThrow("Nothing was saved");
	expect(account.titles()).toEqual({ one: "First video" });
	await page.evaluate(
		(opened) => {
			const { callWhileOpening, agent } = (window as unknown as EditorWindow).__unsaved;
			return callWhileOpening(opened, () => agent.save({ templateId: "one" }));
		},
		{ id: "one", name: row.name, edit: row.edit, updatedAt: row.updated_at },
	);
	expect(account.titles()).toEqual({ one: "First video" });
});
