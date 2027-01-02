import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, servePublicAssets, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * An AI that works in the same browser, such as Claude in Chrome, edits with the editor's own tools: it runs a line of
 * script in the page (`window.actionEditorTools`), and the person is asked first. Here on the real editor; what each
 * function answers in which case is in test/page-tools.test.ts.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "page-tools-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		define: { "process.env.NODE_ENV": '"production"', "process.env": "{}", "import.meta.env": "{}" },
		...specResolve(),
		...specBundleOutput("page-tools"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
});

async function load(page: Page, mode: "guest" | "account" = "guest") {
	await gotoHarness(page);
	// The tools a guest's page may run (scripts/build-director-browser-tools.ts, part of `pnpm assets`).
	await servePublicAssets(page, "/generated");
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__pageTools?.open)).toBe("function");
	const ids = await page.evaluate((m) => window.__pageTools.open(m), mode);
	await page.evaluate(() => window.__pageTools.mount());
	return ids;
}

const shown = (page: Page) => page.evaluate(() => window.__pageTools.shown());

test("the person allows it once, and several changes are made in one script", async ({ page }) => {
	const { title, closing } = await load(page);
	const first = page.evaluate((id) => window.actionEditorTools.run("editor_set_text", { clipId: id, color: "#ff0000" }), title);
	const ask = page.getByRole("dialog", { name: "Let an AI in this browser edit here?" });
	await expect(ask).toBeVisible();
	await expect(ask).toContainText("What it reads goes to the AI's own service, not through Action Editor's servers.");
	expect((await shown(page)).texts[0]).not.toContain("#ff0000");
	// The script cannot answer for the person.
	await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("dialog button")].at(-1)?.click());
	await expect(ask).toBeVisible();

	await ask.getByRole("button", { name: "Allow" }).click();
	const answer = await first;
	expect(answer.ok, JSON.stringify(answer)).toBe(true);
	await expect(ask).toHaveCount(0);
	expect((await shown(page)).texts[0]).toBe("Summer sale ends Friday #ff0000");

	const more = await page.evaluate(
		([a, b]) =>
			window.actionEditorTools.run([
				["editor_set_text", { clipId: a, text: "Ends Sunday" }],
				["editor_edit_clip", { op: "delete", clipId: b }],
			]),
		[title, closing],
	);
	expect(more, JSON.stringify(more)).toMatchObject({ ok: true, done: 2, of: 2, now: [expect.stringMatching(new RegExp(`^${title}: text "Ends Sunday", 0 to 4 s, fontSize \\d+, color #ff0000, .*track 1 \\(text\\) titles$`))], gone: [closing] });
	expect((await shown(page)).texts).toEqual(["Ends Sunday #ff0000"]);
	await expect(page.getByRole("button", { name: "An AI may edit here" })).toBeVisible();

	// The person can take it back, as any change of their own.
	await page.evaluate(() => window.__pageTools.undo());
	expect((await shown(page)).texts).toHaveLength(2);
});

test("Chrome's own list of a page's tools has the editor's: the person is asked there too, and an AI hears why a step did not work", async ({ playwright }) => {
	// Chrome is trying this out: a flag switches it on here, and on a site the token its owner registered for.
	const browser = await playwright.chromium.launch({ args: ["--enable-features=WebMCP"] });
	try {
		const page = await browser.newPage();
		const { title } = await load(page, "account");
		const names = () => page.evaluate(async () => (await webMcp().getTools()).map(({ name }) => name));
		const run = (name: string, args: Record<string, unknown>) =>
			page.evaluate(
				async ([tool, fields]) => {
					const one = (await webMcp().getTools()).find((t) => t.name === tool);
					// Both were written as text before Chrome 159.
					return JSON.parse(await webMcp().executeTool(one, typeof one?.inputSchema === "string" ? JSON.stringify(fields) : fields));
				},
				[name, args] as const,
			);
		await expect.poll(names).toEqual(expect.arrayContaining(["editor_state", "editor_add_text", "editor_set_text"]));
		const all = await names();

		const first = run("editor_set_text", { clipId: title, color: "#ff0000" });
		const ask = page.getByRole("dialog", { name: "Let an AI in this browser edit here?" });
		await expect(ask).toBeVisible();
		expect((await shown(page)).texts[0]).not.toContain("#ff0000");
		await ask.getByRole("button", { name: "Allow" }).click();
		await first;
		expect((await shown(page)).texts[0]).toBe("Summer sale ends Friday #ff0000");
		expect(await run("editor_set_text", { clipId: "no-such-clip", text: "Hi" })).toEqual({ ok: false, error: expect.stringContaining("no-such-clip") });

		// They go with the editor, and are all there when it is opened again.
		await page.evaluate(() => window.__pageTools.unmount());
		await expect.poll(names).toEqual([]);
		await page.evaluate(() => window.__pageTools.mount());
		await expect.poll(names).toEqual(all);
	} finally {
		await browser.close();
	}
});

