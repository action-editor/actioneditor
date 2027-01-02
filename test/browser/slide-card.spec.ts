import path from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import type { SlidePlanItem } from "../../lib/template/components/slide-plan";
import { addSpecBundle, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";
import type { SlideCardHarness } from "./slide-card-entry";

/**
 * The plan of a slideshow, changed by hand on its card in the AI Director's panel: one more slide, and every word on the
 * slides typed there.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "slide-card-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specResolve(),
		banner: { js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };" },
		loader: { ".css": "text" },
		logLevel: "silent",
		...specBundleOutput("slide-card"),
	});
	bundle = specBundle(result.outputFiles);
});

type Draft = Record<string, unknown> & { slides: SlidePlanItem[] };

/** The account's server: it has the plan, and is sent every change of it and every tool the Director runs. */
interface Server {
	saved: Draft;
	/** "draft" as long as the plan is open. */
	status: string;
	tools: Array<{ tool: string; args: Draft }>;
	/** How often a plan was given a row of its own. */
	made: number;
	/** The account cannot be reached. */
	away: boolean;
	/** What a tool answers, where that is not "fine". */
	does: Record<string, (args: Record<string, unknown>) => unknown>;
	/** What Built In AI writes; without it there is none. */
	writes?: (prompt: string) => unknown;
	/** The pipeline of each question for the plans that are open, and how long the answer is on its way. */
	asked: Array<string | null>;
	slow: number;
}

const SLIDES: SlidePlanItem[] = [
	{ format: "title", title: "Our shop", lines: ["Since 1982"] },
	{ format: "bullets", title: "What we sell", lines: ["Bread", "Cake"], spoken: "Bread from four in the morning. And cake on weekends." },
	{ format: "cta", title: "Come by", lines: ["Open today"], spoken: "Come by today, we are open until six." },
];

/** A page of the app, with a plan of these slides left open in the pipeline the person works in. */
async function goto(page: Page, slides: SlidePlanItem[], more: Record<string, unknown> = {}): Promise<Server> {
	const server: Server = { saved: { name: "Our shop", narration: "explain", slides, ...more }, status: "draft", tools: [], made: 0, away: false, does: {}, asked: [], slow: 0 };
	await page.route("**/*", async (route) => {
		const request = route.request();
		const { pathname, searchParams } = new URL(request.url());
		if (request.isNavigationRequest()) return route.fulfill({ contentType: "text/html", body: '<!doctype html><meta charset="utf-8"><title>The app</title><body></body>' });
		if (pathname === "/api/ai-director-chats") {
			const chat = { id: "plan-1", status: server.status, title: "Storyboard: Our shop" };
			if (request.method() === "GET") {
				const state = { slideDraft: server.saved, transcript: "", history: [], title: "Our shop", targetSeconds: more.targetSeconds };
				if (searchParams.get("id")) return route.fulfill({ json: { chat: { ...chat, session_state: { storyboard: state } } } });
				if (searchParams.get("kind")) return route.fulfill({ json: { chats: [] } });
				server.asked.push(searchParams.get("pipelineId"));
				await new Promise((r) => setTimeout(r, server.slow));
				return route.fulfill({ json: { chats: [chat] } });
			}
			if (server.away) return route.abort("internetdisconnected");
			const sent = request.postDataJSON();
			// What is said in the chat is saved in a row of its own.
			if (sent.id !== chat.id && !sent.sessionState?.storyboard) return route.fulfill({ json: { chat: { id: "chat-1" } } });
			if (request.method() === "POST") server.made += 1;
			server.status = sent.status ?? (request.method() === "POST" ? "draft" : server.status);
			server.saved = sent.sessionState?.storyboard?.slideDraft ?? server.saved;
			return route.fulfill({ json: { chat } });
		}
		if (pathname === "/api/pipeline-configs") {
			const selectedFiles = ["oven.jpg", "counter.jpg"].map((name) => ({ name, fileId: name, provider: "Link", url: `https://cdn.test/${name}`, contentType: "image/jpeg" }));
			return route.fulfill({ json: { configs: [{ id: "pipe-1", name: "Our shop", source_kit: { selectedFiles } }] } });
		}
		if (pathname === "/api/mcp/invoke") {
			const { tool, args } = request.postDataJSON();
			server.tools.push({ tool, args });
			return route.fulfill({ json: { result: server.does[tool]?.(args) ?? { ok: true, committed: false, plan: "", pending: [] } } });
		}
		if (pathname === "/api/ai-director/ask" && request.method() === "POST" && server.writes) {
			const text = server.writes(request.postDataJSON().prompt);
			return route.fulfill({ json: { text: typeof text === "string" ? text : JSON.stringify(text) } });
		}
		return route.fulfill({ status: 404, json: { error: "Not in this test" } });
	});
	await page.goto(`${HARNESS_ORIGIN}/app/media`, { waitUntil: "domcontentloaded" });
	await addSpecBundle(page, bundle);
	await page.evaluate(() => localStorage.setItem("pipeline_active_account", "pipe-1"));
	await page.evaluate(() => (window as unknown as { __slideCard: SlideCardHarness }).__slideCard.show());
	return server;
}

/** The same with the panel open, which has the plan. */
async function start(page: Page, slides: SlidePlanItem[], more?: Record<string, unknown>): Promise<Server> {
	const server = await goto(page, slides, more);
	await panel(page).click();
	await expect(field(page, 1, "title")).toHaveValue(slides[0].title);
	return server;
}

/** The button that opens the panel, and closes it. */
const panel = (page: Page) => page.locator("[data-tour='help-launcher']");

/** The cursor behind the last letter of a field. */
const atEnd = (field: Locator) =>
	field.evaluate((el: HTMLInputElement) => {
		el.focus();
		el.setSelectionRange(el.value.length, el.value.length);
	});
const field = (page: Page, slide: number, name: string) => page.getByLabel(`Slide ${slide} ${name}`, { exact: true });
const format = (page: Page, slide: number, to: string) => field(page, slide, "format").selectOption({ label: to });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const titles = (page: Page) => page.getByLabel(/^Slide \d+ title$/).evaluateAll((all) => all.map((el) => (el as HTMLInputElement).value));
const EMPTY = "Write something on this slide, or remove it";

test("an open plan comes back when the panel is opened: it is asked for once, and again when the panel was closed too soon", async ({ page }) => {
	const server = await goto(page, SLIDES);
	server.slow = 400;
	await panel(page).click();
	await expect.poll(() => server.asked.length).toBe(1);
	await page.keyboard.press("Escape");
	await page.waitForTimeout(600);
	await panel(page).click();
	await expect(field(page, 1, "title")).toHaveValue("Our shop");
	expect(server.asked).toEqual(["pipe-1", "pipe-1"]);
});

test("a plan nobody wants a video of is put away: it is gone from the chat, and does not come back the next time", async ({ page }) => {
	const server = await start(page, SLIDES);
	await atEnd(field(page, 1, "title"));
	await page.keyboard.type(" and garden");
	await button(page, "Put away").click();
	await expect(page.getByText('I put the plan "Our shop" away. It will not come back by itself.')).toBeVisible();
	await expect(field(page, 1, "title")).toHaveCount(0);
	// The change made just before is not saved after that, which would open the plan again.
	await page.waitForTimeout(1_200);
	expect(server.status).toBe("saved");
	expect(server.made).toBe(0);

	// Pressed by mistake: it is there again with the change, and open again in the account.
	await button(page, "Bring it back").click();
	await expect(page.getByText('Your plan "Our shop" is back. Edit it or press Build.')).toBeVisible();
	await expect(field(page, 1, "title")).toHaveValue("Our shop and garden");
	await expect.poll(() => [server.status, server.saved.slides[0].title]).toEqual(["draft", "Our shop and garden"]);
	await button(page, "Undo").click();
	await expect(field(page, 1, "title")).toHaveValue("Our shop");
	await expect.poll(() => server.saved.slides[0].title).toBe("Our shop");
	expect(server.made).toBe(0);

	// The button goes with the next thing that is said, and with it the last way back to the plan.
	await button(page, "Put away").click();
	await expect(button(page, "Bring it back")).toBeVisible();
	await expect.poll(() => server.status).toBe("saved");
	await page.getByPlaceholder("Tell me what to make").fill("9:16 only");
	await page.keyboard.press("Enter");
	await expect(button(page, "Bring it back")).toHaveCount(0);
});

test("a plan is put away while the account cannot be reached: that is said, as it may come back", async ({ page }) => {
	const server = await start(page, SLIDES);
	server.away = true;
	await button(page, "Put away").click();
	await expect(page.getByText(/The plan "Our shop" is off this chat, but your account could not be reached/)).toBeVisible();
	server.away = false;
	await button(page, "Bring it back").click();
	await button(page, "Put away").click();
	await expect(page.getByText('I put the plan "Our shop" away.')).toBeVisible();
	await expect.poll(() => server.status).toBe("saved");
});

/** A slide that gets its picture from AI, and a server whose machines make it: `jobs` says how far each is. */
const OVEN: SlidePlanItem = { format: "full_image", title: "Our oven", lines: [], imageFrom: "ai", imagePrompt: "a brick oven" };
const makesPictures = (server: Server, jobs: Record<string, unknown>) => {
	let pictures = 0;
	Object.assign(server.does, {
		editor_generate_image: () => ({ status: "running", jobId: `picture-${++pictures}` }),
		slide_plan: ({ commit }: Record<string, unknown>) => ({ ok: true, committed: commit === true, groupId: "group-1", pending: [] }),
		generate_run: () => ({ status: "running", jobId: "render-1" }),
		mcp_job_status: ({ jobId }: Record<string, unknown>) => jobs[String(jobId)] ?? { status: "running" },
	});
};
const builds = (server: Server) => server.tools.filter(({ tool, args }) => tool === "slide_plan" && args.commit);
/** The chat asks after its jobs every eight seconds. */
const jobsAreAskedFor = async (page: Page, server: Server, jobId: string) => {
	const asked = () => server.tools.filter(({ tool, args }) => tool === "mcp_job_status" && args.jobId === jobId).length;
	const before = asked();
	await page.clock.runFor(8_500);
	await expect.poll(asked).toBeGreaterThan(before);
};
const say = async (page: Page, text: string) => {
	await page.getByPlaceholder("Tell me what to make").fill(text);
	await page.keyboard.press("Enter");
};

test("a picture that is ready after its plan was put away waits for the plan, and goes on its slide when that is brought back", async ({ page }) => {
	const server = await start(page, [...SLIDES, OVEN]);
	await page.clock.install();
	const jobs: Record<string, unknown> = {};
	makesPictures(server, jobs);
	await button(page, "Generate & build").click();
	await expect(page.getByText(/^Generating 1 AI shot\./)).toBeVisible();
	await button(page, "Put away").click();
	await expect(button(page, "Bring it back")).toBeVisible();

	// Another machine took the picture over, and has it done. The chat of a plan that is put away says nothing of it.
	Object.assign(jobs, { "picture-1": { status: "error", retryJobId: "picture-2" }, "picture-2": { status: "done", result: { imageUrl: "https://cdn.test/oven.png" } } });
	await jobsAreAskedFor(page, server, "picture-1");
	await jobsAreAskedFor(page, server, "picture-2");
	await page.clock.runFor(1_000);
	await expect(page.getByText(/picture/)).toHaveCount(0);
	expect(server.status).toBe("saved");

	await button(page, "Bring it back").click();
	await expect(page.getByText(/^Slide 4's picture is ready\./)).toBeVisible();
	await expect.poll(() => [server.status, server.saved.slides[3].mediaUrl]).toEqual(["draft", "https://cdn.test/oven.png"]);
	// Put away meanwhile, it is built when Build is pressed again and not by itself.
	await expect(button(page, "Build")).toBeEnabled();
	expect(builds(server)).toEqual([]);
});

test("whatever is asked while the pictures of a plan are made, the plan stays open, and is built once they are there", async ({ page }) => {
	const server = await start(page, [...SLIDES, OVEN, { ...OVEN, title: "Our counter", imagePrompt: "a counter with bread" }]);
	await page.clock.install();
	const jobs: Record<string, unknown> = {};
	makesPictures(server, jobs);
	server.does.media_search = () => ({ moments: [], results: [] });
	await button(page, "Generate & build").click();
	await expect(page.getByText(/^Generating 2 AI shots\..*Ask me anything else meanwhile/)).toBeVisible();

	// The picture of a slide that is taken off: nobody waits for it, and nothing is said of it.
	await button(page, "Remove slide").nth(4).click();
	jobs["picture-2"] = { status: "done", result: { imageUrl: "https://cdn.test/counter.png" } };
	await jobsAreAskedFor(page, server, "picture-2");
	await page.clock.runFor(1_000);
	await expect(field(page, 4, "title")).toHaveValue("Our oven");
	await expect(page.getByText("Not in this test")).toHaveCount(0);

	await say(page, "Find the shot with the coffee cup");
	await expect(page.getByText(/coffee cup/).last()).toBeVisible();
	await expect(field(page, 4, "title")).toHaveValue("Our oven");
	// Also where no answer comes.
	await say(page, "How do I post to TikTok?");
	await expect(page.getByText("Not in this test")).toBeVisible();
	await expect(field(page, 4, "title")).toHaveValue("Our oven");
	await page.clock.runFor(1_000);
	expect(server.status).toBe("draft");

	jobs["picture-1"] = { status: "done", result: { imageUrl: "https://cdn.test/oven.png" } };
	await jobsAreAskedFor(page, server, "picture-1");
	await expect(page.getByText(/Building it now/)).toBeVisible();
	expect(builds(server).map(({ args }) => args.slides.map(({ mediaUrl }) => mediaUrl))).toEqual([[undefined, undefined, undefined, "https://cdn.test/oven.png"]]);
	// Built, it is no plan any more.
	await expect(field(page, 1, "title")).toHaveCount(0);
	await expect.poll(() => server.status).toBe("saved");
});

test("a video that is done leaves the plan alone that somebody has begun meanwhile", async ({ page }) => {
	const server = await start(page, SLIDES);
	await page.clock.install();
	const jobs: Record<string, unknown> = {};
	makesPictures(server, jobs);
	await button(page, "Build").click();
	await expect(page.getByText(/Building it now/)).toBeVisible();

	server.does.media_search = () => ({ moments: [], results: [] });
	await say(page, "Find the shot with the coffee cup");
	await expect(page.getByText(/coffee cup/).last()).toBeVisible();
	server.writes = (prompt) =>
		prompt.includes("<- this slide")
			? { title: "Open every day", lines: ["From eight to six"], spoken: "We are open every day from eight to six.", visual: "" }
			: { title: "Opening hours", slides: [{ point: "Open every day" }, { point: "Closed on holidays" }] };
	await say(page, "Make a 10 second slideshow about our opening hours");
	await expect(field(page, 1, "title")).toHaveValue("Open every day");
	await field(page, 1, "title").fill("Open all week");

	server.does.queue_qc_render = ({ queueItemId }) => ({ status: "running", jobId: `check-${queueItemId}` });
	const videos = [["9:16", "item-1"], ["16:9", "item-2"]].map(([ratioId, queueItemId]) => ({ videoUrl: `https://cdn.test/${queueItemId}.mp4`, queueItemId, ratioId }));
	jobs["render-1"] = { status: "done", result: { videos } };
	await jobsAreAskedFor(page, server, "render-1");
	await expect(page.getByText(/^The video finished rendering\. Here are the 2 sizes\./)).toBeVisible();
	await expect(field(page, 1, "title")).toHaveValue("Open all week");
	jobs["check-item-1"] = { status: "done", result: { verdict: { pass: false, issues: ["a word is cut off"] }, queueItemId: "item-1" } };
	await jobsAreAskedFor(page, server, "check-item-1");
	await expect(page.getByText(/^The render did not pass its checks: a word is cut off\./)).toBeVisible();
	await expect(field(page, 1, "title")).toHaveValue("Open all week");
	await page.clock.runFor(1_000);
	await expect.poll(() => [server.status, server.saved.slides[0].title]).toEqual(["draft", "Open all week"]);

	// Put away, it can be brought back until the person says something: the video's check is not them.
	await button(page, "Put away").click();
	await expect(button(page, "Bring it back")).toBeVisible();
	jobs["check-item-2"] = { status: "done", result: { verdict: { pass: true }, queueItemId: "item-2" } };
	await jobsAreAskedFor(page, server, "check-item-2");
	await expect(page.getByText(/^The render passed its checks\./)).toBeVisible();
	await button(page, "Bring it back").click();
	await expect(button(page, "Bring it back")).toHaveCount(0);
	await expect(field(page, 1, "title")).toHaveValue("Open all week");

	await button(page, "Build").click();
	await expect.poll(() => builds(server).map(({ args }) => args.slides[0].title)).toEqual(["Our shop", "Open all week"]);
});

test("a plan that the Director's own model makes has its card too, and nothing of a plan in the chat before", async ({ page }) => {
	const server = await start(page, [OVEN, ...SLIDES]);
	makesPictures(server, {});
	await button(page, "Generate & build").click();
	await expect(button(page, "Generating…")).toBeVisible();
	await button(page, "New chat").click();
	await expect(field(page, 1, "title")).toHaveCount(0);

	const slides = [{ ...OVEN, title: "Our bread" }, SLIDES[2]];
	server.writes = (prompt) => (prompt.includes("slide_plan:") ? "Here is a plan. Shall I build it?" : `mcp_tool | tool=slide_plan | args=${JSON.stringify({ name: "Our bread", slides, commit: false })}`);
	await say(page, "Tell people about our bread");
	await expect(page.getByText("Here is a plan. Shall I build it?")).toBeVisible();
	expect(await titles(page)).toEqual(["Our bread", "Come by"]);
	await expect(button(page, "Generate & build")).toBeEnabled();
	await expect.poll(() => server.saved.name).toBe("Our bread");
	expect(server.status).toBe("draft");

	// Built by that model as well, it is no plan any more, though a picture for it is still being made.
	await button(page, "Generate & build").click();
	await expect(button(page, "Generating…")).toBeVisible();
	server.writes = (prompt) => (prompt.includes('"committed":true') ? "I am building it with what is there." : 'mcp_tool | tool=slide_plan | args={"commit":true}');
	await say(page, "Why wait for the picture? The bread can do without it");
	await expect(page.getByText("I am building it with what is there.")).toBeVisible();
	await expect(field(page, 1, "title")).toHaveCount(0);
	await expect.poll(() => server.status).toBe("saved");
});

test("one more slide: it is written at once, saved and built with the others, and read aloud where it has no script", async ({ page }) => {
	const server = await start(page, SLIDES, { targetSeconds: 18 });
	await button(page, "Add slide").click();
	await expect(field(page, 4, "title")).toBeFocused();
	expect(await titles(page)).toEqual(["Our shop", "What we sell", "Come by", ""]);
	await expect(page.getByText(EMPTY)).toBeVisible();
	await expect(button(page, "Build")).toBeDisabled();

	await page.keyboard.type("Where to park");
	await expect(page.getByText(EMPTY)).toHaveCount(0);
	await page.keyboard.press("Tab");
	await page.keyboard.type("Behind the house\nFree all day");
	await expect(field(page, 4, "title")).toHaveValue("Where to park");
	await expect(field(page, 4, "lines")).toHaveValue("Behind the house\nFree all day");
	await expect.poll(() => server.saved.slides[3]).toMatchObject({ format: "bullets", title: "Where to park", lines: ["Behind the house", "Free all day"] });

	await button(page, "Build").click();
	await expect.poll(() => server.tools.filter(({ args }) => args.commit).length).toBe(1);
	const built = server.tools.find(({ args }) => args.commit);
	expect(built?.tool).toBe("slide_plan");
	expect(built?.args.slides.map(({ title, spoken }) => [title, spoken])).toEqual([
		["Our shop", undefined],
		["What we sell", SLIDES[1].spoken],
		["Come by", SLIDES[2].spoken],
		["Where to park", "Where to park. Behind the house. Free all day"],
	]);
});

test("the words on a slide are typed as anywhere else: spaces, new lines and the place of the cursor stay", async ({ page }) => {
	const server = await start(page, SLIDES);
	await atEnd(field(page, 2, "title"));
	await page.keyboard.type(" every day");
	await expect(field(page, 2, "title")).toHaveValue("What we sell every day");
	await atEnd(field(page, 2, "lines"));
	await page.keyboard.type(" and pies\nCoffee to go");
	await expect(field(page, 2, "lines")).toHaveValue("Bread\nCake and pies\nCoffee to go");
	await field(page, 2, "spoken script").fill("");
	await page.keyboard.type("read on for what we bake ");
	await expect(field(page, 2, "spoken script")).toHaveValue("read on for what we bake ");
	await field(page, 3, "title").click();
	await expect(field(page, 2, "spoken script")).toHaveValue("read on for what we bake");
	await expect.poll(() => server.saved.slides[1]).toMatchObject({
		title: "What we sell every day",
		lines: ["Bread", "Cake and pies", "Coffee to go"],
		spoken: expect.stringMatching(/^read on for what we bake ?$/),
	});
	expect(server.status).toBe("draft");
});

test("a big number that has none yet keeps its place on the card, and holds only the build", async ({ page }) => {
	const server = await start(page, SLIDES);
	await format(page, 2, "Big number");
	expect(await titles(page)).toEqual(["Our shop", "What we sell", "Come by"]);
	await expect(page.getByText("This slide needs its number")).toBeVisible();
	await expect(button(page, "Build")).toBeDisabled();
	await field(page, 2, "number").click();
	await page.keyboard.type("40 kinds");
	await expect(page.getByText("This slide needs its number")).toHaveCount(0);
	await expect(button(page, "Build")).toBeEnabled();
	await expect.poll(() => server.saved.slides[1]).toMatchObject({ format: "stat", stat: "40 kinds", title: "What we sell" });
});

test("a slide that shows a picture gets one made by AI or a file, and none is made for one that shows none", async ({ page }) => {
	const server = await start(page, SLIDES);
	await button(page, "Add slide").click();
	await page.keyboard.type("Our oven");
	await format(page, 4, "Four lines and an image");
	await expect(page.getByText("AI picture · generates on Build")).toBeVisible();
	await field(page, 4, "picture prompt").click();
	await page.keyboard.type("a brick oven, glowing");
	await expect(button(page, "Generate & build")).toBeEnabled();
	await expect.poll(() => server.saved.slides[3]).toMatchObject({ imageFrom: "ai", imagePrompt: "a brick oven, glowing" });

	// A file instead. Pressed a second time it asks again, and is no step of its own for Undo.
	await button(page, "Use a file").click();
	await expect(button(page, "Build")).toBeDisabled();
	await button(page, "Use a file").click();
	await button(page, "Undo").click();
	await expect(page.getByText("AI picture · generates on Build")).toBeVisible();
	await button(page, "Use a file").click();
	await expect(button(page, "Build")).toBeDisabled();
	await format(page, 4, "Four lines of text");
	await expect(button(page, "Use a file")).toHaveCount(0);
	await expect(button(page, "Build")).toBeEnabled();
});

test("a plan holds twelve slides, and Undo takes the one that was added off again, with the seconds it was given", async ({ page }) => {
	const eleven = Array.from({ length: 11 }, (_, i): SlidePlanItem => ({ format: "bullets", title: `Reason ${i + 1}`, lines: [], spoken: "One more reason to come by." }));
	const server = await start(page, eleven);
	const length = page.getByText(/^\d+ slides · ~/);
	const before = await length.textContent();
	await button(page, "Add slide").click();
	await expect(length).toHaveText(/^12 slides · /);
	await expect(button(page, "A plan holds up to 12 slides")).toBeDisabled();
	// What is typed in one field is one step, however many letters it has.
	await page.keyboard.type("One reason more than there were");
	await field(page, 12, "lines").click();
	await page.keyboard.type("And the best of them all");
	for (const [title, lines] of [["One reason more than there were", ""], ["", ""]]) {
		await button(page, "Undo").click();
		await expect(field(page, 12, "title")).toHaveValue(title);
		await expect(field(page, 12, "lines")).toHaveValue(lines);
	}
	await button(page, "Undo").click();
	await expect(length).toHaveText(before ?? "");
	await expect(button(page, "Add slide")).toBeEnabled();
	await expect.poll(() => [server.saved.slides.length, server.saved.targetSeconds]).toEqual([11, undefined]);
});

test("a slide is moved on with the same key, as far as it goes", async ({ page }) => {
	await start(page, SLIDES);
	await button(page, "Add slide").click();
	await page.keyboard.type("Where to park");
	await page.getByRole("button", { name: "Move up" }).nth(3).focus();
	for (const order of [
		["Our shop", "What we sell", "Where to park", "Come by"],
		["Our shop", "Where to park", "What we sell", "Come by"],
		["Where to park", "Our shop", "What we sell", "Come by"],
		// It was the first, where nothing goes up: the other arrow takes it down again.
		["Our shop", "Where to park", "What we sell", "Come by"],
		["Our shop", "What we sell", "Where to park", "Come by"],
	]) {
		await page.keyboard.press("Enter");
		await expect.poll(() => titles(page)).toEqual(order);
	}
});

test("a file goes on the slide it was chosen for, also when one before it waits for a file", async ({ page }) => {
	const waiting = (title: string): SlidePlanItem => ({ format: "text_and_image", title, lines: [], imageFrom: "source", spoken: "Have a look." });
	const server = await start(page, [SLIDES[0], waiting("Our oven"), waiting("Our counter")]);
	// With any message the panel hears which files there are.
	await page.getByPlaceholder("Tell me what to make").fill("9:16 only");
	await page.keyboard.press("Enter");
	await expect(page.getByText(/^Shape: 9:16/)).toBeVisible();
	const pictures = () => server.saved.slides.map((slide) => slide.mediaUrl?.split("/").pop());
	for (const [which, name, then] of [
		[1, "counter.jpg", [undefined, undefined, "counter.jpg"]],
		[0, "oven.jpg", [undefined, "oven.jpg", "counter.jpg"]],
	] as const) {
		await button(page, "Use a file").nth(which).click();
		await page.getByRole("button", { name: new RegExp(`^${name}`) }).click();
		await expect.poll(pictures).toEqual(then);
	}
	await expect(button(page, "Build")).toBeEnabled();
});
