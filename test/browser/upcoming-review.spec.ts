import path from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { build } from "esbuild";
import { type PostCopy, writeCopy } from "../../lib/posting/copy";
import { addSpecBundle, gotoHarness, HARNESS_ORIGIN, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * Upcoming → Accounts & copy: what a post goes out with, as a person sees and changes it.
 *
 * A post to an account set to Private went out public (2026-12-26), and the card is the
 * one place that says beforehand what will be posted. test/pipeline-post-settings.test.ts
 * has the rules; this opens the list with a pipeline's settings behind it, and reads what
 * the card shows and what it sends when it is saved.
 */

/** As /api/pipeline-configs answers: Publish keeps the cards, and the two older lists made from them. */
function pipeline(id: string, platform: string | null, account: string | null) {
	return {
		id,
		generation_settings: {
			publishingProfiles: [
				...(platform ? [{ id: `${id}-1`, scope: "platform", platform: "youtube", settings: { privacyLevel: platform } }] : []),
				...(account ? [{ id: `${id}-2`, scope: "account", platform: "youtube", accountId: "yt-1", settings: { privacyLevel: account } }] : []),
			],
			platformPublishingDefaults: platform ? { youtube: { privacyLevel: platform } } : {},
			defaultPublishingProfiles: account ? [{ accountId: "yt-1", accountName: "Main channel", platform: "youtube", settings: { privacyLevel: account } }] : [],
		},
	};
}
/** One with a tone, a brand, a claim strength and required text of its own. */
const STYLED = {
	id: "styled",
	generation_settings: {
		aiSettings: { tone: "casual" },
		publishingProfiles: [{ id: "styled-1", scope: "platform", platform: "youtube", aiCopy: { tone: "witty" } }],
		requiredText: { rules: [{ id: "r1", scopeMode: "platform", platform: "all", field: "description", position: "append", text: "Paid partnership" }] },
		brandGuide: { brandName: "Northwind" },
		agent: { claimStrength: 1 },
	},
};
const PIPELINES = [pipeline("private", "unlisted", "private"), pipeline("unlisted", "unlisted", null), STYLED];

const ACCOUNTS = ["yt-1", "yt-2"].map((id, i) => ({
	id,
	platform: "youtube",
	display_name: ["Main channel", "Second channel"][i],
	avatar_url: null,
	account_type: null,
}));

function post(id: string, pipelineId: string, socialMeta: Record<string, unknown>) {
	return {
		id,
		status: "scheduled",
		source_video_url: "",
		source_video_name: null,
		start_sec: 0,
		end_sec: 8,
		clip_title: `Post ${id}`,
		clip_reason: null,
		suggested_platform: "youtube",
		trimmed_video_url: null,
		template_id: null,
		social_meta: socialMeta,
		selected_account_ids: ["yt-1", "yt-2"],
		scheduled_for: "2027-01-05T15:00:00.000Z",
		pipeline_id: pipelineId,
		pipelineName: `Pipeline ${pipelineId}`,
		role: "owner",
	};
}
/** A post's text as it is stored. */
const written = (general: PostCopy["general"], rest: Partial<PostCopy> = {}) => writeCopy({}, { general, ...rest });

let bundle: SpecBundle;
/** The social_meta of each post saved, in order. */
let saved: Array<Record<string, unknown> & { copy: PostCopy }>;
/** Before the list of pipelines is answered: what a test puts in the way. */
let beforePipelines: () => Promise<void>;
/** Why the queue refuses the next change, else null. `anyway` goes through all the same. */
let refusal: { status: number; error?: string; code?: string; heldBy?: string } | null;
/** The deletes asked for that went through, by address. */
let deleted: string[];
/** What the account's own AI key was asked, in order. It answers when the test sets `keyWrites`. */
let asked: string[];
let keyWrites: string | null;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "upcoming-review-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specResolve(),
		banner: { js: "globalThis.process = globalThis.process || { env: { NODE_ENV: 'development' } };" },
		loader: { ".css": "text" },
		logLevel: "silent",
		...specBundleOutput("upcoming-review"),
	});
	bundle = specBundle(result.outputFiles);
});