test("every step of a script is one to take back, however fast they follow each other", async ({ page }) => {
	const { title } = await load(page);
	const clips = async () => (await page.evaluate(() => window.actionEditorTools.video())).clips;
	const seen = [await clips()];
	const script = page.evaluate(
		async (id) => {
			const after = [];
			for (const [tool, fields] of [
				["editor_add_text", { text: "Big sale", start: 1, duration: 3, color: "#ffcc00", y: 0.3, animation: "fade" }],
				["editor_add_shape", { shape: "star", start: 1, duration: 3, x: 0.3 }],
				["editor_set_text", { clipId: id, text: "Ends Sunday", fontSize: 90 }],
				["editor_set_props", { clipId: id, y: 0.2 }],
			] as Array<[string, Record<string, unknown>]>) {
				const answer = await window.actionEditorTools.run(tool, fields);
				if (!answer.ok) throw new Error(JSON.stringify(answer));
				after.push((await window.actionEditorTools.video()).clips);
			}
			return after;
		},
		title,
	);
	await page.getByRole("button", { name: "Allow" }).click();
	seen.push(...(await script));
	for (const was of seen.slice(0, -1).reverse()) {
		await page.evaluate(() => window.__pageTools.undo());
		expect(await clips()).toEqual(was);
	}
	for (const was of seen.slice(1)) {
		await page.evaluate(() => window.__pageTools.redo());
		expect(await clips()).toEqual(was);
	}
});

test("Not now, by the button or Escape, changes nothing", async ({ page }) => {
	const { title } = await load(page);
	const before = await shown(page);
	const first = page.evaluate((id) => window.actionEditorTools.run("editor_set_text", { clipId: id, text: "No" }), title);
	await expect(page.getByRole("dialog")).toBeFocused();
	await page.keyboard.press("Escape");
	expect(await first).toMatchObject({ ok: false, error: expect.stringContaining("Not now") });
	expect(await page.evaluate((id) => window.actionEditorTools.run("editor_set_text", { clipId: id, text: "No" }), title)).toMatchObject({ ok: false });
	await expect(page.getByRole("dialog")).toHaveCount(0);
	expect(await shown(page)).toEqual(before);
});

test("the question stands over an open window of the editor, and what is being typed there does not answer it", async ({ page }) => {
	const { title } = await load(page);
	await page.evaluate(() => window.__pageTools.settings());
	const settings = page.getByRole("dialog", { name: "Settings" });
	const field = settings.getByRole("textbox", { name: "Your name" });
	await field.pressSequentially("Ann");
	const ask = page.getByRole("dialog", { name: "Let an AI in this browser edit here?" });
	const run = (text: string) => page.evaluate(([id, t]) => window.actionEditorTools.run("editor_set_text", { clipId: id, text: t }), [title, text]);

	const first = run("No");
	await expect(ask).toBeFocused();
	// The rest of a name and its correction: none of it is a shortcut of the editor, a yes or a no.
	for (const key of ["a", " ", "s", "Backspace", "Delete", "Enter"]) await page.keyboard.press(key);
	await expect(ask).toBeVisible();
	expect(await page.evaluate(() => window.__pageTools.shortcutsRun)).toEqual([]);
	// Escape answers the question, and leaves the window under it open, with the focus where it was.
	await page.keyboard.press("Escape");
	expect(await first).toMatchObject({ ok: false, error: expect.stringContaining("chose Not now") });
	await expect(ask).toHaveCount(0);
	await expect(field).toBeFocused();
	await expect(field).toHaveValue("Ann");
	await page.evaluate(() => (document.activeElement as HTMLElement).blur());
	await page.keyboard.press("s");
	expect((await page.evaluate(() => window.__pageTools.shortcutsRun)).length, "the shortcuts do listen").toBe(1);

	// The person can press the buttons there, and the window stays.
	await page.evaluate(() => sessionStorage.clear());
	const again = await load(page);
	await page.evaluate(() => window.__pageTools.settings());
	await settings.getByRole("textbox").focus();
	const second = page.evaluate((id) => window.actionEditorTools.run("editor_set_text", { clipId: id, text: "Yes" }), again.title);
	await ask.getByRole("button", { name: "Allow" }).click();
	expect(await second).toMatchObject({ ok: true });
	await expect(settings).toBeVisible();
	expect((await shown(page)).texts[0]).toContain("Yes");
});

