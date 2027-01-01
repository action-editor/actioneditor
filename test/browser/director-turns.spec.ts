import { readFileSync } from "node:fs";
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

test.describe("somebody signed in, with a video open in the editor and a model in the browser", () => {
	const NOTES = "FILES: none.\n\nBRAND on this pipeline. Use it on the slides.\nColors: primary #16a34a\n\nWORKING IN pipelineId=p1 name=Showcase groupId=grp_41";
	let sent: Array<{ tool: string; args: Record<string, unknown> }>;
	let asksOfTheCloud: string[];

	test.beforeEach(async ({ page }) => {
		sent = [];
		asksOfTheCloud = [];
		const tools = (JSON.parse(readFileSync(path.join(import.meta.dirname, "../../public/generated/director-browser-tools.json"), "utf8")) as { tools: Array<{ name: string; inputSchema: unknown }> }).tools;
		await page.route("**/api/**", async (route) => {
			const url = new URL(route.request().url());
			if (url.pathname === "/api/ai-director/tools") {
				const tool = tools.find(({ name }) => name === url.searchParams.get("name"));
				return tool ? route.fulfill({ json: { schema: tool.name, inputSchema: tool.inputSchema } }) : route.fulfill({ json: { catalog: "editor_set_text" } });
			}
			// Built In AI for an account without credits: this browser is to answer.
			if (url.pathname === "/api/ai-director/ask") {
				asksOfTheCloud.push(route.request().method());
				return route.fulfill({ json: route.request().method() === "GET" ? { engine: "qwen9b" } : { fallback: "qwen9b" } });
			}
			if (url.pathname === "/api/mcp/invoke") {
				sent.push(route.request().postDataJSON() as (typeof sent)[number]);
				return route.fulfill({ json: { result: { ok: true, items: [{ status: "reviewing", clip_title: "Opening day" }] } } });
			}
			// Where a sound of the library is kept once it is made.
			if (url.pathname === "/api/editor/shotstack-templates/upload-image") return route.fulfill({ json: { url: "https://files.test/sound.wav", mediaId: null } });
			return route.fulfill({ status: 404, json: { error: "not here" } });
		});
		await page.evaluate(() => window.__directorTurns.signIn({ editor: true }));
	});

	const set = (args: Record<string, unknown>) => ({ tool: "editor_set_text", args: { clipId: "$title", ...args } });

	test("the model reads the timeline and the person's words, not the notes for a slideshow", async ({ page }) => {
		const run = await say(page, "Make the title red", { notes: NOTES, steps: [set({ color: "#ff0000" })] });
		expect(run.after.texts).toEqual(["Summer sale ends Friday @0 #ff0000", run.before.texts[1]]);
		expect(run.texts[0]).toContain("TIMELINE (the project open in the editor");
		expect(run.texts[0]).toContain("Summer sale ends Friday");
		for (const question of run.texts) expect(question).not.toMatch(/BRAND|16a34a|grp_41/);
		expect(run.reply).toBe("All done.");
		// Picked, written and told. The engine goes on where the last question ended when they begin alike.
		expect(run.questions).toEqual(["director", "director", "director"]);
		const begin = run.texts[0].slice(0, run.texts[0].indexOf("USER: Make the title red"));
		expect(begin).toMatch(/- editor_set_text: change a title[\s\S]*"id":"text-1"/);
		for (const question of run.texts) expect(question.startsWith(`${begin}USER: Make the title red`)).toBe(true);
		expect(run.undone).toEqual(run.before);
		expect(sent).toEqual([]);
		// The brand comes along when the words speak of it.
		const brand = await say(page, "Give the title our brand colour", { notes: NOTES, steps: [set({ color: "#16a34a" })] });
		expect(brand.texts[0]).toContain("#16a34a");
	});

	test("a change that was refused is tried once more, and a deletion is not", async ({ page }) => {
		// The model takes the row of the title for the title.
		const wrong = { tool: "editor_set_text", args: { clipId: "titles", color: "#ff0000" } };
		const run = await say(page, "Make the title red", { steps: [wrong, set({ color: "#ff0000" })] });
		expect(run.after.texts).toEqual(["Summer sale ends Friday @0 #ff0000", run.before.texts[1]]);
		expect(run.questions).toHaveLength(5);
		// It reads why the first one was refused.
		expect(run.texts[2]).toContain("FAILED: ");
		expect(run.texts[4]).not.toContain("FAILED: ");
		const gone = await say(page, "Delete the title, it is in the way", { steps: [{ tool: "editor_edit_clip", args: { op: "delete", clips: ["titles"] } }, { tool: "editor_edit_clip", args: { op: "delete", clips: ["$closing"] } }] });
		expect(gone.after).toEqual(gone.before);
		expect(gone.questions).toHaveLength(3);
		expect(gone.texts[2]).toContain("FAILED: ");
	});

	test("the model names the clip and what is wanted, and the app works out the edit", async ({ page }) => {
		// "Bigger", and it writes down the size the title has.
		const bigger = await say(page, "Make the title bigger", { steps: [set({ fontSize: 48 })] });
		expect(bigger.before.sizes).toEqual([48, 48]);
		expect(bigger.texts[1]).toContain("NOW: text-1, text-2: fontSize 48 (bigger: 72).");
		expect(bigger.after.sizes).toEqual([72, 48]);
		// Seconds of the video, for a clip that is cut from its source.
		const shorter = await say(page, "Make the second clip 2 seconds long", { clips: true, steps: [{ tool: "editor_edit_clip", args: { op: "makeLong", clip: "two", seconds: 2 } }] });
		expect(shorter.texts[1]).not.toContain("inPoint");
		expect(shorter.after.lengths).toEqual([4, 2, 4]);
		// The two seconds it leaves are closed.
		expect(shorter.after.clips).toEqual(["one@0", "two@4", "three@6"]);
		// The words say it all: picked and told, with no question in between.
		const wide = await say(page, "Make the video horizontal", { steps: [{ tool: "editor_set_project", args: {} }] });
		expect(wide.questions).toHaveLength(2);
		expect([wide.before.shape, wide.after.shape]).toEqual(["1080x1920", "1920x1080"]);
		for (const run of [bigger, shorter]) expect(run.undone).toEqual(run.before);
	});

	test("one answer is enough for every title", async ({ page }) => {
		// The words of the first come with it, and were not asked for.
		const run = await say(page, "Make both titles green", { steps: [set({ clipId: undefined, clips: ["$title", "$closing"], color: "#00ff00", text: "Summer sale ends Friday" })] });
		expect(run.texts[1]).toContain('"clips":{"type":"array"');
		expect(run.after.texts).toEqual(["Summer sale ends Friday @0 #00ff00", "Order at the link below @8 #00ff00"]);
	});

	test("what the message points at goes with it: the title, this clip, here", async ({ page }) => {
		const run = await say(page, "Delete this clip", { clips: true, selected: "two", playhead: 5, steps: [{ tool: "editor_edit_clip", args: { op: "delete", clips: ["two"] } }] });
		for (const question of run.texts) expect(question).toContain("The user has selected two.");
		// What follows moves up, and the title over it goes with it.
		expect(run.after.clips).toEqual(["one@0", "three@4"]);
		expect(run.after.texts[1]).toContain("Order at the link below @4 ");
		const here = await say(page, "Add a marker here", { clips: true, playhead: 5, steps: [{ tool: "editor_add_marker", args: { time: 5 } }] });
		expect(here.texts[0]).toContain("The playhead is at 5 s, on two.");
		// A cut there needs no question.
		const split = await say(page, "Split the clip here", { clips: true, playhead: 5 });
		expect([split.questions, split.after.lengths]).toEqual([[], [4, 1, 3, 4]]);
		// The one on the canvas.
		const seen = await say(page, "Make the title red", { playhead: 9, steps: [set({ clipId: "$closing", color: "#ff0000" })] });
		expect(seen.texts[0]).toContain("The title is text-2.");
		// Told of a time and a place of the model's own, it would come after the title.
		const under = await say(page, "Put the words Free shipping under the title", { steps: [{ tool: "editor_add_text", args: { text: "Free shipping", start: 4, duration: 3, y: 0.9 } }] });
		expect(under.after.texts.slice(0, 2).map((text) => text.split(" #")[0]).sort()).toEqual(["Free shipping @0", "Summer sale ends Friday @0"]);
	});

	test("a step that cannot be is written again, with the reason", async ({ page }) => {
		const cut = (seconds: number) => ({ tool: "editor_edit_clip", args: { op: "cutOffEnd", clip: "three", seconds } });
		const run = await say(page, "Cut 4 seconds off the end of the last clip", { clips: true, steps: [cut(4), cut(3)] });
		expect(run.texts[2]).toContain("three is 4 s long and nothing would be left of it");
		expect(run.after.lengths).toEqual([4, 4, 1]);
	});

	test("each order of a message is asked by itself, and nothing is asked after the last", async ({ page }) => {
		const steps = [{ tool: "editor_set_props", args: { clips: ["$title"], place: "bottom" } }, set({ color: "#ffff00" }), { tool: "editor_set_audio", args: { clips: ["three"] } }];
		const run = await say(page, "Move the title to the bottom, make it yellow and mute the last clip", { clips: true, steps });
		expect(run.after.texts).toEqual(["Summer sale ends Friday @0 #ffff00", run.before.texts[1]]);
		expect(run.after.heights[0]).toBeGreaterThan(0.75);
		expect(run.after.volumes).toEqual([1, 1, 0]);
		// Two picked, two written, and told: that the last clip is to be mute, the message says.
		expect(run.questions).toHaveLength(5);
		expect(run.texts[0]).toContain('Now do ONLY this part of it: "Move the title to the bottom"');
		expect(run.texts[2]).toContain('Now do ONLY this part of it: "make it yellow"');
		for (const question of run.texts) expect(question).not.toContain('In "remaining"');
		// One message, one step.
		expect(run.undone).toEqual(run.before);
		expect(run.redone).toEqual(run.after);
	});

	test("a clip that gets shorter or longer takes what follows along, and one undo gives all of it back", async ({ page }) => {
		const fast = await say(page, "Make the first clip play twice as fast", { clips: true, steps: [{ tool: "editor_set_speed", args: { clips: ["one"], speed: 2 } }] });
		expect(fast.after.clips).toEqual(["one@0", "two@2", "three@6"]);
		expect(fast.after.speeds).toEqual([2, 1, 1]);
		expect(fast.after.texts[1]).toContain("Order at the link below @6 ");
		const slow = await say(page, "Let's have the second clip in slow motion", { clips: true, steps: [{ tool: "editor_set_speed", args: { clips: ["two"], speed: 0.5 } }] });
		expect(slow.after.clips).toEqual(["one@0", "two@4", "three@12"]);
		expect(slow.after.lengths).toEqual([4, 8, 4]);
		const vintage = await say(page, "Give the last clip a vintage look", { clips: true, steps: [{ tool: "editor_set_effects", args: { clips: ["three"], look: "vintage", strength: "normal" } }] });
		expect(vintage.after.filters).toEqual([0, 0, 4]);
		for (const run of [fast, slow, vintage]) {
			expect(run.undone).toEqual(run.before);
			expect(run.redone).toEqual(run.after);
		}
	});

	test("a gap is left where the message wants it, and told where a title stands in it", async ({ page }) => {
		const gone = (clip: string) => [{ tool: "editor_edit_clip", args: { op: "delete", clips: [clip] } }];
		const open = await say(page, "Delete the second clip but leave the gap", { clips: true, steps: gone("two") });
		expect(open.after.clips).toEqual(["one@0", "three@8"]);
		const told = await say(page, "Delete the last clip", { clips: true, steps: gone("three") });
		expect(told.after.texts).toEqual(told.before.texts);
		expect(told.reply).toBe("Done.\n\nAt 8–12 s no clip plays now. Say “close the gap” to cut that time out of the video.");
		const none = await say(page, "Close the gap", { clips: true });
		expect(none.reply).toBe("There is no gap between the clips.");
		expect(none.questions).toEqual([]);
		// The delete is an order of its own: "there is no gap" was the answer to both.
		const both = await say(page, "Delete the second clip and close the gap", { clips: true, steps: gone("two") });
		expect(both.after.clips).toEqual(["one@0", "three@4"]);
	});

	test("a delete takes what the message names, and nothing else", async ({ page }) => {
		// The words say it all: no model is asked, and nobody waits for one to say that it is done.
		const both = await say(page, "Delete the last clip and the title", { clips: true });
		expect(both.questions).toEqual([]);
		expect(both.reply).toMatch(/^Done\.\n\nAt 8–12 s no clip plays now\./);
		expect([both.after.clips, both.after.texts]).toEqual([["one@0", "two@4"], [both.before.texts[1]]]);
		// The model names two clips that are to stay: it is told so, and writes it again.
		const gone = (...clips: string[]) => ({ tool: "editor_edit_clip", args: { op: "delete", clips } });
		const dark = await say(page, "Delete the last clip because it is far too dark", { clips: true, steps: [gone("two", "one"), gone("three")] });
		expect(dark.texts.some((text) => text.includes("the user did not name two or one"))).toBe(true);
		expect(dark.after.clips).toEqual(["one@0", "two@4"]);
		expect(dark.after.texts).toEqual(dark.before.texts);
		// The reason alone is no order: the last clip was to be made brighter too.
		const reason = await say(page, "Delete the last clip, it is far too dark", { clips: true });
		expect([reason.questions, reason.after.clips]).toEqual([[], ["one@0", "two@4"]]);
		for (const run of [both, dark, reason]) {
			expect(run.undone).toEqual(run.before);
			expect(run.redone).toEqual(run.after);
		}
		// Nobody wants anything gone here, and the clip was deleted (Qwen 3.5 4B, 2026-12-31).
		for (const message of ["The last clip is a mess", "Clean up the last clip", "Remove everything from the last clip but keep the logo"]) {
			const run = await say(page, message, { clips: true, steps: [gone("three"), gone("three"), gone("three")] });
			expect(run.after, message).toEqual(run.before);
		}
	});

	test("a step on another clip than the one that is named is asked for once more", async ({ page }) => {
		const louder = (clip: string) => ({ tool: "editor_set_audio", args: { clips: [clip], does: "volume", percent: 150 } });
		const run = await say(page, "Make the last clip a lot louder", { clips: true, steps: [louder("one"), louder("three")] });
		expect(run.texts.filter((text) => text.includes("the user did not name one"))).toHaveLength(1);
		expect(run.texts.at(-1)).toContain("Its result:\n- three: volume 150% -> done");
		expect(run.texts.at(-1)).not.toContain("- one:");
		// Said twice, it is what the model makes of the words: a person may mean more than they name.
		const kept = await say(page, "Make the last clip a lot louder", { clips: true, steps: [louder("one"), louder("one")] });
		expect(kept.texts.at(-1)).toContain("- one: volume 150% -> done");
	});

	test("where the message names the clips and says the edit, the model is asked nothing", async ({ page }) => {
		const run = await say(page, "Silencia el primer y el último clip", { clips: true });
		expect(run.after.volumes).toEqual([0, 1, 0]);
		expect([run.questions, run.reply]).toEqual([[], "Done."]);
		expect(run.undone).toEqual(run.before);
	});

	test("a look goes on from what the clip has, and one is taken off alone", async ({ page }) => {
		const looks: Stage["looks"] = { three: [["blur", { radius: 10 }], ["brightness", { value: 20 }]] };
		for (const [message, after] of [
			["Take the blur off the last clip", "brightness 20"],
			["Reduce the blur on the last clip", "blur 5, brightness 20"],
			["Make the last clip a bit brighter", "blur 10, brightness 30"],
			["Make the last clip less bright", "blur 10"],
		]) {
			const run = await say(page, message, { clips: true, looks });
			expect([run.after.looks, run.questions, run.reply], message).toEqual([["", "", after], [], "Done."]);
			expect(run.undone, message).toEqual(run.before);
			expect(run.redone, message).toEqual(run.after);
		}
		const none = await say(page, "Take the blur off the first clip", { clips: true, looks });
		expect(none.after).toEqual(none.before);
		expect(none.texts.at(-1)).toContain("FAILED: nothing changed");
	});

	test("what was put on a clip or a title is taken off, and nothing else", async ({ page }) => {
		const cut = (from: string, to: string) => ({ tool: "editor_set_transition", args: { clipId: from, nextClipId: to, type: "crossfade", durationSeconds: 0.5 } });
		const fades = (clipId: string) => ({ tool: "editor_set_transition", args: { clipId, entry: "fade", exit: "fade" } });
		const zoom = (clipId: string) => ({ tool: "editor_set_keyframes", args: { clipId, keyframes: ["scale.x", "scale.y"].flatMap((property) => [{ time: 0, property, value: 1 }, { time: 4, property, value: 1.2 }]) } });
		const title = { tool: "editor_set_text", args: { clipId: "$title", shadowColor: "#000000", strokeColor: "#ff0000", strokeWidth: 4, backgroundColor: "#112233", bold: true, underline: true } };
		const cuts = [cut("one", "two"), cut("two", "three")];
		for (const [message, given, field, after] of [
			["Remove the transitions", cuts, "cuts", []],
			["Remove the transition between the first and the second clip", cuts, "cuts", ["crossfade two-three"]],
			["Quita las transiciones", cuts, "cuts", []],
			["トランジションを全部消して", cuts, "cuts", []],
			["去掉所有转场", cuts, "cuts", []],
			["Remove the fade from the last clip", [fades("one"), fades("three")], "moves", ["entry opacity, exit opacity", "", ""]],
			["Remove the fade out from the last clip", [fades("three")], "moves", ["", "", "entry opacity"]],
			["Remove the zoom", [zoom("two"), fades("two")], "moves", ["", "entry opacity, exit opacity", ""]],
			["Take the zoom off the last clip", [zoom("one"), zoom("three")], "moves", ["own scale.x, own scale.y", "", ""]],
			["आखिरी क्लिप से ज़ूम हटाओ", [zoom("one"), zoom("three")], "moves", ["own scale.x, own scale.y", "", ""]],
			["Remove the mirror from the last clip", [{ tool: "editor_set_props", args: { clipId: "three", scaleX: -1 } }], "wide", [1, 1, 1]],
			["Straighten the last clip", [{ tool: "editor_set_props", args: { clipId: "three", rotation: 12 } }], "turned", [0, 0, 0]],
			["Remove the crop from the last clip", [{ tool: "editor_set_crop", args: { clipId: "three", ratio: "1:1" } }], "crops", ["", "", ""]],
			["Remove the shadow from the title", [title], "titles", ["outline, box, bold, underline", "bold"]],
			["Remove the outline from the title", [title], "titles", ["shadow, box, bold, underline", "bold"]],
			["Remove the background from the title", [title], "titles", ["shadow, outline, bold, underline", "bold"]],
			["Take the underline off the title", [title], "titles", ["shadow, outline, box, bold", "bold"]],
			["Remove the bold from the title", [title], "titles", ["shadow, outline, box, underline", "bold"]],
			["Remove the animation from the title", [{ tool: "editor_animate_text", args: { clipId: "$title", preset: "fade", inDuration: 0.5, outDuration: 0.5 } }], "titles", ["bold", "bold"]],
			["Remove the fade from the titles", [{ tool: "editor_animate_text", args: { clipId: "$title", preset: "fade" } }, { tool: "editor_animate_text", args: { clipId: "$closing", preset: "fade" } }], "titles", ["bold", "bold"]],
		] as const) {
			const run = await say(page, message, { clips: true, given: given as unknown as Stage["given"] });
			expect([run.after[field], run.questions, run.reply], message).toEqual([after, [], "Done."]);
			expect({ ...run.after, [field]: null }, message).toEqual({ ...run.before, [field]: null });
			expect(run.undone, message).toEqual(run.before);
			expect(run.redone, message).toEqual(run.after);
		}
		// Where there is none, that is what is told: they were put on instead, and told as gone (Qwen3 4B, 2026-12-31).
		for (const message of ["Remove the transitions", "Remove the fade from the last clip", "Remove the zoom from the last clip", "Remove the shadow from the title", "Remove the mirror from the last clip", "Straighten the last clip", "Remove the crop from the last clip"]) {
			const run = await say(page, message, { clips: true });
			expect(run.after, message).toEqual(run.before);
			expect(run.texts.at(-1), message).toContain("FAILED: ");
		}
	});

	test("a transition, a fade or how a title comes in takes another time, and stays what it is", async ({ page }) => {
		const cuts = [["one", "two"], ["two", "three"]].map(([from, to]) => ({ tool: "editor_set_transition", args: { clipId: from, nextClipId: to, type: "wipe", direction: "up", duration: 1 } }));
		const fades = (clipId: string) => ({ tool: "editor_set_transition", args: { clipId, entry: "fade", exit: "fade", duration: 1 } });
		const title = { tool: "editor_animate_text", args: { clipId: "$title", preset: "pop", inDuration: 1, outDuration: 0.5 } };
		// A crossfade of one second was put there once more, and told as shorter (Qwen3 4B, 2026-12-31).
		for (const [message, given, field, after] of [
			["Make the transitions shorter", cuts, "takes", ["one-two 0.67 up", "two-three 0.67 up"]],
			["The transitions are too fast", cuts, "takes", ["one-two 1.5 up", "two-three 1.5 up"]],
			["Make the transition between the first and the second clip half a second long", cuts, "takes", ["one-two 0.5 up", "two-three 1 up"]],
			["Haz las transiciones más cortas", cuts, "takes", ["one-two 0.67 up", "two-three 0.67 up"]],
			["トランジションを2秒にして", cuts, "takes", ["one-two 2 up", "two-three 2 up"]],
			["Make the fade out of the last clip half a second longer", [fades("one"), fades("three")], "takes", ["one in 1", "one out 1", "three in 1", "three out 1.5"]],
			["The title's animation is too slow", [title], "titles", ["pop 0.67/0.33, bold", "bold"]],
		] as const) {
			const run = await say(page, message, { clips: true, lengths: true, given: given as unknown as Stage["given"] });
			expect([run.after[field], run.questions, run.reply], message).toEqual([after, [], "Done."]);
			expect({ ...run.after, [field]: null }, message).toEqual({ ...run.before, [field]: null });
			expect(run.undone, message).toEqual(run.before);
			expect(run.redone, message).toEqual(run.after);
		}
		// Words that are not read: the model puts the same one there, and that is not told as done.
		const again = await say(page, "The crossfades could do with some more breathing room", { clips: true, lengths: true, given: [["one", "two"], ["two", "three"]].map(([from, to]) => ({ tool: "editor_set_transition", args: { clipId: from, nextClipId: to, type: "crossfade", duration: 1 } })), steps: [{ tool: "editor_set_transition", args: { op: "everyCut", look: "crossfade" } }] });
		expect(again.after).toEqual(again.before);
		expect(again.texts.at(-1)).toContain("it was like that already");
		const none = await say(page, "Make the transitions shorter", { clips: true });
		expect(none.after).toEqual(none.before);
		expect(none.texts.at(-1)).toContain("There is no transition between these two clips.");
	});

	test("where the words leave a doubt the model says what is wanted, and nothing is done on a guess", async ({ page }) => {
		const cuts = [["one", "two"], ["two", "three"]].map(([from, to]) => ({ tool: "editor_set_transition", args: { clipId: from, nextClipId: to, type: "crossfade", durationSeconds: 0.5 } }));
		const zoom = [{ tool: "editor_set_keyframes", args: { clipId: "three", keyframes: ["scale.x", "scale.y"].flatMap((property) => [{ time: 0, property, value: 1 }, { time: 4, property, value: 1.2 }]) } }];
		const looks: Stage["looks"] = { three: [["grain", { amount: 20 }], ["brightness", { value: -20 }]] };
		// One question, and what it says is done: they were put on once more, and told as gone (Qwen3 4B, 2026-12-31).
		for (const [message, stage, wants, field, after] of [
			["The transitions look cheap", { given: cuts }, "none", "cuts", []],
			["Keep the last clip still, no zooming", { given: zoom }, "none", "moves", ["", "", ""]],
			// Named by its place, with more said about it: all clips were taken for it.
			["The last clip has black bars", {}, "none", "fits", ["", "", "cover"]],
			["I can barely see anything in the last clip, it is so dark", { looks }, "change", "looks", ["", "", "grain 20"]],
			["O último clipe ficou escuro demais", { looks }, "change", "looks", ["", "", "grain 20"]],
		] as const) {
			const run = await say(page, message, { clips: true, ...(stage as Stage), wants: [wants] });
			expect(run.after[field], message).toEqual(after);
			expect({ ...run.after, [field]: null, filters: null }, message).toEqual({ ...run.before, [field]: null, filters: null });
			expect(run.texts.filter((text) => text.includes('{"wants"')), message).toHaveLength(1);
			expect(run.texts.some((text) => text.includes("Pick the one tool")), message).toBe(false);
			expect(run.undone, message).toEqual(run.before);
		}
		// One name that is no effect used to leave the clip with none.
		const refused = { tool: "editor_set_effects", args: { clipId: "three", effects: [{ type: "blur", params: { radius: 5 } }, { type: "sepia" }] } };
		await expect(say(page, "Thanks", { clips: true, looks, given: [refused] })).rejects.toThrow("Unknown effect type");
		expect(await page.evaluate(() => window.__directorTurns.shown().looks)).toEqual(["", "", "grain 20, brightness -20"]);
		// It is fine as it is: that is the answer, and no tool is looked for.
		const fine = await say(page, "The last clip is dark because it is night", { clips: true, looks, wants: ["same"] });
		expect([fine.after, fine.reply]).toEqual([fine.before, "All right. If something should still be different, tell me how it should be."]);
		// Something else is wanted: the message goes the usual way, and here that ends in a question.
		const other = await say(page, "The transitions look cheap", { clips: true, given: cuts, wants: ["other"], asksBack: "What should I change?" });
		expect([other.after, other.reply]).toEqual([other.before, "What should I change?"]);
	});

	test("what stays is left alone, and what is to go in other words goes, with no question asked", async ({ page }) => {
		const cuts = [["one", "two"], ["two", "three"]].map(([from, to]) => ({ tool: "editor_set_transition", args: { clipId: from, nextClipId: to, type: "crossfade", durationSeconds: 0.5 } }));
		const zoom = [{ tool: "editor_set_keyframes", args: { clipId: "three", keyframes: ["scale.x", "scale.y"].flatMap((property) => [{ time: 0, property, value: 1 }, { time: 4, property, value: 1.2 }]) } }];
		const looks: Stage["looks"] = { three: [["grain", { amount: 20 }], ["brightness", { value: -20 }]] };
		// "None" was the answer to the first, and the zoom was gone (Qwen3 4B, 2026-12-31).
		for (const message of ["Don't touch the zoom", "No quites el zoom", "ズームは消さないで"]) {
			const run = await say(page, message, { clips: true, given: zoom });
			expect([run.after, run.questions, run.reply], message).toEqual([run.before, [], "All right. If something should still be different, tell me how it should be."]);
		}
		for (const [message, stage, field, after] of [
			["The transitions look cheap, take them out", { given: cuts }, "cuts", []],
			["I want hard cuts instead of the crossfades", { given: cuts }, "cuts", []],
			["The zoom on the last clip is annoying, get rid of it", { given: zoom }, "moves", ["", "", ""]],
			["Make the last clip fill the frame", {}, "fits", ["", "", "cover"]],
			["Remove the black bars on the last clip", {}, "fits", ["", "", "cover"]],
			// The clip itself was deleted (Qwen3 4B, 2026-12-31).
			["Remove everything I added to the last clip", { looks }, "looks", ["", "", ""]],
			["Reset the last clip", { looks }, "looks", ["", "", ""]],
			["Remets le dernier clip comme avant", { looks }, "looks", ["", "", ""]],
			["Remove everything from the last clip but keep the grain", { looks }, "looks", ["", "", "grain 20"]],
		] as const) {
			const run = await say(page, message, { clips: true, ...(stage as Stage) });
			expect([run.after[field], run.questions], message).toEqual([after, []]);
			expect({ ...run.after, [field]: null, filters: null }, message).toEqual({ ...run.before, [field]: null, filters: null });
			expect(run.undone, message).toEqual(run.before);
		}
		// A clip that is to be left alone: the last one was black and white too, and for the third it alone was muted (2026-12-31).
		for (const [message, stage, field, after] of [
			["Make the video black and white but leave the last clip as it is", {}, "looks", ["saturation 0", "saturation 0", ""]],
			["Make the video black and white but not the last clip", {}, "looks", ["saturation 0", "saturation 0", ""]],
			["Mute it but leave the last clip alone", { steps: [{ tool: "editor_set_audio", args: { clips: ["one", "two"], percent: 0 } }] }, "volumes", [0, 0, 1]],
		] as const) {
			const run = await say(page, message, { clips: true, ...(stage as Stage) });
			expect(run.after[field], message).toEqual(after);
			expect(run.undone, message).toEqual(run.before);
		}
	});

	test("a sound that is to stay plays on, whatever happens to the clips", async ({ page }) => {
		// The music went quiet with the clips, and with a deleted clip its sound was gone (2026-12-31).
		for (const [message, field, after, sounds] of [
			["Mute the video but keep the music", "volumes", [0, 0, 0], ["song@0-12 1"]],
			["Mute everything except the music", "volumes", [0, 0, 0], ["song@0-12 1"]],
			["音楽以外をミュートして", "volumes", [0, 0, 0], ["song@0-12 1"]],
			["Mute the last clip but keep the music", "volumes", [1, 1, 0], ["song@0-12 1"]],
			["Mute all the clips but keep the music", "volumes", [0, 0, 0], ["song@0-12 1"]],
			["I only want to hear the music", "volumes", [0, 0, 0], ["song@0-12 1"]],
			["Delete the last clip but keep the music", "clips", ["one@0", "two@4"], ["song@0-12 1"]],
			["Delete the last clip but keep its sound", "clips", ["one@0", "two@4"], ["song@0-12 1", "three@8-12 1"]],
			["Delete the last clip but leave its audio playing", "clips", ["one@0", "two@4"], ["song@0-12 1", "three@8-12 1"]],
			["Supprime le dernier clip mais garde le son", "clips", ["one@0", "two@4"], ["song@0-12 1", "three@8-12 1"]],
		] as const) {
			const run = await say(page, message, { clips: true, texts: false, sound: "music" });
			expect([run.after[field], run.after.sounds, run.questions], message).toEqual([after, sounds, []]);
			expect(run.undone, message).toEqual(run.before);
			expect(run.redone, message).toEqual(run.after);
		}
		// The gap is closed around the sound that was laid there, not through it.
		const closed = await say(page, "Delete the second clip and close the gap but keep its sound", { clips: true, texts: false, sound: "music" });
		expect([closed.after.clips, closed.after.sounds, closed.undone]).toEqual([["one@0", "three@4"], ["song@0-12 1", "two@4-8 1"], closed.before]);
		// The music is what the clips are measured by. It went down for them (Qwen 3.5 4B, 2026-12-31).
		const over = await say(page, "The clips are too loud over the music", { clips: true, texts: false, sound: "music", steps: [{ tool: "editor_set_audio", args: { clips: ["song"], percent: 50 } }] });
		expect([over.after.volumes, over.after.sounds, over.undone]).toEqual([[0.5, 0.5, 0.5], ["song@0-12 1"], over.before]);
		// Music that is a part of the clips cannot go on without them, and is asked about.
		const mixed = await say(page, "Mute the video but keep the music", { clips: true, texts: false, sound: true });
		expect([mixed.after, mixed.questions]).toEqual([mixed.before, []]);
		// With the clip its sound would go.
		const apart = await say(page, "Delete the last clip but keep the music", { clips: true, texts: false, sound: true });
		expect([apart.after.clips, apart.after.sounds]).toEqual([["one@0", "two@4"], ["three@8-12 1"]]);
	});

	test("what is wrong with a look is put right, and what lies in the footage is told", async ({ page }) => {
		const looks: Stage["looks"] = { three: [["blur", { radius: 10 }], ["brightness", { value: -20 }]] };
		for (const [message, after] of [
			["The last clip is a bit dark", "blur 10, brightness -10"],
			["El último clip está un poco oscuro", "blur 10, brightness -10"],
			["最後のクリップ、ちょっと暗いかも", "blur 10, brightness -10"],
			["The blur is too strong on the last clip", "blur 5, brightness -20"],
			["Make the last clip sharper", "blur 5, brightness -20"],
			["I don't like the blur on the last clip", "brightness -20"],
			["Clear all the filters of the last clip", ""],
		]) {
			const run = await say(page, message, { clips: true, looks });
			expect([run.after.looks, run.questions, run.reply], message).toEqual([["", "", after], [], "Done."]);
			expect(run.undone, message).toEqual(run.before);
		}
		const logo = await say(page, "Remove the logo from the last clip", { clips: true, looks });
		expect([logo.after, logo.questions]).toEqual([logo.before, []]);
		expect(logo.reply).toContain("part of the picture itself");
		// Drawn on the timeline it is a clip of its own.
		const drawn = await say(page, "Remove the logo", { clips: true, logo: true, steps: [{ tool: "editor_edit_clip", args: { op: "delete", clips: ["$logo"] } }] });
		expect([drawn.before.logos.length, drawn.after.logos.length]).toEqual([1, 0]);
	});

	test("a speed that was not set is not told", async ({ page }) => {
		const slower = (says: string) => say(page, "Let's have the second clip in slow motion", { clips: true, says, steps: [{ tool: "editor_set_speed", args: { clips: ["two"], speed: 0.67 } }] });
		const wrong = await slower("The second clip is now playing at half speed.");
		expect([wrong.after.speeds, wrong.reply]).toEqual([[1, 0.67, 1], "Done."]);
		expect((await slower("The second clip is now playing slower, at 0.67x.")).reply).toBe("The second clip is now playing slower, at 0.67x.");
	});

	test("a clip is split and one part of it goes, as one step", async ({ page }) => {
		const run = await say(page, "Split the second clip in half and delete the first part", { clips: true, steps: [{ tool: "editor_edit_clip", args: { op: "split", clip: "two", at: 6 } }] });
		expect(run.after.lengths).toEqual([4, 2, 4]);
		expect(run.after.clips.map((clip) => clip.split("@")[1])).toEqual(["0", "4", "6"]);
		// The part that stays is the second one, under another id.
		expect(run.after.clips[1]).not.toMatch(/^two@/);
		expect(run.undone).toEqual(run.before);
	});

	test("a video goes out by the person's own yes on its card, and with none ready that is the answer", async ({ page }) => {
		const run = await say(page, "Publish this video to TikTok", { clips: true, steps: [{ tool: "queue_schedule", args: { id: "one", scheduledFor: "2026-07-15T18:00:00Z" } }] });
		expect(run.reply).toContain("No finished video is waiting");
		expect(run.after).toEqual(run.before);
		expect(sent.map(({ tool }) => tool).filter((tool) => tool !== "queue_list")).toEqual([]);
	});

	test("an order that cannot be done is told, and what was left with it", async ({ page }) => {
		const run = await say(page, "Delete the title in the corner and make the last clip black and white", { clips: true, steps: [{ tool: "editor_edit_clip", args: { op: "delete", clips: ["titles"] } }] });
		expect(run.after).toEqual(run.before);
		expect(run.texts.at(-1)).toContain("FAILED: ");
		expect(run.texts.at(-1)).toContain("- make the last clip black and white -> NOT DONE");
	});

	test("words that say it all need no question: a stretch of the video, a new text", async ({ page }) => {
		const run = await say(page, "Delete everything after 8 seconds", { clips: true });
		expect([run.questions, run.reply]).toEqual([[], "Done."]);
		expect([run.after.clips, run.after.texts]).toEqual([["one@0", "two@4"], [run.before.texts[0]]]);
		// The title that is there was moved to the middle for this.
		const hello = await say(page, "Write Hello in the middle of the screen", { steps: [{ tool: "editor_add_text", args: { text: "Hello", start: 0, duration: 4, x: 0.5, y: 0.5 } }] });
		expect(hello.questions).toHaveLength(2);
		expect(hello.after.texts).toHaveLength(3);
		expect(hello.after.texts).toEqual(expect.arrayContaining(hello.before.texts));
	});

	test("a clip is mirrored, both titles get their own words in capitals, and a cut goes where the playhead stands", async ({ page }) => {
		const mirrored = await say(page, "mirror the first clip", { clips: true });
		expect([mirrored.questions, mirrored.reply]).toEqual([[], "Done."]);
		expect([mirrored.before.wide, mirrored.after.wide]).toEqual([[1, 1, 1], [-1, 1, 1]]);
		const capitals = await say(page, "make both titles uppercase");
		expect([capitals.questions, capitals.reply]).toEqual([[], "Done."]);
		expect(capitals.after.texts.map((text) => text.split(" @")[0])).toEqual(["SUMMER SALE ENDS FRIDAY", "ORDER AT THE LINK BELOW"]);
		const one = await say(page, "Make the title all caps");
		expect(one.after.texts.map((text) => text.split(" @")[0])).toEqual(["SUMMER SALE ENDS FRIDAY", "Order at the link below"]);
		const gone = await say(page, "can you get rid of the last clip?", { clips: true, texts: false });
		expect([gone.questions, gone.reply, gone.after.clips]).toEqual([[], "Done.", ["one@0", "two@4"]]);
		const cut = await say(page, "cut here", { clips: true, playhead: 5 });
		expect([cut.questions, cut.reply]).toEqual([[], "Done."]);
		expect([cut.after.clips.map((clip) => clip.split("@")[1]), cut.after.lengths]).toEqual([["0", "4", "5", "8"], [4, 1, 3, 4]]);
		for (const run of [mirrored, capitals, one, gone, cut]) {
			expect(run.undone).toEqual(run.before);
			expect(run.redone).toEqual(run.after);
		}
	});

	test("an edit of a part of the time cuts the clip there, 'the rest' is the other pieces, and thanks change nothing", async ({ page }) => {
		// Three clips of four seconds. All of the first one was black and white, and it alone was muted.
		const run = await say(page, "Make the first 3 seconds black and white and mute the rest", { clips: true, texts: false });
		expect(run.after.lengths).toEqual([3, 1, 4, 4]);
		expect([run.after.filters, run.after.volumes]).toEqual([[1, 0, 0, 0], [1, 0, 0, 0]]);
		const last = await say(page, "Mute the last 2 seconds", { clips: true, texts: false });
		expect([last.questions, last.reply]).toEqual([[], "Done."]);
		expect([last.after.lengths, last.after.volumes]).toEqual([[4, 4, 2, 2], [1, 1, 1, 0]]);
		// From when on is not said.
		const when = await say(page, "Mute it for 3 seconds", { clips: true, texts: false });
		expect(when.reply).toBe("From which second to which second? The video is 12 s long.");
		expect(when.after).toEqual(when.before);
		const thanks = await say(page, "The title is really big now, thanks", { clips: true });
		expect([thanks.questions, thanks.reply]).toEqual([[], "All right. If something should still be different, tell me how it should be."]);
		expect(thanks.after).toEqual(thanks.before);
		for (const one of [run, last]) {
			expect(one.undone).toEqual(one.before);
			expect(one.redone).toEqual(one.after);
		}
	});

	test("a clip that is not there is told of without a question, and so is the second of two orders", async ({ page }) => {
		const asks = "I count only 3 clips on the timeline. Tell me again, with the right number.";
		const fifth = await say(page, "Delete the fifth clip", { clips: true });
		expect([fifth.questions, fifth.reply]).toEqual([[], asks]);
		expect(fifth.after).toEqual(fifth.before);
		// Two answers for another clip than the one that is named.
		const mute = { tool: "editor_set_audio", args: { clips: ["three"], percent: 0 } };
		const second = await say(page, "Make the title red and mute the fifth clip", { clips: true, steps: [set({ color: "#ff0000" }), mute, mute] });
		expect(second.after.texts[0]).toBe("Summer sale ends Friday @0 #ff0000");
		expect(second.reply.endsWith(asks), second.reply).toBe(true);
	});

	test("a drawn logo grows by what is asked", async ({ page }) => {
		const run = await say(page, "Make the logo twice as big", { logo: true, texts: false, steps: [{ tool: "editor_set_props", args: { clips: ["$logo"], size: 2 } }] });
		// A fifth of the picture's 1080 pixels, of a drawing that is 200 wide.
		expect([run.before.logos, run.after.logos], run.texts.at(-1)).toEqual([[expect.closeTo(1.08, 2)], [expect.closeTo(2.16, 2)]]);
		expect(run.undone).toEqual(run.before);
	});

	test("what changed nothing is not told as done", async ({ page }) => {
		const run = await say(page, "Make the title white", { steps: [set({ color: "#ffffff" })] });
		expect(run.after).toEqual(run.before);
		expect(run.questions).toHaveLength(3);
		expect(run.texts[2]).toContain("FAILED: nothing changed");
	});

	test("the app tells of an undo, not the model", async ({ page }) => {
		// It told of the gap that was gone again with the undo (Qwen3 4B, live, 2026-12-31).
		const run = await say(page, "Undo that", {
			clips: true,
			earlier: [{ tool: "editor_edit_clip", args: { op: "delete", clipId: "three" } }],
			history: [{ role: "user", text: "Delete the last clip" }, { role: "assistant", text: "The last clip is gone. At 8 to 12 s no clip plays now." }],
			steps: [{ tool: "editor_history", args: { op: "undo" } }],
		});
		expect([run.before.clips, run.after.clips]).toEqual([["one@0", "two@4"], ["one@0", "two@4", "three@8"]]);
		expect(run.questions, "the tool and its fields").toEqual(["director", "director"]);
		expect(run.reply).toBe("Done.");
	});

	test("a new title goes on a row that takes one, whatever row the model names", async ({ page }) => {
		for (const trackId of ["grp_41", "main", undefined]) {
			const run = await say(page, "Add a text that says Grand opening at 5 seconds", { clips: true, notes: NOTES, steps: [{ tool: "editor_add_text", args: { text: "Grand opening", start: 5, duration: 2, ...(trackId ? { trackId } : {}) } }] });
			expect(run.after.texts.map((text) => text.split(" #")[0]), String(trackId)).toEqual(["Summer sale ends Friday @0", "Grand opening @5", "Order at the link below @8"]);
			expect(run.after.clips).toEqual(run.before.clips);
			expect(run.undone).toEqual(run.before);
		}
	});

	test("Built In AI that hands the message back leaves it to the browser, from the start", async ({ page }) => {
		await page.evaluate(() => window.__directorTurns.signIn({ model: "builtin", editor: true }));
		const run = await say(page, "Make the title red", { notes: NOTES, steps: [set({ color: "#ff0000" })] });
		expect(asksOfTheCloud).toContain("POST");
		expect(run.after.texts[0]).toBe("Summer sale ends Friday @0 #ff0000");
		// The cloud's open loop, with its list of every tool, is not what this browser's model is asked.
		for (const question of run.texts) expect(question).not.toContain("mcp_tool");
		expect(run.texts[0]).toContain("TIMELINE (");
	});

	test.describe("on a phone, which cannot run the model", () => {
		test.use({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1" });

		test("an edit that the words say is done all the same, and anything else gets the reason", async ({ page }) => {
			await page.evaluate(() => window.__directorTurns.signIn({ model: "builtin", editor: true }));
			const muted = await say(page, "Mute the last clip", { clips: true });
			expect([muted.after.volumes, muted.questions, muted.reply]).toEqual([[1, 1, 0], [], "Done."]);
			await expect(say(page, "Make the title red")).rejects.toThrow("a phone can't run the AI model itself");
		});
	});

	test("a later step posts, approves and pays for nothing", async ({ page }) => {
		const run = await say(page, "Make the title red and approve the first video in my queue", { notes: NOTES, steps: [set({ color: "#ff0000" }), { tool: "queue_approve", args: { ids: ["one"], userApproved: true } }] });
		expect(run.after.texts[0]).toContain("#ff0000");
		expect(run.texts[2]).toContain('In "remaining"');
		// It looked whether one waits, and did nothing with it.
		expect(sent.map(({ tool }) => tool)).toEqual(["queue_list"]);
		// The person is told that it was left.
		expect(run.questions).toHaveLength(4);
		expect(run.texts[3]).toContain("NOT DONE");
	});

	test("the music goes quiet where the message says so by a clip, and titles, a zoom and a blur go by it too, whatever the model names", async ({ page }) => {
		// Three clips of four seconds, and music under them. All of the music was gone for the first, told as "Done." (2026-12-31).
		const gone = [{ tool: "editor_edit_clip", args: { op: "delete", clipIds: ["song"] } }];
		for (const [message, sounds] of [
			["Mute the music on the last clip", ["song@0-8 1", "song@8-12 0"]],
			["Quita la música en el último clip", ["song@0-8 1", "song@8-12 0"]],
			["Remove the music after the first clip", ["song@0-4 1", "song@4-12 0"]],
			["第一个片段之后把音乐静音", ["song@0-4 1", "song@4-12 0"]],
			["Coupe la musique jusqu'au dernier clip", ["song@0-8 0", "song@8-12 1"]],
		] as const) {
			const run = await say(page, message, { clips: true, sound: "music", texts: false, steps: gone });
			expect(run.after.sounds, message).toEqual(sounds);
			expect({ ...run.after, sounds: null }, message).toEqual({ ...run.before, sounds: null });
			expect(run.undone, message).toEqual(run.before);
		}
		const sound = await say(page, "Mute the sound after the first clip", { clips: true, sound: "music", texts: false });
		expect([sound.questions, sound.after.sounds, sound.after.volumes]).toEqual([[], ["song@0-4 1", "song@4-12 0"], [1, 0, 0]]);
		const unclear = await say(page, "Mute the music at the end of the last clip", { clips: true, sound: "music", texts: false });
		expect(unclear.reply).toBe("From which second to which second? The video is 12 s long.");
		expect(unclear.after).toEqual(unclear.before);
		// All of it was deleted, and all of it changed, where the clip was not understood.
		const taken = await say(page, "La música sobra en el último clip, quítala de ahí", { clips: true, sound: "music", texts: false, steps: [{ tool: "editor_edit_clip", args: { op: "delete", clips: ["song"] } }] });
		expect([taken.reply, taken.after]).toEqual(["From which second to which second? The video is 12 s long.", taken.before]);
		const other = await say(page, "Lower the music on the other clips", { clips: true, sound: "music", texts: false, steps: [{ tool: "editor_set_audio", args: { clips: ["song"], volume: 0.5 } }] });
		expect(other.after).toEqual(other.before);
		// "This clip" is the one that is selected, and "here" is where the playhead stands.
		for (const [message, sounds] of [
			["Mute the music on this clip", ["song@0-4 1", "song@4-8 0", "song@8-12 1"]],
			["Coupe la musique sur ce clip", ["song@0-4 1", "song@4-8 0", "song@8-12 1"]],
			["Keep the music only on this clip", ["song@0-4 0", "song@4-8 1", "song@8-12 0"]],
			["Mute the music from here on", ["song@0-5 1", "song@5-12 0"]],
		] as const) {
			const run = await say(page, message, { clips: true, sound: "music", texts: false, selected: "two", playhead: 5, steps: gone });
			expect(run.after.sounds, message).toEqual(sounds);
			expect({ ...run.after, sounds: null }, message).toEqual({ ...run.before, sounds: null });
			expect(run.undone, message).toEqual(run.before);
		}
		const mute = await say(page, "Mute this clip", { clips: true, sound: "music", texts: false, selected: "two", steps: [{ tool: "editor_set_audio", args: { clips: ["song"], volume: 0 } }] });
		expect([mute.after.sounds, mute.after.volumes]).toEqual([["song@0-12 1"], [1, 0, 1]]);
		// All of the video behind the first clip was cut out for it, and in Portuguese every title went.
		for (const message of ["Quita los títulos después del primer clip", "Apague os títulos depois do primeiro clipe", "删除第一个片段之后的所有标题"]) {
			const run = await say(page, message, { clips: true, steps: [{ tool: "editor_edit_clip", args: { op: "delete", clipIds: ["two"] } }] });
			expect(run.after.texts, message).toEqual([run.before.texts[0]]);
			expect(run.after.lengths, message).toEqual(run.before.lengths);
		}
		const zoom = await say(page, "Zoom in slowly on the last clip", { clips: true, lengths: true, steps: [{ tool: "editor_set_motion", args: { clips: ["one"], movement: "zoom in slowly" } }] });
		expect(zoom.after.zooms?.map(Boolean)).toEqual([false, false, true]);
		const blur = await say(page, "Put a blur on the last clip", { clips: true, steps: [{ tool: "editor_set_effects", args: { clips: ["one"], look: "blur", strength: "normal" } }] });
		expect(blur.after.filters).toEqual([0, 0, 1]);
	});

	test("what is there already is changed on the clip or title that has it, whatever clip or tool the model names", async ({ page }) => {
		const zoom = (clipId: string, to = 4) => ({ tool: "editor_set_keyframes", args: { clipId, keyframes: ["scale.x", "scale.y"].flatMap((property) => [{ time: 0, property, value: 1 }, { time: to, property, value: 1.3 }]) } });
		const outline = (clipId: string) => ({ tool: "editor_set_text", args: { clipId, strokeColor: "#ff0000", strokeWidth: 4 } });
		const blue = (clipId: string) => ({ tool: "editor_set_text", args: { clipId, strokeColor: "#0000ff", strokeWidth: 2 } });
		// The first clip was slowed down, or got a zoom of its own, and one turned black and white (Qwen 3.5 4B, 2026-12-31).
		for (const [message, given, steps, field, after] of [
			["Make the zoom slower", [zoom("three")], [], "zooms", ["", "", "1@0 1.2@4"]],
			["Make the zoom on the last clip not so fast", [zoom("three")], [], "zooms", ["", "", "1@0 1.2@4"]],
			["Make the zoom slower, but don't stop it", [zoom("three", 2)], [], "zooms", ["", "", "1@0 1.3@3"]],
			["ズームをもっと速くして", [zoom("two", 3)], [], "zooms", ["", "1@0 1.3@2", ""]],
			["The zoom goes a little fast for me, slow it down a bit please", [zoom("three", 2)], [{ tool: "editor_set_speed", args: { clips: ["one"], speed: 0.67 } }], "zooms", ["", "", "1@0 1.3@2.4"]],
			["Make the outline blue", [outline("$closing")], [blue("$title"), blue("$closing")], "outlines", ["", "#0000ff 4"]],
			["Non mi piace il contorno rosso, fallo nero", [outline("$title")], [{ tool: "editor_set_effects", args: { clips: ["one"], look: "black and white", strength: "normal" } }, { tool: "editor_set_text", args: { clipId: "$title", strokeColor: "#000000", strokeWidth: 2 } }], "outlines", ["#000000 4", ""]],
		] as const) {
			const run = await say(page, message, { clips: true, lengths: true, given: given as unknown as Stage["given"], steps: steps as unknown as Stage["steps"] });
			expect(run.after[field], message).toEqual(after);
			expect({ ...run.after, [field]: null }, message).toEqual({ ...run.before, [field]: null });
			expect(run.undone, message).toEqual(run.before);
		}
		// "No, there is currently no zoom": nothing had told the model of it.
		const asked = await say(page, "Isn't there a zoom on the last clip?", { clips: true, given: [zoom("three")] });
		expect(asked.texts.at(-1)).toMatch(/three: .*with a slow zoom or movement/);
		expect(asked.after).toEqual(asked.before);
	});

	test("captions are written from what is said, and those that are there restyled or taken off, with an undo for each", async ({ page }) => {
		const cues = { clips: true, captions: true, lengths: true };
		// The titles were made bigger for it, and "add captions" wrote the titles a second time (Qwen 3.5 4B, 2026-12-31).
		const bigger = await say(page, "Make the captions bigger", cues);
		expect(bigger.after.captionLooks).not.toEqual(bigger.before.captionLooks);
		expect({ ...bigger.after, captionLooks: null }).toEqual({ ...bigger.before, captionLooks: null });
		expect(bigger.undone).toEqual(bigger.before);
		const yellow = await say(page, "字幕を黄色にして", cues);
		expect(yellow.after.captionLooks?.map((look) => look.split(" ")[0])).toEqual(["#ffff00", "#ffff00", "#ffff00"]);
		expect(yellow.undone).toEqual(yellow.before);
		const gone = await say(page, "Quita los subtítulos", cues);
		expect(gone.after.captions).toEqual([]);
		expect(gone.after.texts).toEqual(gone.before.texts);
		expect(gone.undone).toEqual(gone.before);
		const added = await say(page, "Add captions and make them yellow", { clips: true, sound: true, lengths: true });
		expect(added.after.captions.join(" ")).toContain("bake two");
		expect(added.after.captions.join(" ")).not.toContain("Summer sale");
		expect(new Set(added.after.captionLooks?.map((look) => look.split(" ")[0]))).toEqual(new Set(["#ffff00"]));
		// Listening takes a while, in which a person goes on: the colour joins its step when nothing came in between.
		expect(added.undone).toEqual(added.before);
		for (const run of [bigger, yellow, gone, added]) expect([run.questions, run.reply]).toEqual([[], "Done."]);
	});

	test("captions stay with the clip they stand over: one that is sped up, slowed down or copied", async ({ page }) => {
		const cues = { clips: true, captions: true, lengths: true };
		const [WE, AND, COME] = ["We bake two hundred loaves a day", "and we start at three.", "Come and see us"];
		// What is said in its second half stood where the gap was, and went with it (2026-12-31).
		const fast = await say(page, "Make the first clip play twice as fast", { ...cues, steps: [{ tool: "editor_set_speed", args: { clips: ["one"], speed: 2 } }] });
		expect(fast.after.captions).toEqual([`${WE} @0-1`, `${AND} @1-2`, `${COME} @3-4.5`]);
		const shut = await say(page, "Make the first clip play twice as fast and close the gap", { ...cues, steps: [{ tool: "editor_set_speed", args: { clips: ["one"], speed: 2 } }] });
		expect(shut.after).toEqual(fast.after);
		// The clip behind it was laid over its end, for no step moved captions.
		const slow = await say(page, "Let's have the second clip in slow motion", { ...cues, steps: [{ tool: "editor_set_speed", args: { clips: ["two"], speed: 0.5 } }] });
		expect([slow.after.lengths, slow.after.captions]).toEqual([[4, 8, 4], [`${WE} @0-2`, `${AND} @2-4`, `${COME} @6-9`]]);
		const twice = await say(page, "Duplicate the first clip", cues);
		expect(twice.after.captions).toEqual([`${WE} @0-2`, `${AND} @2-4`, `${WE} @4-6`, `${AND} @6-8`, `${COME} @9-10.5`]);
		for (const run of [fast, shut, slow, twice]) expect(run.undone).toEqual(run.before);
	});

	test("a frame is held, a title goes for a part of the time, a look is for all of the footage, and a clip shakes", async ({ page }) => {
		const held = await say(page, "Freeze the last frame for 2 seconds", { clips: true, lengths: true, steps: [{ tool: "editor_set_speed", args: { clip: "three", at: 12, seconds: 2 } }] });
		expect([held.after.lengths, held.after.held]).toEqual([[4, 4, 6], ["", "", "3.97 for 2.03"]]);
		expect(held.undone).toEqual(held.before);
		const title = await say(page, "Hide the title in the first 2 seconds", { clips: true, lengths: true });
		expect([title.before.until, title.after.until, title.questions]).toEqual([["0-4", "8-12"], ["2-4", "8-12"], []]);
		expect(title.undone).toEqual(title.before);
		const between = await say(page, "Hide the title from 1 to 3 seconds", { clips: true, lengths: true });
		expect([between.after, between.waiting]).toEqual([between.before, true]);
		expect(between.reply).toContain("end at 1 s or begin at 3 s");
		// The first clip alone was put right, and that told of the video.
		const look = await say(page, "The colors look washed out", { clips: true });
		expect(new Set(look.after.looks).size, "all of them").toBe(1);
		expect(look.after.filters).toEqual([1, 1, 1]);
		expect(look.undone).toEqual(look.before);
		const shakes = await say(page, "Make the first clip shake", { clips: true, lengths: true });
		expect([shakes.after.shakes, shakes.questions]).toEqual([["shake", "", ""], []]);
		expect(shakes.undone).toEqual(shakes.before);
	});

	test("an abrupt ending fades out, and what the Director can do is told by the app", async ({ page }) => {
		const ending = await say(page, "the ending feels abrupt", { clips: true, lengths: true, steps: [{ tool: "editor_set_transition", args: { op: "out", clips: ["three"], look: "fade" } }] });
		expect(ending.after.moves).toEqual(["", "", "exit opacity"]);
		expect(ending.undone).toEqual(ending.before);
		const can = await say(page, "What can you do?", { clips: true });
		expect([can.questions, can.after]).toEqual([[], can.before]);
		expect(can.reply).toContain("Cut the first 3 seconds");
	});

	test("music and sounds come from the library by what they are to sound like, and other music takes the place of the old", async ({ page }) => {
		const add = (args: Record<string, unknown>) => [{ tool: "editor_add_sound", args }];
		const whoosh = await say(page, "Put a whoosh between the clips", { clips: true, steps: add({ effect: "whoosh" }) });
		expect([whoosh.after.sounds, whoosh.questions]).toEqual([["Fast Whoosh.wav@3.75-4.25 1", "Fast Whoosh.wav@7.75-8.25 1"], ["director", "director"]]);
		const other = await say(page, "Replace the music with something calmer", { clips: true, sound: "music", steps: add({ music: "calm" }) });
		expect(other.before.sounds).toHaveLength(1);
		expect(other.after.sounds).toEqual(["Peaceful Mind.wav@0-12 1"]);
		const last = await say(page, "Add quiet music on the last clip that fades out", { clips: true, sound: true, steps: add({ music: "upbeat", in: 0, out: 1 }) });
		expect(last.after.sounds).toEqual(["Let's Go.wav@8-12 0.3"]);
		// Both songs played after one undo.
		for (const run of [whoosh, other, last]) expect([run.undone, run.redone]).toEqual([run.before, run.after]);
		const none = await say(page, "Add applause at the end", { clips: true });
		expect([none.after, none.waiting, none.questions]).toEqual([none.before, true, []]);
		expect(none.reply).toContain("no such sound");
	});

	test("a question is answered from the app's own help, or from the video", async ({ page }) => {
		const how = await say(page, "How do I add captions to my video?", { notes: NOTES, help: "- Captions → Caption Button: generates them" });
		expect(how.questions).toEqual(["director"]);
		expect(how.texts[0]).toContain("Caption Button: generates them");
		expect(how.texts[0]).not.toMatch(/TIMELINE|BRAND/);
		const long = await say(page, "How long is my video?", { notes: NOTES, help: "- Auto-Clip Long Videos" });
		expect(long.texts[0]).toContain('"duration":12');
		expect(long.texts[0]).not.toMatch(/Auto-Clip|BRAND/);
		const colour = await say(page, "What color is the title?", { notes: NOTES });
		// The timeline has the very colour: no picture model looks for it.
		expect(colour.questions).toEqual(["director"]);
		expect(colour.texts[0]).toContain("text-1: colour #ffffff, font Inter, 48 pixels, in the middle of the picture");
		expect(sent).toEqual([]);
		const queue = await say(page, "What is waiting in my review queue?", { notes: NOTES });
		expect(sent.map(({ tool }) => tool)).toEqual(["queue_list"]);
		expect(queue.questions).toEqual(["director"]);
		expect(queue.texts[0]).toContain('- 1 waiting for review: "Opening day"');
		for (const run of [how, long, colour, queue]) expect(run.after).toEqual(run.before);
	});
});
