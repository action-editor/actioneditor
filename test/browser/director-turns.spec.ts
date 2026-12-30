import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, servePublicAssets, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";
import type { Stage } from "./director-turns-entry";

/**
 * Whole turns of the Director that runs in the page, on the real editor, with
 * the models played. The faults these hold were found by asking eight models
 * the same requests (2026-12-30): a translated title stayed in the chat, a
 * question about the picture was answered without looking, two clips took two
 * steps, and a model that wrote "None" under what is left was given another.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "director-turns-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		define: { "process.env.NODE_ENV": '"production"', "process.env": "{}", "import.meta.env": "{}" },
		...specResolve(),
		...specBundleOutput("director-turns"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
});

test.beforeEach(async ({ page }) => {
	await gotoHarness(page);
	// The tools a guest's page may run (scripts/build-director-browser-tools.ts, part of `pnpm assets`).
	await servePublicAssets(page, "/generated");
	await addSpecBundle(page, bundle);
	await expect.poll(() => page.evaluate(() => typeof window.__directorTurns?.say)).toBe("function");
});

const say = (page: Page, message: string, stage: Stage = {}) => page.evaluate(([m, s]) => window.__directorTurns.say(m, s), [message, stage] as const);

test.describe("translating what is on the timeline", () => {
	test("the title changes where it is, keeps its look, and one undo takes it back", async ({ page }) => {
		const run = await say(page, "Translate the title into Spanish", { captions: true });
		expect(run.questions, "the translator alone is asked").toEqual(["translator"]);
		expect(run.after.texts[0]).toBe(run.before.texts[0].replace("Summer sale ends Friday", "La oferta de verano termina el viernes"));
		expect({ ...run.after, texts: run.after.texts.slice(1) }).toEqual({ ...run.before, texts: run.before.texts.slice(1) });
		expect(run.reply).toBe("Now in Spanish: “La oferta de verano termina el viernes”.");
		expect(run.undone).toEqual(run.before);
		expect(run.redone).toEqual(run.after);
	});

	test("captions keep their times, and their words stay inside them", async ({ page }) => {
		const run = await say(page, "Can you translate the captions into Spanish?", { captions: true });
		expect(run.questions.every((who) => who === "translator")).toBe(true);
		expect(run.after.texts).toEqual(run.before.texts);
		expect(run.after.captions.join(" ")).toContain("Horneamos");
		expect(run.after.captions.join(" ")).not.toContain("bake");
		expect(run.after.captions.map((c) => c.split("@").at(-1))).toEqual(run.before.captions.map((c) => c.split("@").at(-1)));
		expect(run.after.words).toEqual([true, true, true]);
		expect(run.reply).toBe("3 captions are now in Spanish.");
		expect(run.undone).toEqual(run.before);
		expect(run.redone).toEqual(run.after);
	});

	test("everything is one undo step too", async ({ page }) => {
		const run = await say(page, "Translate everything into Spanish", { captions: true });
		expect(run.after.texts.map((t) => t.split(" @")[0])).toEqual(["La oferta de verano termina el viernes", "Haz tu pedido en el enlace de abajo"]);
		expect(run.reply).toBe("2 texts are now in Spanish. 3 captions are now in Spanish.");
		expect(run.undone).toEqual(run.before);
	});

	test("a translator that fails leaves the timeline as it was, and the reply says why", async ({ page }) => {
		const run = await say(page, "Translate the title into Spanish", { translatorFails: "The model did not load." });
		expect(run.after).toEqual(run.before);
		expect(run.reply).toContain("I could not translate it");
		expect(run.reply).toContain("The model did not load.");
	});

	test("no captions, or a post's title in the chat: the message goes to the model", async ({ page }) => {
		const none = await say(page, "Translate the captions into Spanish", { asksBack: "There are no captions yet. Shall I make them?" });
		expect(none.questions).not.toContain("translator");
		expect(none.reply).toBe("There are no captions yet. Shall I make them?");
		expect(none.after).toEqual(none.before);
		const post = await say(page, "Translate the title into Spanish", { history: [{ role: "user", text: "Write a post" }, { role: "assistant", text: "Title: Two hundred loaves\n#bakery" }], asksBack: "Which title do you mean?" });
		expect(post.questions).not.toContain("translator");
		expect(post.after).toEqual(post.before);
	});

	test("a model that hands over the words has the clip changed, and one that writes None is done", async ({ page }) => {
		const run = await say(page, "Translate the title into Spanish and make it red", {
			steps: [
				{ tool: "translate", args: { text: "Summer sale ends Friday", target: "es" } },
				{ tool: "editor_set_text", args: { clipId: "$title", color: "#ff0000" } },
			],
		});
		expect(run.after.texts).toEqual(["La oferta de verano termina el viernes @0 #ff0000", run.before.texts[1]]);
		expect(run.questions.filter((who) => who === "translator")).toHaveLength(1);
		// Picked and written, asked what is left and written, asked again, and the reply: no step after "None".
		expect(run.questions.filter((who) => who === "director")).toHaveLength(6);
	});

	test("the tool says what it cannot do, and changes nothing", async ({ page }) => {
		const call = (args: Record<string, unknown>) => page.evaluate((a) => window.__directorTurns.tool("translate", a, { captions: true }), args);
		const unknown = await call({ clipIds: ["clip-none"], target: "es" });
		expect(unknown.out.error).toMatch(/"clip-none" is no text or caption on the timeline\. There are: .*Summer sale ends Friday.*captions \(3\)/);
		expect((await call({ clipIds: ["title"] })).out.error).toMatch(/target is required/);
		expect((await call({ target: "es" })).out.error).toMatch(/Pass clipIds/);
		const same = await call({ clipIds: ["title"], source: "en", target: "en" });
		expect(same.out.result).toMatchObject({ ok: true, changed: 0 });
		for (const run of [unknown, same]) expect(run.after).toEqual(run.before);
		const words = await call({ text: "Come and see us", target: "Spanish" });
		expect(words.out.result).toMatchObject({ text: "Ven a vernos", target: "es" });
		expect(words.after).toEqual(words.before);
		// The browser's own models know eight languages.
		await page.evaluate(() => window.__directorTurns.withoutPlan());
		const german = await say(page, "Translate the title into German");
		expect(german.reply).toMatch(/This browser cannot translate to or from German\. It knows: .*Spanish/);
		expect(german.after).toEqual(german.before);
	});
});

test.describe("a question about how the video looks", () => {
	test("goes to the picture model with a still of the title's own time", async ({ page }) => {
		const run = await say(page, "Does the title cover her face?");
		expect(run.questions).toEqual(["pictures:1"]);
		expect(run.texts[0]).toContain("Does the title cover her face?");
		expect(run.reply).toBe("Yes, the title sits over her mouth. White letters cross her chin. I looked at 0:02.");
		expect(run.after).toEqual(run.before);
	});

	test("looks at the time that is named, or at what is on screen", async ({ page }) => {
		expect((await say(page, "Look at 9 seconds and tell me if the text is readable")).reply).toContain("I looked at 0:09.");
		expect((await say(page, "Is the text cut off?", { playhead: 10.5 })).reply).toContain("I looked at 0:10.5.");
		const whole = await say(page, "Describe my video");
		expect(whole.questions).toEqual(["pictures:3"]);
		expect(whole.reply).toContain("I looked at 0:02, 0:06, 0:10.");
	});

	test("an empty project has nothing to look at: the model answers", async ({ page }) => {
		const run = await say(page, "Does it look good?", { texts: false });
		expect(run.questions).not.toContain("pictures:1");
	});
});

test("somebody signed in, with a Director in the browser, gets both as well", async ({ page }) => {
	const sent: Array<{ tool: string; args: Record<string, unknown> }> = [];
	await page.route("**/api/**", async (route) => {
		if (!route.request().url().endsWith("/api/mcp/invoke")) return route.fulfill({ status: 404, json: { error: "not here" } });
		const call = route.request().postDataJSON() as { tool: string; args: Record<string, unknown> };
		sent.push(call);
		if (call.tool !== "media_understand") return route.fulfill({ status: 500, json: { error: `${call.tool} is not played` } });
		return route.fulfill({ json: { result: { ok: true, mode: "ask", structured: { answer: "Yes, over her mouth", evidence: "White letters cross her chin" } } } });
	});
	await page.evaluate(() => window.__directorTurns.signIn());
	// The server's translator knows no timeline: this happens in the tab.
	const title = await say(page, "Translate the title into Spanish");
	expect(title.after.texts[0]).toContain("La oferta de verano termina el viernes");
	expect(title.undone).toEqual(title.before);
	expect(title.reply).toBe("Now in Spanish: “La oferta de verano termina el viernes”.");
	expect(sent.map((call) => call.tool)).not.toContain("translate");
	// Its picture tool is the server's: it gets the still by address.
	const look = await say(page, "Does the title cover her face?");
	expect(look.questions).toEqual([]);
	expect(sent.filter((call) => call.tool === "media_understand")).toEqual([
		{ tool: "media_understand", args: { mode: "ask", question: "Does the title cover her face?", images: ["https://files.example.test/still-2.jpg?w=768"] } },
	]);
	expect(look.reply).toContain("Yes, over her mouth");
});

test("two clips are one step, one undo, and a model that writes None after it stops", async ({ page }) => {
	const run = await say(page, "Delete the first and the third video clip", {
		clips: true,
		steps: [{ tool: "editor_edit_clip", args: { op: "delete", clipIds: ["one", "three"] } }],
	});
	expect(run.questions).toEqual(["director", "director", "director", "director"]);
	expect(run.after.clips).toEqual(["two@4"]);
	expect(run.undone.clips).toEqual(["one@0", "two@4", "three@8"]);
	expect(run.redone).toEqual(run.after);
});

test("a clip named by its place is counted for the model, on the timeline the message was written for", async ({ page }) => {
	// A track each with the last on top, as the library adds them: the list begins with the third.
	const run = await say(page, "Delete the first and the third clip", {
		clips: "apart",
		steps: [{ tool: "editor_edit_clip", args: { op: "delete", clipIds: ["one", "three"] } }],
	});
	expect(run.texts).toHaveLength(4);
	// Both questions of the step, and the one after it, when the third clip is gone.
	for (const question of run.texts.slice(0, 3)) expect(question).toContain("\nCounted in the order they play: the first clip is one, the third clip is three.\n\n");
	expect(run.after.clips).toEqual(["two@4"]);
	expect(run.undone.clips).toEqual(["one@0", "two@4", "three@8"]);
	expect((await say(page, "Make the title red", { clips: "apart", texts: true })).texts[0]).not.toContain("Counted in");
});

test("of the clips a message sets against the one it names, all are meant", async ({ page }) => {
	// The model names one of the two, as the default one did with one of three.
	const run = await say(page, "Keep the first clip and delete the others", { clips: "apart", steps: [{ tool: "editor_edit_clip", args: { op: "delete", clipId: "three" } }] });
	expect(run.texts[1]).toContain("the first clip is one, the other clips are two and three.");
	expect(run.after.clips).toEqual(["one@0"]);
	// Told in words what is left: live it said that the first was gone.
	expect(run.texts.at(-1)).toContain("}\nSo the first clip is still there, and the 2 other clips are deleted.\n\nTell the user");
	expect(run.undone.clips).toEqual(["one@0", "two@4", "three@8"]);
});

test("a clip that is not there is asked about, and no other is changed", async ({ page }) => {
	const cut = (args: Record<string, unknown>) => ({ tool: "editor_edit_clip", args });
	const asks = (count: number) => `I count only ${count} clips on the timeline. Tell me again, with the right number.`;
	const fifth = await say(page, "Delete the fifth clip", { clips: true, steps: [cut({ op: "delete", clipId: "one" })] });
	expect(fifth.reply).toBe(asks(3));
	expect(fifth.after).toEqual(fifth.before);
	// An earlier part of the message may make it: the first clip in two makes the third the fourth.
	const split = cut({ op: "split", clipId: "one", time: 2 });
	const fourth = await say(page, "Split the first clip at 2 seconds and delete the fourth clip", { clips: true, steps: [split, cut({ op: "delete", clipId: "three" })] });
	expect(fourth.texts[2]).toContain("the first clip is one, the fourth clip is three.");
	expect(fourth.after.clips).toEqual(["one@0", expect.stringMatching(/@2$/), "two@4"]);
	// Not there either way: the split is done, and the rest is asked about.
	const sixth = await say(page, "Split the first clip at 2 seconds and delete the sixth clip", { clips: true, steps: [split, cut({ op: "delete", clipId: "two" })] });
	expect(sixth.reply.endsWith(`\n\n${asks(4)}`), sixth.reply).toBe(true);
	expect(sixth.after.clips).toEqual(["one@0", expect.stringMatching(/@2$/), "two@4", "three@8"]);
});

test("how a thing is done is explained, not done", async ({ page }) => {
	const run = await say(page, "How do I delete a clip?", { clips: true });
	expect(run.questions).toEqual(["director"]);
	expect(run.after).toEqual(run.before);
});