test("the page tells what is open and how its tools are used", async ({ page }) => {
	const { title, closing } = await load(page);
	const help = await page.evaluate(() => window.actionEditorTools.help());
	expect(help.video).toMatchObject({
		about: "Summer sale, 1080 x 1920, 12 s long. Track 1 is in front.",
		clips: [expect.stringContaining(`${title}: text "Summer sale ends Friday", 0 to 4 s, fontSize `), expect.stringContaining(`${closing}: text "Order at the link below", 8 to 12 s, fontSize `), "nothing on track 2 (video) main"],
	});
	// Every tool a guest's page has, by area: the editor's and those of their own files and lists.
	const areas = help.tools as Record<string, string[]>;
	expect(Object.values(areas).flat().length).toBeGreaterThan(110);
	expect(areas.editor.join("\n")).toMatch(/^editor_set_text: /m);
	expect(areas.source.length).toBeGreaterThan(5);
	// None of it needs the person's yes, and a wrong name does nothing.
	expect(await page.evaluate((id) => window.actionEditorTools.run("editor_set_text", { clipId: id, colour: "red" }), title)).toMatchObject({ ok: false, error: "editor_set_text has no colour." });
	await expect(page.getByRole("dialog")).toHaveCount(0);
	const look = page.evaluate(() => window.actionEditorTools.look(9));
	await page.getByRole("button", { name: "Allow" }).click();
	expect(await look).toEqual({ ok: true, showing: "9 s" });
	expect((await shown(page)).playhead).toBe(9);
});

