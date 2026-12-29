import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * From review to posted: Post now in the review window and in Publish → Approved.
 *
 * A person approved a video, it vanished from To review, and nothing said that it would not go out by
 * itself or how to post it (2026-12-29). The server is played here; test/approved-list.test.ts has the rules.
 */

type Row = Record<string, unknown> & { id: string; status: string };
const NEXT = "2099-01-05T15:00:00.000Z";
const ACCOUNTS = [
	{ id: "yt", platform: "youtube", display_name: "Main channel", avatar_url: null, account_type: null },
	{ id: "tt", platform: "tiktok", display_name: "Shorts", avatar_url: null, account_type: null },
];
const row = (id: string, rest: Partial<Row> = {}): Row => ({
	id,
	status: "reviewing",
	pipeline_id: "p1",
	source_video_url: "",
	trimmed_video_url: null,
	template_id: null,
	start_sec: 0,
	end_sec: 8,
	clip_title: `Rain ${id}`,
	suggested_platform: "youtube",
	social_meta: { platforms: [{ platform: "all", title: `Rain ${id}`, description: "It rains.", tags: [] }], reframe_ratio: "9:16" },
	selected_account_ids: ["yt"],
	scheduled_for: null,
	post_result: null,
	error: null,
	updated_at: new Date().toISOString(),
	...rest,
});

let bundle: SpecBundle;
let css: string;
// The times on screen are the browser's own.
test.use({ timezoneId: "UTC" });

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "post-from-review-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specResolve(),
		banner: { js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };" },
		loader: { ".css": "text" },
		logLevel: "silent",
		...specBundleOutput("post-from-review"),
	});
	bundle = specBundle(result.outputFiles);
	const require = createRequire(import.meta.filename);
	const tailwindPath = require.resolve("@tailwindcss/postcss");
	const postcss = createRequire(tailwindPath)("postcss");
	const tailwind = require("@tailwindcss/postcss");
	const from = path.join(import.meta.dirname, "..", "..", "app", "globals.css");
	css = (await postcss([(tailwind.default ?? tailwind)()]).process(await readFile(from, "utf8"), { from })).css;
});

interface Site {
	rows: Row[];
	role: "owner" | "editor" | "viewer";
	/** The pipeline has posting times: approving gives the next one. */
	times: boolean;
	/** The accounts whose service refuses, with its words. */
	refuses: Record<string, string>;
	/** Holds an answer to Post now back until it resolves. */
	slow: Promise<void> | null;
	/** What was changed, in order. */
	did: string[];
}

/** The server: one pipeline's posts, changed and sent as the site does it. */
async function stage(page: Page, over: Partial<Site> = {}): Promise<Site> {
	const site: Site = { rows: [], role: "owner", times: false, refuses: {}, slow: null, did: [], ...over };
	page.setDefaultTimeout(10_000);
	await gotoHarness(page);
	await page.route(`${HARNESS_ORIGIN}/api/**`, async (route) => {
		const { pathname, searchParams } = new URL(route.request().url());
		const method = route.request().method();
		const body = method === "GET" || method === "DELETE" ? {} : (route.request().postDataJSON() as Partial<Row> & { autoSchedule?: boolean });
		const found = site.rows.find((r) => r.id === (body.id ?? searchParams.get("id")));
		const reply = (json: unknown, status = 200) => route.fulfill({ json, status });
		if (pathname === "/api/social-connections") return reply({ connections: ACCOUNTS });
		if (pathname === "/api/pipeline-configs") return reply({ configs: [{ id: "p1", generation_settings: {}, ...(site.role === "owner" ? {} : { shared_role: site.role }) }] });
		if (pathname === "/api/pipeline-queue/approved") {
			return reply({ items: site.rows.filter((r) => ["approved", "scheduled", "posting", "failed"].includes(r.status)), role: site.role, hasPostingTimes: site.times });
		}
		if (pathname === "/api/pipeline-queue/posted") return reply({ items: site.rows.filter((r) => r.status === "posted") });
		if (pathname === "/api/pipeline-queue/post" && found) {
			site.did.push(`post ${found.id}`);
			found.status = "posting";
			await site.slow;
			const results = (found.selected_account_ids as string[]).map((accountId) => ({ accountId, ok: !site.refuses[accountId], ...(site.refuses[accountId] ? { error: site.refuses[accountId] } : {}) }));
			const ok = results.every((r) => r.ok);
			Object.assign(found, { status: ok ? "posted" : "failed", post_result: { results }, error: ok ? null : "refused" });
			return reply({ ok, status: found.status, results });
		}
		if (pathname === "/api/pipeline-queue" && found) {
			if (method === "GET") return reply({ items: [found] });
			if (method === "DELETE") {
				site.did.push(`delete ${found.id}`);
				site.rows = site.rows.filter((r) => r !== found);
				return reply({ ok: true });
			}
			const { autoSchedule, ...change } = body;
			Object.assign(found, change);
			if (change.status === "approved" && autoSchedule !== false && site.times) Object.assign(found, { status: "scheduled", scheduled_for: NEXT });
			site.did.push(`${change.status ?? "text"} ${found.id}`);
			return reply({ item: found });
		}
		return reply({}, 404);
	});
	// A colour is measured, and photographed, once it has arrived.
	await page.addStyleTag({ content: `${css}\n*, *::before, *::after { transition: none !important; }` });
	await addSpecBundle(page, bundle);
	return site;
}
const review = (page: Page, item: Row, theme?: "light" | "dark") => page.evaluate(([i, t]) => window.__post.review(i, t as "light" | undefined), [item, theme] as const);
const publish = (page: Page, theme?: "light" | "dark") => page.evaluate((t) => window.__post.publish("p1", t as "light" | undefined), theme);
const said = (page: Page) => page.evaluate(() => window.__post.said);
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const state = (page: Page) => page.locator("[data-post-state]");
const inList = (page: Page, id: string) => page.locator(`[data-approved-post="${id}"]`);