test.beforeEach(async ({ page }) => {
	saved = [];
	beforePipelines = async () => {};
	refusal = null;
	deleted = [];
	asked = [];
	keyWrites = null;
	await gotoHarness(page);
	await page.route(`${HARNESS_ORIGIN}/api/**`, async (route) => {
		const { pathname, search, searchParams } = new URL(route.request().url());
		if (pathname === "/api/social-connections") return route.fulfill({ json: { connections: ACCOUNTS } });
		if (pathname === "/api/pipeline-configs") {
			await beforePipelines();
			return route.fulfill({ json: { configs: PIPELINES } });
		}
		if (pathname === "/api/pipeline-queue" && ["PATCH", "DELETE"].includes(route.request().method())) {
			if (refusal && !searchParams.has("anyway")) {
				const { status, ...why } = refusal;
				return route.fulfill({ status, json: why });
			}
			if (route.request().method() === "PATCH") saved.push(route.request().postDataJSON().social_meta);
			else deleted.push(search);
			return route.fulfill({ json: { ok: true } });
		}
		if (pathname === "/api/user/ai-keys" && keyWrites) {
			return route.fulfill({ json: { configured: true, providers: [{ provider: "anthropic" }], uses: { contentWriting: { provider: "anthropic", model: "test-model" } } } });
		}
		if (pathname === "/api/llm/own-key/complete" && keyWrites) {
			asked.push(route.request().postDataJSON().prompt);
			return route.fulfill({ json: { text: keyWrites } });
		}
		return route.fulfill({ status: 404, json: {} });
	});
	await addSpecBundle(page, bundle);
});

const show = (page: Page, posts: unknown[]) => page.evaluate((p) => window.__upcomingReview.mount(p), posts);
const row = (page: Page, id: string) => page.locator(`[data-upcoming-post="${id}"]`);
const openCard = (page: Page, id: string) => row(page, id).getByRole("button", { name: "Accounts & copy" }).click();
const tab = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(name) }).first();
const privacy = (page: Page) => page.getByLabel("Privacy", { exact: true });
const save = (page: Page) => page.getByRole("button", { name: "Save Updates" }).click();

test("the card shows what the pipeline says for each account, and saving copies none of it into the post", async ({ page }) => {
	await show(page, [post("a", "private", written({ title: "Rain", caption: "It rains." }))]);
	await openCard(page, "a");
	await expect(privacy(page)).toHaveValue("private");
	await tab(page, "Second channel").click();
	await expect(privacy(page)).toHaveValue("unlisted");

	// The settings of the day it is posted count, so the post keeps no copy of today's.
	await save(page);
	await expect.poll(() => saved.length).toBe(1);
	expect(JSON.stringify(saved[0])).not.toContain("privacyLevel");
});

test("a privacy changed on the post goes before the pipeline's, for every account of the platform", async ({ page }) => {
	await show(page, [post("a", "private", written({ title: "Rain", caption: "It rains." }))]);
	await openCard(page, "a");
	await expect(privacy(page)).toHaveValue("private");
	await privacy(page).selectOption("public");
	await tab(page, "Second channel").click();
	await expect(privacy(page)).toHaveValue("public");
	await page.getByRole("radio", { name: "This account" }).click();
	await privacy(page).selectOption("unlisted");
	await tab(page, "Main channel").click();
	await expect(privacy(page)).toHaveValue("public");

	await save(page);
	await expect.poll(() => saved.length).toBe(1);
	expect(saved[0].copy.platforms?.youtube?.settings).toEqual({ privacyLevel: "public" });
	expect(saved[0].copy.accounts?.["yt-2"]?.settings).toEqual({ privacyLevel: "unlisted" });
	expect(saved[0].copy.accounts?.["yt-1"]).toBeUndefined();
});

test("settings that arrive late are not shown on a card opened after they were asked for", async ({ page }) => {
	let release = () => {};
	const late = new Promise<void>((resolve) => {
		release = resolve;
	});
	let asked = 0;
	beforePipelines = async () => {
		if (asked++ === 0) await late;
	};
	const copy = written({ title: "Rain", caption: "It rains." });
	await show(page, [post("a", "private", copy), post("b", "unlisted", copy)]);
	await openCard(page, "a");
	await expect.poll(() => asked).toBe(1);
	await openCard(page, "b");
	await expect(row(page, "b").getByLabel("Privacy", { exact: true })).toHaveValue("unlisted");

	const answered = page.waitForResponse(/pipeline-configs/);
	release();
	await (await answered).finished();
	await page.waitForTimeout(100);
	await expect(privacy(page)).toHaveValue("unlisted");
});