test("a clip's size, colour, place, volume and speed are told as the tools take them, and a change shows them", async ({ page }) => {
	const { title } = await load(page);
	await page.evaluate(() => window.__pageTools.footage());
	const clipsOf = (answer: { clips?: unknown }) => answer.clips as string[];
	const before = clipsOf(await page.evaluate(() => window.actionEditorTools.video()));
	expect(before[0]).toMatch(/, fontSize \d+, color #[0-9a-f]{6}, x 0\.5, y 0\.\d+, /);
	expect(before.at(-1), "as on every new clip").toBe("beach: media beach.mp4, 0 to 6 s, track 2 (video) main");

	const change = page.evaluate(
		(id) =>
			window.actionEditorTools.run([
				["editor_set_text", { clipId: id, fontSize: 130, color: "#112233", backgroundColor: "#ffee00" }],
				["editor_set_props", { clipId: id, x: 0.25, y: 0.1, rotation: 5 }],
				["editor_set_props", { clipId: "beach", x: 0.2, y: 0.8, scale: 0.4, opacity: 0.5 }],
				["editor_set_audio", { clipId: "beach", volume: 0.3 }],
				["editor_add_shape", { shape: "star", start: 0, duration: 6, fill: "#ffcc00", y: 0.7 }],
			]),
		title,
	);
	await page.getByRole("button", { name: "Allow" }).click();
	const answer = await change;
	expect(answer.ok, JSON.stringify(answer)).toBe(true);
	const now = answer.now as string[];
	expect(now).toHaveLength(3);
	expect(now.find((line) => line.startsWith(title))).toMatch(/, fontSize 130, color #112233, backgroundColor #ffee00, x 0\.25, y 0\.1, .*rotation 5, /);
	expect(now.find((line) => line.startsWith("beach"))).toContain(", x 0.2, y 0.8, scale 0.4, opacity 0.5, volume 0.3, ");
	expect(now.find((line) => line.includes(": shape,"))).toContain(", shape star, fill #ffcc00, y 0.7, ");

	// What is told is what the tools take: written back as it stands, nothing changes.
	const values = Object.fromEntries([.../ (x|y|scale|opacity) ([\d.]+)/g[Symbol.matchAll](now.find((line) => line.startsWith("beach")) ?? "")].map(([, name, value]) => [name, Number(value)]));
	const same = await page.evaluate((args) => window.actionEditorTools.run("editor_set_props", { clipId: "beach", ...args }), values);
	expect(same).toMatchObject({ ok: true });
	expect(same.now, JSON.stringify(same)).toBeUndefined();
});

test("a side that is not named is left alone, and the lines tell how a clip comes, goes and moves", async ({ page }) => {
	const { title, closing } = await load(page);
	await page.evaluate(() => window.__pageTools.footage());
	await page.evaluate(() => sessionStorage.setItem("ae-page-agent", JSON.stringify({ by: "guest", allowed: true })));
	const run = async (...steps: Array<[string, Record<string, unknown>]>) => {
		const answer = await page.evaluate((s) => window.actionEditorTools.run(s), steps);
		expect(answer.ok, JSON.stringify(answer)).toBe(true);
		return { now: (answer.now ?? []) as string[], results: (answer.steps as Array<{ result: Record<string, unknown> }>).map((s) => s.result) };
	};
	const comes = await run(
		["editor_set_transition", { clipId: title, entry: "fade", duration: 1 }],
		["editor_add_text", { text: "Only until Sunday", start: 0, duration: 4, animation: "fade" }],
		["editor_set_transition", { clipId: closing, exit: "fade" }],
		["editor_set_keyframes", { clipId: "beach", keyframes: [{ property: "rotation", time: 0, value: 0 }, { property: "rotation", time: 6, value: 360 }] }],
		["editor_set_audio", { clipId: "beach", fadeIn: 1, fadeOut: 2 }],
	);
	const of = (id: string, lines = comes.now) => lines.find((line) => line.startsWith(id) || line.includes(`"${id}"`)) ?? "";
	expect(of(title)).toMatch(/, entry fade 1 s, track/);
	expect(of("Only until Sunday")).toMatch(/, entry fade 0\.6 s, track/);
	expect(of(closing)).toMatch(/, exit fade 0\.6 s, track/);
	expect(of("beach")).toContain(", fadeIn 1, fadeOut 2, keyframes rotation, ");
	expect(comes.now.filter((line) => line.includes("entry") && line.includes("exit"))).toEqual([]);
	expect(comes.results[0]).toMatchObject({ entry: "fade", exit: null });
	expect(comes.results[2]).toMatchObject({ entry: null, exit: "fade" });

	// The other side, added later, leaves the first; asked for with the text, both are there.
	const both = await run(
		["editor_set_transition", { clipId: title, exit: "fade", duration: 2 }],
		["editor_add_text", { text: "Both", start: 0, duration: 4, animation: "fade", animationOut: true }],
		["editor_get_clip", { clipId: "beach" }],
	);
	expect(of(title, both.now)).toContain(", entry fade 1 s, exit fade 2 s, ");
	expect(of("Both", both.now)).toContain(", entry fade 0.6 s, exit fade 0.6 s, ");
	expect(both.results[2]).toMatchObject({ fadeIn: 1, fadeOut: 2 });
});

test("the panel: a switch, the words for one's AI, and a box for an AI that can only type", async ({ page }) => {
	const { title } = await load(page, "account");
	// On the page for the keyboard and for who reads it by its controls; it comes into view with the focus.
	const chip = page.getByRole("button", { name: "Let an AI in this browser edit (Claude in Chrome)" });
	await chip.focus();
	await chip.press("Enter");
	const panel = page.locator("[data-page-agent]");
	await expect(panel).toContainText("await actionEditorTools.help() in the page shows them.");
	await panel.getByRole("textbox").fill(`editor_set_text {"clipId": "${title}", "text": "Typed"}`);
	await panel.getByRole("checkbox", { name: "Let it edit in this tab" }).check();
	await panel.getByRole("button", { name: "Run" }).click();
	await expect(panel.getByRole("status", { name: "Answer" })).toContainText('"ok": true');
	expect((await shown(page)).texts[0]).toContain("Typed");
	await expect(panel).toContainText("1 step");

	// Switched off, the next step asks again.
	await panel.getByRole("checkbox", { name: "Let it edit in this tab" }).uncheck();
	void page.evaluate((id) => window.actionEditorTools.run("editor_set_text", { clipId: id, text: "No" }), title).catch(() => undefined);
	await expect(page.getByRole("dialog", { name: "Let an AI in this browser edit here?" })).toContainText("It will work in this tab as you");
});

test("another editor in the same tab asks again only for another person, and a page without an editor has no tools", async ({ page }) => {
	const { title } = await load(page);
	const first = page.evaluate((id) => window.actionEditorTools.run("editor_set_text", { clipId: id, color: "#00ff00" }), title);
	await page.getByRole("button", { name: "Allow" }).click();
	await first;
	await page.evaluate(() => window.__pageTools.unmount());
	await expect.poll(() => page.evaluate(() => "actionEditorTools" in window), { timeout: 15_000 }).toBe(false);

	const again = await load(page);
	expect(await page.evaluate((id) => window.actionEditorTools.run("editor_set_text", { clipId: id, color: "#0000ff" }), again.title)).toMatchObject({ ok: true });
	await expect(page.getByRole("dialog")).toHaveCount(0);

	// They sign in: an AI would work with the account from then on, so they are asked for that.
	const signedIn = await load(page, "account");
	const third = page.evaluate((id) => window.actionEditorTools.run("editor_set_text", { clipId: id, color: "#ffffff" }), signedIn.title);
	await expect(page.getByRole("dialog", { name: "Let an AI in this browser edit here?" })).toContainText("it can export and post");
	await page.getByRole("button", { name: "Not now" }).click();
	expect(await third).toMatchObject({ ok: false });
});
