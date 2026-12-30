/**
 * Who may see and change what on a plan at /plan/<name>, through its real routes: an open plan by anyone,
 * one its maker keeps by the maker, a pipeline's by the pipeline's people, while everyone with the link
 * comments and answers. A link that is off and a password hide all of it, its videos included.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { LOCALES } from "../lib/i18n/locales";
import { PROMOTION_KIND, sanitizePageBlocks } from "../lib/pages/kinds";
import type { FakeTables } from "./helpers/fake-tables";
import { ask, CLIENT_PAGE, clipKey, EDITOR, ELSEWHERE, FAILED, MAKER, OPEN_PAGE, OTHER, OWN_PAGE, OWNER, PIPELINE, planWorld, POSTED, TEMPLATE, useSite, VIEWER, WAITING } from "./helpers/plan-world";

let db: FakeTables;
let restore: () => void;
beforeEach(() => {
	db = planWorld();
	restore = useSite(() => db, () => new Response("the file", { headers: { "content-type": "video/mp4" } }));
});
afterEach(() => restore());

const at = (planId: string) => ({ planId });
const plan = async (method: "GET" | "PUT" | "PATCH" | "DELETE", planId: string, viewer: string | null, body?: unknown, more = {}) => ask((await import("../app/api/plan/[planId]/route"))[method], method, at(planId), viewer, body, more);
const page = async (planId: string, body: unknown, viewer: string | null) => ask((await import("../app/api/plan/[planId]/page/route")).PUT, "PUT", at(planId), viewer, body);
const items = async (planId: string, body: unknown, viewer: string | null, more = {}) => ask((await import("../app/api/plan/[planId]/items/route")).POST, "POST", at(planId), viewer, body, more);
const links = async (method: "POST" | "DELETE", body: unknown, viewer: string | null, planId = "jane-homes") => ask((await import("../app/api/plan/[planId]/links/route"))[method], method, at(planId), viewer, body);
const unlock = async (password: unknown, more = {}) => ask((await import("../app/api/plan/[planId]/unlock/route")).POST, "POST", at("jane-homes"), null, { password }, more);
const video = async (queueId: string, viewer: string | null, more = {}) => ask((await import("../app/api/plan/[planId]/video/[queueId]/route")).GET, "GET", { planId: "jane-homes", queueId }, viewer, undefined, more);
const row = (id: string) => db.tables.pages.find((p) => p.id === id) as { blocks: unknown[]; data: Record<string, unknown>; status: string; created_by: string | null; pipeline_id: string | null };
const BLOCKS = [{ id: "a", type: "heading", props: { text: "Hello", sub: "" } }, { id: "b", type: "plan-platforms", props: {} }];

test("anyone lays out an open plan; one its maker keeps, only the maker and the site's owner", async () => {
	assert.equal((await page("spring-launch", { blocks: BLOCKS, before: null }, null)).status, 200);
	assert.deepEqual(row(OPEN_PAGE).blocks, sanitizePageBlocks(PROMOTION_KIND, BLOCKS));
	for (const [viewer, status] of [[null, 403], [OTHER, 403], [MAKER, 200]] as const) assert.equal((await page("own-plan", { blocks: BLOCKS, before: null }, viewer)).status, status);
	assert.equal((await page("own-plan", { blocks: null, before: row(OWN_PAGE).blocks }, OWNER)).status, 200);
	assert.deepEqual(row(OWN_PAGE).blocks, []);
	assert.equal((await page("nothing-here", { blocks: BLOCKS, before: null }, MAKER)).status, 404);
});

test("a pipeline's plan is changed by those who may change the pipeline, whoever made the page", async () => {
	for (const [viewer, status] of [[null, 403], [OTHER, 403], [VIEWER, 403], [MAKER, 200], [EDITOR, 200], [OWNER, 200]] as const) assert.equal((await plan("PATCH", "jane-homes", viewer, { title: "Jane" })).status, status, String(viewer));
	assert.deepEqual([(await plan("GET", "jane-homes", null)).body.isAdmin, (await plan("GET", "jane-homes", EDITOR)).body.isAdmin], [false, true]);
	// Its link, its password and its end are theirs alone: the site's owner may only take things down.
	for (const change of [{ on: false }, { password: "x" }]) assert.equal((await page("jane-homes", change, OWNER)).status, 403);
	// Whoever made it does not keep it from the pipeline's other people.
	assert.equal((await page("jane-homes", { locked: false }, EDITOR)).status, 200);
	assert.equal(row(CLIENT_PAGE).data.locked, true);
});

test("a link that is off opens for the pipeline's own people alone", async () => {
	assert.equal((await page("jane-homes", { on: false }, EDITOR)).status, 200);
	for (const [viewer, status] of [[null, 404], [OTHER, 404], [OWNER, 404], [VIEWER, 200], [MAKER, 200]] as const) assert.equal((await plan("GET", "jane-homes", viewer)).status, status, String(viewer));
	assert.equal((await video(WAITING, null)).status, 404);
	assert.equal((await items("jane-homes", { key: `video:${WAITING}`, status: "approved" }, null)).status, 404);
	assert.equal((await page("jane-homes", { on: true }, MAKER)).status, 200);
	assert.equal((await plan("GET", "jane-homes", null)).status, 200);
});

test("a password shows nothing until it is typed, is kept only as a hash, and a new one asks everybody again", async () => {
	const set = await page("jane-homes", { password: "  open sesame " }, MAKER);
	assert.deepEqual(set.body, { hasPassword: true });
	assert.ok(!JSON.stringify(db.tables.pages).includes("sesame"));
	for (const viewer of [null, OTHER]) {
		const shut = await plan("GET", "jane-homes", viewer);
		assert.deepEqual([shut.status, shut.body.password, Object.keys(shut.body).sort()], [401, true, ["error", "password"]]);
	}
	assert.equal((await video(WAITING, null)).status, 401);
	assert.equal((await plan("GET", "jane-homes", VIEWER)).status, 200);
	assert.equal((await unlock("wrong")).status, 403);
	const opened = await unlock("open sesame");
	const cookie = (opened.headers.get("set-cookie") ?? "").split(";")[0];
	assert.match(opened.headers.get("set-cookie") ?? "", new RegExp(`^ae_plan_${CLIENT_PAGE}=.*HttpOnly`, "i"));
	const seen = await plan("GET", "jane-homes", null, undefined, { cookie });
	assert.equal(seen.status, 200);
	assert.ok(!seen.text.includes(String(row(CLIENT_PAGE).data.password)));
	// It opens that page alone.
	await page("own-plan", { password: "mine" }, MAKER);
	assert.equal((await plan("GET", "own-plan", null, undefined, { cookie: cookie.replace(CLIENT_PAGE, OWN_PAGE) })).status, 401);
	await page("jane-homes", { password: "another" }, MAKER);
	assert.equal((await plan("GET", "jane-homes", null, undefined, { cookie })).status, 401);
	assert.deepEqual((await page("jane-homes", { password: "" }, MAKER)).body, { hasPassword: false });
	assert.equal((await plan("GET", "jane-homes", null)).status, 200);
});

test("a plan's own people move it to another address, and links with the old one go on leading to it", async () => {
	const named = async (viewer: string | null, name: unknown, planId = "jane-homes") => {
		const { status, body } = await page(planId, { name }, viewer);
		return [status, body.problem ?? body.name ?? null];
	};
	for (const viewer of [null, OTHER, VIEWER, OWNER]) assert.deepEqual(await named(viewer, "jane-2027"), [403, null], String(viewer));
	for (const name of ["ab", "Jane Homes", "0".repeat(32), "", 7, null]) assert.deepEqual(await named(EDITOR, name), [400, "name"], String(name));
	assert.deepEqual([await named(EDITOR, "theirs"), await named(EDITOR, "jane-homes")], [[409, "taken"], [200, "jane-homes"]]);
	assert.deepEqual(db.tables.plan_old_names, []);

	// What was said there, and who gave the password, stay with the page.
	await items("jane-homes", { key: `video:${WAITING}`, status: "approved", name: "Jane" }, null);
	const link = await links("POST", { url: "drive.example/a" }, OTHER);
	await page("jane-homes", { password: "open sesame" }, MAKER);
	const cookie = ((await unlock("open sesame")).headers.get("set-cookie") ?? "").split(";")[0];
	assert.deepEqual(await named(EDITOR, "jane-2027"), [200, "jane-2027"]);
	for (const planId of ["jane-homes", "jane-2027"]) {
		const seen = await plan("GET", planId, null, undefined, { cookie });
		assert.deepEqual([seen.status, (seen.body.plan as { id: string }).id, (await plan("GET", planId, null)).status], [200, "jane-2027", 401], planId);
	}
	assert.equal((await links("DELETE", { id: link.body.id }, EDITOR)).status, 204);
	assert.deepEqual(db.tables.page_entries.map((e) => e.page_key), ["jane-2027"]);
	// Changed through an address it had, it is still the same page.
	assert.equal((await page("jane-homes", { password: "" }, MAKER)).status, 200);
	assert.equal((await unlock("anything")).status, 200);

	// Nobody else can put a page where the links lead; the page itself may go back there.
	assert.deepEqual([(await plan("PUT", "jane-homes", OTHER, {})).body.created, await named(OTHER, "jane-homes", "theirs")], [false, [409, "taken"]]);
	assert.deepEqual(await named(MAKER, "jane-homes", "jane-2027"), [200, "jane-homes"]);
	assert.deepEqual(db.tables.plan_old_names, [{ name: "jane-2027", page_id: CLIENT_PAGE }]);
	// One without a pipeline is its maker's to move.
	assert.deepEqual([await named(OTHER, "mine-2027", "own-plan"), await named(MAKER, "mine-2027", "own-plan")], [[403, null], [200, "mine-2027"]]);
	assert.deepEqual([(await plan("GET", "own-plan", null)).status, (await plan("GET", "never-there", null)).status], [200, 404]);
});

test("a database that is not updated yet keeps no names a plan had, and its plans open as before", async () => {
	const { getPromotionPlan } = await import("../lib/pages/plan-store");
	const without = (error: { code: string; message: string }) => ({ ...db.client, from: (table: string) => (table === "plan_old_names" ? { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error }) }) }) } : db.client.from(table)) });
	const old = without({ code: "PGRST205", message: "Could not find the table 'public.plan_old_names' in the schema cache" });
	assert.deepEqual([(await getPromotionPlan(old, "jane-homes"))?.id, await getPromotionPlan(old, "nothing-here")], ["jane-homes", null]);
	await assert.rejects(getPromotionPlan(without({ code: "57014", message: "canceling statement due to statement timeout" }), "nothing-here"), /timeout/);
});

test("a password cannot be guessed at speed", async () => {
	await page("jane-homes", { password: "open sesame" }, MAKER);
	const tries = [];
	for (let i = 0; i < 12; i++) tries.push((await unlock(`guess ${i}`, { ip: "10.9.9.9" })).status);
	assert.deepEqual([tries.slice(0, 10).every((s) => s === 403), tries.at(-1)], [true, 429]);
	assert.equal((await unlock("open sesame", { ip: "10.9.9.9" })).status, 429);
});

test("with the link, people answer the pipeline's videos and clip ideas, and nothing else happens to them", async () => {
	const clip = await clipKey(db);
	const queue = structuredClone(db.tables.pipeline_queue);
	const said = await items("jane-homes", { key: `video:${WAITING}`, status: "approved", comment: "Love it", name: "Jane" }, null);
	assert.equal(said.status, 200);
	const { answer, comments } = said.body as { answer: { status: string; by: string }; comments: Array<{ by: string; text: string }> };
	assert.deepEqual([answer.status, answer.by, comments.map((c) => [c.by, c.text])], ["approved", "Jane", [["Jane", "Love it"]]]);
	// Signed in without a typed name: the account's own, never its address.
	assert.equal(((await items("jane-homes", { key: clip, status: "rejected" }, OTHER)).body as { answer: { by: string } }).answer.by, "Other");
	assert.equal(((await items("jane-homes", { key: clip, comment: "?" }, EDITOR)).body as { comments: Array<{ by: string }> }).comments[0].by, "Guest");
	assert.equal(((await items("jane-homes", { key: clip, status: "" }, null)).body as { answer: unknown }).answer, null);
	assert.deepEqual(db.tables.pipeline_queue, queue);
	assert.equal(db.tables.page_entries.filter((e) => e.entry_type === "item").length, 2);
	// Only what the page shows can be answered.
	for (const key of [`video:${FAILED}`, `video:${POSTED}`, `video:${ELSEWHERE}`, "video:x", "clip:nothing", ""]) assert.equal((await items("jane-homes", { key, status: "approved" }, null)).status, 404, key);
	assert.equal((await items("spring-launch", { key: `video:${WAITING}`, status: "approved" }, null)).status, 404);
	assert.equal((await items("jane-homes", { key: `video:${WAITING}`, status: "posted" }, null)).status, 400);
});

test("comments and links stop where the plan's people turn them off for others", async () => {
	await plan("PATCH", "jane-homes", MAKER, { visitors: { comments: false, contentRows: false } });
	const key = `video:${WAITING}`;
	assert.deepEqual([(await items("jane-homes", { key, comment: "Hi" }, null)).status, (await items("jane-homes", { key, status: "approved" }, null)).status, (await items("jane-homes", { key, comment: "Hi" }, EDITOR)).status], [403, 200, 200]);
	assert.deepEqual([(await links("POST", { url: "drive.example/a" }, null)).status, (await links("POST", { url: "drive.example/a" }, MAKER)).status], [403, 201]);
});

test("whose approval counts is its owner's to say: anyone's with the link, its pipeline's people's, or the owner's alone", async () => {
	const answer = async (viewer: string | null, planId = "jane-homes") => (await items(planId, { key: `video:${WAITING}`, status: "approved" }, viewer)).status;
	const may = async () => {
		const statuses = [];
		for (const viewer of [null, OTHER, OWNER, VIEWER, EDITOR, MAKER]) statuses.push(await answer(viewer));
		return statuses;
	};
	assert.deepEqual(await may(), [200, 200, 200, 200, 200, 200]);
	for (const viewer of [null, OTHER, OWNER, VIEWER, EDITOR]) assert.equal((await page("jane-homes", { approvers: "owner" }, viewer)).status, 403, String(viewer));
	assert.equal((await page("jane-homes", { approvers: "everyone" }, MAKER)).status, 400);
	assert.deepEqual((await page("jane-homes", { approvers: "pipeline" }, MAKER)).body, { approvers: "pipeline" });
	// The site's owner may take things down, and is still not one of the pipeline's people.
	assert.deepEqual(await may(), [403, 403, 403, 200, 200, 200]);
	// Nobody else takes an answer back, and everyone still comments.
	assert.equal((await items("jane-homes", { key: `video:${WAITING}`, status: "" }, null)).status, 403);
	const said = await items("jane-homes", { key: `video:${WAITING}`, comment: "Shorter", name: "Jane" }, null);
	assert.deepEqual([said.status, (said.body as { answer: { status: string } }).answer.status], [200, "approved"]);
	assert.equal((await page("jane-homes", { approvers: "owner" }, MAKER)).status, 200);
	assert.deepEqual(await may(), [403, 403, 403, 403, 403, 200]);
	// Without its pipeline the page is its maker's.
	row(CLIENT_PAGE).data.approvers = "pipeline";
	row(CLIENT_PAGE).pipeline_id = null;
	const { planAccess } = await import("../lib/pages/plan-access");
	const approves = async (viewer: string | null) => (await planAccess(db.client, "jane-homes", viewer))?.approve;
	assert.deepEqual([await approves(EDITOR), await approves(null), await approves(MAKER)], [false, false, true]);
	// Behind its password nobody approves.
	row(CLIENT_PAGE).data.approvers = "link";
	row(CLIENT_PAGE).data.password = "salt.hash";
	assert.equal(await approves(null), false);
});

test("a video plays for whoever may see the plan, while the page shows it", async () => {
	const played = await video(WAITING, null);
	assert.ok([200, 302].includes(played.status), String(played.status));
	for (const id of [ELSEWHERE, FAILED, POSTED, "x"]) assert.equal((await video(id, null)).status, 404, id);
	// A page without the block that shows videos has none to give; its own people still get them, to lay one out.
	await page("jane-homes", { blocks: BLOCKS, before: null }, MAKER);
	assert.deepEqual([(await video(WAITING, null)).status, (await video(WAITING, EDITOR)).status === 404], [404, false]);
});

test("people leave links: a web address and nothing else, taken away by who added it or the plan's people", async () => {
	for (const url of ["javascript:alert(1)", "ftp://x.example/a", "https://user:pass@x.example/", "not a link", "", 7]) assert.equal((await links("POST", { url }, null)).status, 400, String(url));
	const byOther = await links("POST", { url: "drive.example/footage", note: "Raw" }, OTHER);
	assert.deepEqual([byOther.body.url, byOther.body.note, byOther.body.by, byOther.body.mine], ["https://drive.example/footage", "Raw", "Other", true]);
	const byGuest = await links("POST", { url: "https://x.example/" }, null);
	assert.equal(byGuest.body.mine, false);
	assert.deepEqual([(await links("DELETE", { id: byOther.body.id }, null)).status, (await links("DELETE", { id: byGuest.body.id }, OTHER)).status], [403, 404]);
	assert.deepEqual([(await links("DELETE", { id: byOther.body.id }, OTHER)).status, (await links("DELETE", { id: byGuest.body.id }, EDITOR)).status], [204, 204]);
	assert.deepEqual(db.tables.page_entries, []);
});

test("a plan started without an account becomes its maker's with what their browser kept, and nobody else's", async () => {
	const made = await plan("PUT", "summer-launch", null, {});
	assert.deepEqual([made.status, made.body.created, typeof made.body.claim], [201, true, "string"]);
	const id = String(db.tables.pages.at(-1)?.id);
	// The claim is for that page alone, and useless to someone who is not signed in.
	assert.deepEqual([(await page("spring-launch", { claim: made.body.claim }, OTHER)).status, (await page("summer-launch", { claim: made.body.claim }, null)).status], [403, 403]);
	assert.equal((await page("summer-launch", { claim: made.body.claim }, OTHER)).status, 200);
	assert.equal(row(id).created_by, OTHER);
	assert.equal((await page("summer-launch", { claim: made.body.claim }, MAKER)).status, 403);
	// Signed in, it is theirs from the start; a name that is taken makes nothing.
	assert.equal((await plan("PUT", "autumn-launch", MAKER, {})).body.claim, null);
	assert.equal(db.tables.pages.at(-1)?.created_by, MAKER);
	assert.deepEqual([(await plan("PUT", "autumn-launch", OTHER, {})).body.created, (await plan("PUT", "0".repeat(32), MAKER, {})).status], [false, 400]);
	// A script is slowed down; a plan that is there already still opens for it.
	const more = async (name: string) => (await plan("PUT", name, null, {}, { ip: "10.9.9.9" })).status;
	for (let i = 0; i < 20; i++) assert.equal(await more(`many-${i}`), 201);
	assert.deepEqual([await more("one-more"), await more("many-1")], [429, 200]);
});

test("its own people delete a plan, and nobody else", async () => {
	for (const [viewer, status] of [[null, 403], [OTHER, 403], [VIEWER, 403], [OWNER, 403], [EDITOR, 204]] as const) assert.equal((await plan("DELETE", "jane-homes", viewer)).status, status, String(viewer));
	assert.equal(db.tables.pages.some((p) => p.id === CLIENT_PAGE), false);
	assert.ok(db.tables.pipeline_configs.some((p) => p.id === PIPELINE));
	assert.equal((await plan("DELETE", "spring-launch", OTHER)).status, 403);
});

test("the site's owner may leave laying plans out to people who are signed in", async () => {
	const { sanitizeKindSettings } = await import("../lib/pages/kind-settings");
	assert.equal(sanitizeKindSettings(PROMOTION_KIND, { layout: [], permissions: { visitors: { build: false } } }).permissions.visitors.build, false);
	assert.equal("build" in sanitizeKindSettings(PROMOTION_KIND, { layout: [], permissions: { visitors: {} } }).permissions.visitors, false);
});

test("a page changed by someone else meanwhile is not written over, whatever order its keys come back in", async () => {
	await page("spring-launch", { blocks: BLOCKS, before: null }, null);
	const stale = await page("spring-launch", { blocks: [BLOCKS[1]], before: null }, null);
	assert.deepEqual([stale.status, stale.body.conflict, row(OPEN_PAGE).blocks.length], [409, true, 2]);
	const turned = row(OPEN_PAGE).blocks.map((b) => Object.fromEntries(Object.entries(b as object).reverse()));
	assert.equal((await page("spring-launch", { blocks: [BLOCKS[1]], before: turned }, null)).status, 200);
});

test("a template is attached by its owner alone, and its edit shown to who can open it", async () => {
	for (const [viewer, status] of [[null, 401], [OTHER, 404], [MAKER, 200]] as const) assert.equal((await plan("PATCH", "spring-launch", viewer, { shotstack_template_id: TEMPLATE })).status, status, String(viewer));
	for (const viewer of [null, OTHER]) assert.ok(!(await plan("GET", "spring-launch", viewer)).text.includes("private"), String(viewer));
	assert.deepEqual((await plan("GET", "spring-launch", MAKER)).body.template, { id: TEMPLATE, name: "Reels", edit: { timeline: "private" } });
	// Someone else's change of the plan shows them no more of it.
	assert.ok(!(await plan("PATCH", "spring-launch", OTHER, { title: "Summer" })).text.includes("private"));
});

test("blocks are checked as every page's are", async () => {
	for (const bad of [[{ id: "a", type: "editor", props: {} }], [{ id: "a", type: "button", props: { label: "x", href: "javascript:alert(1)" } }], "no", [BLOCKS[0], BLOCKS[0]]]) {
		assert.equal((await page("spring-launch", { blocks: bad, before: null }, null)).status, 400, JSON.stringify(bad));
	}
	assert.deepEqual(row(OPEN_PAGE).blocks, []);
});

test("with the link, people answer a kept plan's posts and change nothing else", async () => {
	const post = "00000000-0000-4000-8000-0000000000f2";
	const entry = (id: string, entry_type: string, parent_id: string | null, block: Record<string, unknown>) => ({ id, page_kind: "promotion", page_id: OWN_PAGE, page_key: "own-plan", entry_type, parent_id, block, position: 0, status: "shown", author_user_id: null, author_name: "", created_at: "2026-12-29T00:00:00Z" });
	db.tables.page_entries = [entry("00000000-0000-4000-8000-0000000000f1", "platform", null, { name: "TikTok" }), entry(post, "content", "00000000-0000-4000-8000-0000000000f1", { is_post: true, title: "Tour" })];
	const { PATCH } = await import("../app/api/plan/[planId]/content/[contentId]/route");
	const content = async (body: unknown, viewer: string | null) => (await ask(PATCH, "PATCH", { planId: "own-plan", contentId: post }, viewer, body)).status;
	assert.equal(await content({ post_status: "approved" }, null), 200);
	assert.equal((db.tables.page_entries.find((e) => e.id === post)?.block as { post_status: string }).post_status, "approved");
	assert.deepEqual([await content({ title: "Mine now" }, OTHER), await content({ post_status: "rejected", title: "Mine now" }, null), await content({ title: "Better" }, MAKER)], [403, 403, 200]);
	// Where only its maker approves, whoever else may change a post does not.
	assert.equal((await page("own-plan", { approvers: "owner" }, MAKER)).status, 200);
	assert.deepEqual([await content({ post_status: "rejected" }, null), await content({ ad_status: "approved" }, OWNER), await content({ title: "Best" }, OWNER), await content({ post_status: "rejected" }, MAKER)], [403, 403, 200, 200]);
});

test("the plan page's words, and a name for every block it can hold, are there in every language", async () => {
	const { readFileSync } = await import("node:fs");
	const read = (locale: string, file: string) => JSON.parse(readFileSync(`lib/i18n/messages/${locale}/${file}.json`, "utf8"));
	const english = read("en", "publicPages").planClient;
	for (const locale of LOCALES) {
		for (const part of ["page", "link", "clips"]) for (const k of Object.keys(english[part])) assert.ok(read(locale, "publicPages").planClient[part][k], `${locale} planClient.${part}.${k}`);
		for (const type of PROMOTION_KIND.blockTypes) assert.ok(read(locale, "editorSettings").myPage.blocks[type]?._name, `${locale} block ${type}`);
	}
});