test("text written with nothing to go on says so until a person writes it", async ({ page }) => {
	await show(page, [post("a", "unlisted", { ...written({ title: "Row 1", caption: "Watch this clip.", by: "ai" }), low_confidence: true })]);
	await openCard(page, "a");
	const note = page.locator("[data-weak-text]");
	await expect(note).toContainText("no usable speech");
	await page.getByLabel("Caption", { exact: true }).fill("Ten seconds of rain on a tin roof.");
	await expect(note).toHaveCount(0);

	await save(page);
	await expect.poll(() => saved.length).toBe(1);
	expect(saved[0].copy.general).toMatchObject({ caption: "Ten seconds of rain on a tin roof.", by: "person" });
});

test("a video whose clip was over before its place in the template says so on its card, with the way out", async ({ page }) => {
	const checked = (footageGaps: unknown) => ({ ...written({ title: "Rain", caption: "It rains." }), render_check: { timelineSec: 8, footageGaps } });
	await show(page, [post("a", "unlisted", checked([{ fromSec: 3, toSec: 6 }])), post("b", "unlisted", checked(undefined))]);
	const note = page.locator("[data-footage-gap]");
	await openCard(page, "a");
	await expect(note).toContainText("No footage at 3.0–6.0 s");
	await expect(note).toContainText("set “Length & position” to “Source”");
	await row(page, "a").getByRole("button", { name: "Close", exact: true }).click();
	await openCard(page, "b");
	await expect(page.getByLabel("Caption", { exact: true })).toHaveValue("It rains.");
	await expect(note).toHaveCount(0);
});

test("the platform's Title field shows and edits the title that is posted", async ({ page }) => {
	await show(page, [
		post("a", "unlisted", written({ title: "Rain", caption: "It rains." }, { platforms: { youtube: { title: "Rain on a tin roof" } } })),
	]);
	await openCard(page, "a");
	const title = page.getByLabel("Video Title", { exact: true });
	await expect(title).toHaveValue("Rain on a tin roof");
	await title.fill("Ten seconds of rain");

	await save(page);
	await expect.poll(() => saved.length).toBe(1);
	expect(saved[0].copy.platforms?.youtube?.title).toBe("Ten seconds of rain");
	expect(saved[0].copy.general.title).toBe("Rain");
	expect(saved[0].copy.general.caption).toBe("It rains.");
});

test("the preview plays a video from the person's own storage, whose address does not say what it is, and shows a picture as one", async ({ page }) => {
	const stored = `${HARNESS_ORIGIN}/api/own-files/3f2a`;
	const copy = written({ title: "Rain", caption: "It rains." });
	await show(page, [
		{ ...post("a", "unlisted", copy), trimmed_video_url: stored },
		{ ...post("b", "unlisted", { ...copy, post_kind: "image" }), trimmed_video_url: stored },
		{ ...post("c", "unlisted", copy), source_video_url: `${HARNESS_ORIGIN}/api/own-files/rain.png` },
	]);
	for (const [id, tag] of [["a", "VIDEO"], ["b", "IMG"], ["c", "IMG"]]) {
		await openCard(page, id);
		const media = row(page, id).locator(".object-contain.bg-black");
		await expect(media).toHaveCount(1);
		expect(await media.evaluate((el) => el.tagName), id).toBe(tag);
		await row(page, id).getByRole("button", { name: "Close", exact: true }).click();
	}
});

test("Regenerate with nothing to write from says so, and changes nothing", async ({ page }) => {
	await show(page, [{ ...post("a", "unlisted", written({})), clip_title: "row 1 · 9:16" }]);
	await openCard(page, "a");
	await page.getByRole("button", { name: /Regenerate YouTube AI Copy/ }).click();
	await expect(page.getByRole("status").filter({ hasText: "Write the text yourself" })).toBeVisible();
	await expect(page.getByLabel("Caption", { exact: true })).toHaveValue("");
});