/** Nothing axe finds in these parts, and a picture of them. */
async function reads(page: Page, shot: string): Promise<void> {
	if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${shot}.png` });
	const { violations } = await new AxeBuilder({ page }).include("[data-review-actions], [data-approved-post], [data-past-posts]").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
	expect(violations.map((v) => `${v.id}: ${v.nodes[0].html}`)).toEqual([]);
}

test("Approve says that nothing goes out by itself, and Post now asks, sends and says where it went", async ({ page }) => {
	const site = await stage(page, { rows: [row("a")] });
	await review(page, site.rows[0]);
	await expect(button(page, "Post now")).toBeVisible();
	await button(page, "Approve").click();
	await expect(state(page)).toContainText("Approved. It has no time yet, so it will not go out by itself.");
	await expect(button(page, "Approve")).toHaveCount(0);
	expect(site.did).toEqual(["approved a"]);

	await button(page, "Post now").click();
	await expect(page.getByText("Post now to Main channel (YouTube)?")).toBeVisible();
	await expect(button(page, "Cancel")).toBeFocused();
	await button(page, "Cancel").click();
	// A double-click asks once and answers nothing.
	await button(page, "Post now").dblclick();
	await expect(page.getByText("Post now to Main channel (YouTube)?")).toBeVisible();
	await button(page, "Cancel").click();
	expect(site.did).toEqual(["approved a"]);

	let answer = () => {};
	site.slow = new Promise((resolve) => {
		answer = resolve;
	});
	await button(page, "Post now").click();
	await button(page, "Post now").click();
	await expect(button(page, "Posting…")).toBeDisabled();
	answer();
	await expect(state(page)).toContainText("Sent to Main channel (YouTube). It can take a few minutes to show there. It is listed under Past posts.");
	expect(site.did).toEqual(["approved a", "post a"]);
	for (const gone of ["Post now", "Approve", "Delete", "Save text"]) await expect(button(page, gone)).toHaveCount(0);

	await button(page, "Past posts").click();
	expect(await said(page)).toEqual([JSON.stringify({ pipelineId: "p1", tab: "publish", publishPanel: "past" }), "closed"]);
});

test("Post now goes out from review without an Approve before it, with the text the card shows", async ({ page }) => {
	const site = await stage(page, { rows: [row("a")], times: true });
	await review(page, site.rows[0]);
	await page.getByLabel("Caption", { exact: true }).fill("Rain on a tin roof.");
	await button(page, "Post now").click();
	await button(page, "Post now").click();
	await expect(state(page)).toContainText("Sent to Main channel (YouTube).");
	// Approved without taking a posting time, then sent.
	expect(site.did).toEqual(["approved a", "post a"]);
	expect(site.rows[0].scheduled_for).toBeNull();
	expect((site.rows[0].social_meta as { copy: { general: { caption: string } } }).copy.general.caption).toBe("Rain on a tin roof.");
});

test("an account that did not take it says why, and the next try goes to that one", async ({ page }) => {
	const site = await stage(page, { rows: [row("a", { status: "approved", selected_account_ids: ["yt", "tt"] })], refuses: { tt: "TikTok wants you to sign in again." } });
	await review(page, site.rows[0]);
	await button(page, "Post now").click();
	await expect(page.getByText("Post now to Main channel (YouTube) and Shorts (TikTok)?")).toBeVisible();
	await button(page, "Post now").click();
	await expect(state(page)).toContainText("It went out to Main channel (YouTube), but not to the others.");
	await expect(state(page)).toContainText("Shorts (TikTok): TikTok wants you to sign in again.");

	site.refuses = {};
	await button(page, "Post now").click();
	await button(page, "Post now").click();
	await expect(state(page)).toContainText("Sent to Main channel (YouTube) and Shorts (TikTok).");
});

test("where the pipeline has posting times, Approve says when it goes out, and the time can be changed", async ({ page }) => {
	const site = await stage(page, { rows: [row("a")], times: true });
	await review(page, site.rows[0]);
	await button(page, "Approve").click();
	await expect(state(page)).toContainText(/Approved\. It goes out Mon, Jan 5, .*3:00/);
	await button(page, "Change time").click();
	await page.getByLabel("Pick a time").fill("2099-02-01T09:30");
	await button(page, "Schedule post").click();
	await expect(state(page)).toContainText(/It goes out Sun, Feb 1, .*9:30/);
	expect(site.did).toEqual(["approved a", "approved a", "scheduled a"]);

	// Its text can still be changed; the time stays.
	await page.getByLabel("Caption", { exact: true }).fill("Ten seconds of rain.");
	await button(page, "Save text").click();
	await expect(page.getByRole("status").filter({ hasText: /^Saved\.$/ })).toBeVisible();
	await expect(state(page)).toContainText("It goes out Sun, Feb 1");
});

test("deleting an approved post is asked first", async ({ page }) => {
	const site = await stage(page, { rows: [row("a", { status: "approved" })] });
	await review(page, site.rows[0]);
	const question = page.getByRole("dialog").or(page.getByRole("alertdialog"));
	await button(page, "Delete").click();
	await expect(question).toContainText("Delete this post? It leaves the queue for good.");
	await question.getByRole("button", { name: "Cancel" }).click();
	expect(site.did).toEqual([]);
	await button(page, "Delete").click();
	await question.getByRole("button", { name: "Delete" }).click();
	await expect.poll(() => site.did).toEqual(["delete a"]);
	await expect.poll(() => said(page)).toEqual(["closed"]);
});

test("someone invited to a pipeline approves and picks a time; only its owner posts now", async ({ page }) => {
	const site = await stage(page, { rows: [row("a")], role: "editor" });
	await review(page, site.rows[0]);
	await expect(button(page, "Approve")).toBeEnabled();
	await expect(button(page, "Post now")).toHaveCount(0);
	await button(page, "Approve").click();
	await expect(page.getByText("Only this pipeline's owner can post now.")).toBeVisible();
	await expect(button(page, "Pick a time")).toBeEnabled();
	await expect(button(page, "Post now")).toHaveCount(0);
});

test("a post that never finished posting says to look first; one that is being sent offers nothing", async ({ page }) => {
	const site = await stage(page, { rows: [row("a", { status: "posting", updated_at: "2026-01-01T00:00:00.000Z" }), row("b", { status: "posting" })] });
	await review(page, site.rows[0]);
	await expect(state(page)).toContainText("Look at the account first");
	await expect(button(page, "Pick a time")).toHaveCount(0);
	await button(page, "Post now").click();
	await button(page, "Post now").click();
	await expect(state(page)).toContainText("Sent to Main channel (YouTube).");
	expect(site.did).toEqual(["post a"]);
	await button(page, "Past posts").click();

	await review(page, site.rows[1]);
	await expect(state(page)).toContainText("Posting now.");
	await expect(button(page, "Post now")).toHaveCount(0);
	await expect(button(page, "Delete")).toHaveCount(0);
});

for (const theme of ["light", "dark"] as const) {
	test(`the buttons stay in view on a phone under a tall video (${theme})`, async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 667 });
		const site = await stage(page, { rows: [row("a", { trimmed_video_url: `${HARNESS_ORIGIN}/rain.mp4` })] });
		await review(page, site.rows[0], theme);
		await expect(button(page, "Approve")).toBeInViewport({ ratio: 1 });
		await expect(button(page, "Post now")).toBeInViewport({ ratio: 1 });
		await reads(page, `review-phone-${theme}`);
		await button(page, "Approve").click();
		await expect(state(page)).toBeInViewport({ ratio: 1 });
		await expect(button(page, "Pick a time")).toBeInViewport({ ratio: 1 });
		await reads(page, `approved-phone-${theme}`);
		await button(page, "Post now").click();
		await reads(page, `ask-phone-${theme}`);
		await button(page, "Post now").click();
		await expect(button(page, "Past posts")).toBeInViewport({ ratio: 1 });
		await reads(page, `sent-phone-${theme}`);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
	});

	test(`Approved lists what waits, what went wrong and what is coming, and posts from there (${theme})`, async ({ page }) => {
		const site = await stage(page, {
			rows: [
				row("timed", { status: "scheduled", scheduled_for: NEXT }),
				// Made for several shapes, a video is called by its row and shape until its post has a title.
				row("waits", { status: "approved", clip_title: "row 1 · 9:16", suggested_platform: "all" }),
				row("wrong", { status: "failed", selected_account_ids: ["yt", "tt"], post_result: { results: [{ accountId: "yt", ok: true }, { accountId: "tt", ok: false, error: "TikTok wants you to sign in again." }] } }),
				row("nobody", { status: "approved", selected_account_ids: [] }),
				row("old", { status: "posted", selected_account_ids: ["gone"], updated_at: "2026-01-02T08:00:00.000Z" }),
			],
		});
		await publish(page, theme);
		const header = page.getByRole("button", { name: /^Approved/ });
		await expect(header).toHaveText(/Approved\s*\(4\)\s*Did not go out/);
		await header.click();
		await expect(page.locator("[data-approved-post]")).toHaveCount(4);
		expect(await page.locator("[data-approved-post]").evaluateAll((all) => all.map((el) => el.getAttribute("data-approved-post")))).toEqual(["wrong", "waits", "nobody", "timed"]);
		await expect(page.getByText("This pipeline has no posting times, so an approved post waits here until you post it or pick a time.")).toBeVisible();
		await expect(inList(page, "wrong")).toContainText("Went out to Main channel (YouTube) only");
		await expect(inList(page, "wrong")).toContainText("Shorts (TikTok): TikTok wants you to sign in again.");
		await expect(inList(page, "waits")).toContainText("No time yet");
		await expect(inList(page, "nobody")).toContainText("No account chosen: it will not post");
		await expect(inList(page, "nobody").getByRole("button", { name: "Post now" })).toBeDisabled();
		await expect(inList(page, "timed")).toContainText("Mon, Jan 5");
		await reads(page, `approved-list-${theme}`);

		await inList(page, "waits").getByRole("button", { name: "Post now" }).click();
		await expect(inList(page, "waits")).toContainText("Post now to Main channel (YouTube)?");
		await reads(page, `approved-list-ask-${theme}`);
		await inList(page, "waits").getByRole("button", { name: "Post now" }).click();
		// It leaves this list for the one below, without a reload.
		await expect(inList(page, "waits")).toHaveCount(0);
		await expect(page.locator("[data-past-posts]")).toContainText("Rain waitsMain channel (YouTube)");
		// The account of that one is not connected any more.
		await expect(page.locator("[data-past-posts] > div").last()).toHaveText(/^Jan 2 8:00 AM\s*Rain old\s*0\s*0\s*0$/);
		await expect(page.locator("[data-past-posts]")).not.toContainText("row 1");
		await reads(page, `past-posts-${theme}`);

		await inList(page, "timed").getByRole("button", { name: "Change time" }).click();
		await page.getByLabel("Pick a time").fill("2099-02-01T09:30");
		await button(page, "Save").click();
		await expect(inList(page, "timed")).toContainText("Sun, Feb 1");
		await inList(page, "nobody").getByRole("button", { name: "Rain nobody" }).click();
		await button(page, "Posting times").click();
		expect(await said(page)).toEqual(["open nobody", "settings"]);
		expect(site.did).toEqual(["post waits", "scheduled timed"]);
	});
}

test("a refusal in Approved stays on the post with its reason, and a viewer can only read", async ({ page }) => {
	const site = await stage(page, { rows: [row("a", { status: "approved" })], refuses: { yt: "The daily limit of this channel is reached." } });
	await publish(page);
	await page.getByRole("button", { name: /^Approved/ }).click();
	await inList(page, "a").getByRole("button", { name: "Post now" }).click();
	await inList(page, "a").getByRole("button", { name: "Post now" }).click();
	await expect(inList(page, "a")).toContainText("Did not go out");
	await expect(inList(page, "a")).toContainText("Main channel (YouTube): The daily limit of this channel is reached.");

	site.role = "viewer";
	await page.evaluate(() => window.dispatchEvent(new Event("ae:upcoming-changed")));
	await expect(inList(page, "a").getByRole("button", { name: "Post now" })).toHaveCount(0);
	await expect(inList(page, "a").getByRole("button", { name: "Pick a time" })).toHaveCount(0);
	await expect(button(page, "Posting times")).toHaveCount(0);
});

test("Upcoming's Post now says which account refused and why", async ({ page }) => {
	const site = await stage(page, { rows: [row("a", { status: "approved" })], refuses: { yt: "The daily limit of this channel is reached." } });
	await page.evaluate((r) => window.__post.upcoming([{ ...r, pipelineName: "Rain", role: "owner" }]), site.rows[0]);
	await expect(page.getByText("Main channel", { exact: false }).first()).toBeVisible();
	await button(page, "Post now").click();
	await expect(page.getByText("It did not go out. Main channel (YouTube): The daily limit of this channel is reached.")).toBeVisible();
});