test("an Approve or Reject that is refused says why and leaves the window open", async ({ page }) => {
	const gone = "This clip has already been posted, or is being posted right now, so nothing was changed.";
	await page.evaluate((item) => window.__upcomingReview.mountReview(item), { ...post("a", "unlisted", written({ title: "Rain", caption: "It rains." })), status: "reviewing" });
	const approve = page.getByRole("button", { name: "Approve", exact: true });
	refusal = { status: 409, error: gone };
	await approve.click();
	await expect(page.getByRole("alert")).toHaveText(gone);

	refusal = { status: 500 };
	await page.getByRole("button", { name: "Reject", exact: true }).click();
	await expect(page.getByRole("alert")).toHaveText("That did not go through. Try again.");
	await expect(approve).toBeVisible();

	refusal = null;
	await approve.click();
	await expect(approve).toHaveCount(0);
	expect(saved).toHaveLength(1);
});

test("Regenerate writes as the pipeline says: its tone for the platform, brand, claim strength and required text", async ({ page }) => {
	keyWrites = "Rain on a tin roof for ten seconds.";
	const clip = { ...written({ title: "Rain", caption: "It rains." }), transcript: "This is ten seconds of rain on a tin roof, and nothing else happens at all." };
	await show(page, [post("a", "styled", clip)]);
	await openCard(page, "a");
	const caption = page.getByLabel("Caption", { exact: true });
	await expect(caption).toHaveValue("It rains.");
	// The card asks with the settings it was given: they arrive a moment after it opens.
	await expect.poll(async () => {
		asked = [];
		await page.getByRole("button", { name: /Regenerate YouTube AI Copy/ }).click();
		await expect.poll(() => asked.length).toBeGreaterThan(0);
		await expect(page.getByRole("button", { name: /Regenerate YouTube AI Copy/ })).toBeEnabled();
		return asked.join("\n");
	}).toMatch(/Write in a witty tone[\s\S]*Brand: Northwind/);
	expect(asked.join("\n")).toContain("claim strength 1 of 5");
	await expect(caption).toHaveValue(/Rain on a tin roof for ten seconds\.[\s\S]*Paid partnership/);
});

const HELD = { status: 409, error: "The post could not be taken back.", code: "post_still_live", heldBy: "HighLevel" };

test("a scheduled post that cannot be taken back is not deleted without a second yes", async ({ page }) => {
	await show(page, [post("a", "unlisted", written({ title: "Rain", caption: "It rains." }))]);
	const buttonIn = (name: string) => row(page, "a").getByRole("button", { name, exact: true });
	refusal = HELD;
	await buttonIn("Delete").first().click();
	await buttonIn("Delete").last().click();
	const said = row(page, "a").getByRole("alert");
	await expect(said).toContainText("could not be taken back from HighLevel, so it may still go out");
	expect(deleted).toEqual([]);

	// Again, now that the service answers: an ordinary delete.
	refusal = null;
	await buttonIn("Try again").click();
	await expect.poll(() => deleted).toEqual(["?id=a"]);
	await expect(said).toHaveCount(0);

	refusal = HELD;
	await buttonIn("Delete").first().click();
	await buttonIn("Delete").last().click();
	await buttonIn("Delete anyway").click();
	await expect.poll(() => deleted).toEqual(["?id=a", "?id=a&anyway=1"]);
});

test("Reject asks before it removes a clip whose post is still out there", async ({ page }) => {
	await page.evaluate((item) => window.__upcomingReview.mountReview(item), { ...post("a", "unlisted", written({ title: "Rain", caption: "It rains." })), status: "reviewing" });
	const reject = page.getByRole("button", { name: "Reject", exact: true });
	refusal = HELD;
	await reject.click();
	const question = page.getByRole("dialog").or(page.getByRole("alertdialog"));
	await expect(question).toContainText("could not be taken back from HighLevel");
	await question.getByRole("button", { name: "Cancel" }).click();
	await expect(reject).toBeVisible();
	expect(deleted).toEqual([]);

	await reject.click();
	await question.getByRole("button", { name: "Delete" }).click();
	await expect(reject).toHaveCount(0);
	expect(deleted).toEqual(["?id=a&anyway=1"]);
});
