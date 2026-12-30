/**
 * A pipeline and its plan page: made or connected from either side by whoever may edit the pipeline, one
 * page a pipeline, never someone else's; what the page shows of the pipeline and no more; and the same
 * for an AI app (pipeline_plan_link).
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { pageSteerId } from "../lib/business/client-plan";
import { pipelinePlanLinkTools } from "../lib/mcp/tools/pipeline-plan-link";
import { ALL_PARTS, PIPELINE_BLOCKS, pipelineParts, withPipelineBlocks } from "../lib/pages/plan-items";
import { planPipeline } from "../lib/pages/plan-pipeline";
import { signClaim } from "../lib/pages/plan-passes";
import type { PageBlock } from "../lib/pages/types";
import type { FakeTables } from "./helpers/fake-tables";
import { ask, CLIENT_PAGE, clipKey, EDITOR, MAKER, OPEN_PAGE, OTHER, OTHERS_PAGE, OTHERS_PIPELINE, OWN_PAGE, PIPELINE, planWorld, POSTED, SCHEDULED, SECOND_PIPELINE, useSite, VIEWER, WAITING } from "./helpers/plan-world";

let db: FakeTables;
let restore: () => void;
beforeEach(() => {
	db = planWorld();
	restore = useSite(() => db);
});
afterEach(() => restore());

const link = async (method: "GET" | "POST" | "DELETE", viewer: string | null, given: Record<string, unknown>) => {
	const route = await import("../app/api/pipeline-plan/route");
	return ask(route[method], method, {}, viewer, method === "GET" ? undefined : given, method === "GET" ? { query: `?pipelineId=${given.pipelineId}` } : {});
};
const page = (id: string) => db.tables.pages.find((p) => p.id === id) as { pipeline_id: string | null; created_by: string | null; data: Record<string, unknown> };

test("a pipeline without a page gets one: its people's alone, with the accounts it posts to", async () => {
	const none = await link("GET", MAKER, { pipelineId: SECOND_PIPELINE });
	assert.deepEqual([none.body.plan, (none.body.free as Array<{ id: string }>).map((p) => p.id)], [null, ["own-plan"]]);
	db.tables.pages = db.tables.pages.filter((p) => p.id !== CLIENT_PAGE);
	for (const [viewer, status] of [[null, 401], [OTHER, 404], [VIEWER, 403]] as const) assert.equal((await link("POST", viewer, { pipelineId: PIPELINE, plan: "jane-2027" })).status, status);
	const made = await link("POST", EDITOR, { pipelineId: PIPELINE, plan: "jane-2027" });
	assert.deepEqual([made.status, (made.body.plan as { name: string; title: string; on: boolean }).name, (made.body.plan as { title: string }).title], [200, "jane-2027", "Jane Homes"]);
	const row = db.tables.pages.find((p) => p.slug === "jane-2027") as { id: string; created_by: string; data: Record<string, unknown> };
	assert.deepEqual([row.created_by, row.data.locked, row.data.client], [EDITOR, true, true]);
	assert.deepEqual(db.tables.plan_research.map((r) => [r.page_id, (r.accounts as Array<{ handle: string }>).map((a) => a.handle)]), [[row.id, ["janehomes"]]]);
});

test("a plan that is there already is connected by whoever made it, once, and to one pipeline", async () => {
	const says = async (viewer: string, pipelineId: string, plan: unknown, claim?: unknown) => {
		const { status, body } = await link("POST", viewer, { pipelineId, plan, claim });
		return [status, body.problem ?? null];
	};
	assert.deepEqual(await says(MAKER, SECOND_PIPELINE, "theirs"), [409, "taken"]);
	assert.deepEqual(await says(MAKER, SECOND_PIPELINE, "spring-launch"), [409, "taken"]);
	assert.deepEqual(await says(MAKER, SECOND_PIPELINE, "jane-homes"), [409, "elsewhere"]);
	assert.deepEqual(await says(MAKER, PIPELINE, "own-plan"), [409, "pipeline"]);
	assert.deepEqual(await says(MAKER, PIPELINE, "jane-homes"), [200, null]);
	for (const name of ["a", "Has Spaces", "0".repeat(32), 7]) assert.deepEqual(await says(MAKER, SECOND_PIPELINE, name), [400, "name"], String(name));
	assert.deepEqual(await says(MAKER, SECOND_PIPELINE, "own-plan"), [200, null]);
	assert.deepEqual([page(OWN_PAGE).pipeline_id, page(OWN_PAGE).data.client], [SECOND_PIPELINE, undefined]);
	// Started in a browser before its maker had an account: what the browser kept says so.
	assert.deepEqual(await says(OTHER, OTHERS_PIPELINE, "spring-launch", signClaim(OTHERS_PAGE)), [409, "taken"]);
	assert.deepEqual(await says(OTHER, OTHERS_PIPELINE, "spring-launch", signClaim(OPEN_PAGE)), [200, null]);
	assert.deepEqual([page(OPEN_PAGE).pipeline_id, page(OPEN_PAGE).created_by, page(OPEN_PAGE).data.locked], [OTHERS_PIPELINE, OTHER, true]);
});

test("a pipeline is made from a plan, steered by its research once there is some", async () => {
	for (const [viewer, plan] of [[OTHER, "own-plan"], [MAKER, "jane-homes"], [MAKER, "nothing-here"]] as const) assert.equal((await link("POST", viewer, { plan, newPipeline: true })).status, 409);
	const plain = await link("POST", MAKER, { plan: "own-plan", newPipeline: true });
	const made = db.tables.pipeline_configs.at(-1) as { id: string; user_id: string; name: string; sort_order: number; generation_settings: unknown };
	assert.deepEqual([plain.status, plain.body.pipelineId, made.user_id, made.name, made.sort_order, made.generation_settings], [201, made.id, MAKER, "own-plan", 2, {}]);
	assert.equal(page(OWN_PAGE).pipeline_id, made.id);
	db.tables.plan_research = [{ page_id: OTHERS_PAGE, made_at: "2026-12-28T00:00:00Z", report: {}, accounts: [], goals: [] }];
	assert.equal((await link("POST", OTHER, { plan: "theirs", newPipeline: true })).status, 201);
	assert.deepEqual(db.tables.pipeline_configs.at(-1)?.generation_settings, { agent: { steerList: { where: "account", listId: pageSteerId(OTHERS_PAGE) } } });
});

test("parted from its pipeline, a page stays its maker's with all that was said on it", async () => {
	const { POST } = await import("../app/api/plan/[planId]/items/route");
	await ask(POST, "POST", { planId: "jane-homes" }, null, { key: `video:${WAITING}`, status: "approved", name: "Jane" });
	assert.equal((await link("DELETE", VIEWER, { pipelineId: PIPELINE })).status, 403);
	const parted = await link("DELETE", EDITOR, { pipelineId: PIPELINE });
	assert.deepEqual([parted.status, parted.body.plan, page(CLIENT_PAGE).pipeline_id, page(CLIENT_PAGE).created_by, page(CLIENT_PAGE).data.locked], [200, null, null, MAKER, true]);
	assert.equal(db.tables.page_entries.length, 1);
	const { planAccess } = await import("../lib/pages/plan-access");
	assert.deepEqual([(await planAccess(db.client, "jane-homes", MAKER))?.edit, (await planAccess(db.client, "jane-homes", EDITOR))?.edit], [true, false]);
	assert.equal(await planPipeline(db.client, { id: CLIENT_PAGE, pipelineId: null }, "jane-homes"), null);
});

test("the page shows what waits, what is planned and what was posted, and not what failed or who runs it", async () => {
	const shown = await planPipeline(db.client, { id: CLIENT_PAGE, pipelineId: PIPELINE }, "jane-homes", ALL_PARTS);
	assert.ok(shown);
	assert.deepEqual(shown.items.map((i) => [i.kind, i.title, i.at]), [["video", "Three things buyers miss", "2027-01-04T15:00:00Z"], ["video", "Tour of the kitchen", null], ["clip", "Price per square foot", null]]);
	assert.deepEqual(shown.dates.map((d) => [d.id, d.posted, d.places[0].url]), [[SCHEDULED, false, ""], [POSTED, true, "https://www.instagram.com/p/1"]]);
	assert.deepEqual(shown.accounts, [{ platform: "instagram", name: "janehomes", avatarUrl: "", profileUrl: "https://www.instagram.com/janehomes" }]);
	const all = JSON.stringify(shown);
	for (const inside of [MAKER, PIPELINE, "maker@", "files.example", "Failed one", "Of another pipeline"]) assert.ok(!all.includes(inside), inside);
});

test("only the parts a page's blocks show are read for it", () => {
	const block = (type: string, props = {}, hidden = false): PageBlock => ({ id: type, type, props, ...(hidden ? { hidden } : {}) });
	assert.deepEqual(pipelineParts(null), { videos: true, ideas: true, dates: true, accounts: false, sources: false, logo: false, links: true, numbers: true });
	assert.deepEqual(pipelineParts([block("text"), block("plan-calendar", {}, true)]), { videos: false, ideas: false, dates: false, accounts: false, sources: false, logo: false, links: false, numbers: false });
	assert.deepEqual(pipelineParts([block("plan-videos", { show: "ideas" }), block("plan-letter", { logo: "pipeline" })]), { videos: false, ideas: true, dates: false, accounts: false, sources: false, logo: true, links: false, numbers: false });
	const added = [block("plan-videos"), block("plan-calendar")];
	assert.deepEqual(withPipelineBlocks([block("hero"), block("packages")], added).map((b) => b.type), ["hero", "plan-videos", "plan-calendar", "packages"]);
	for (const type of PIPELINE_BLOCKS) assert.deepEqual(withPipelineBlocks([block(type)], added).map((b) => b.type), [type]);
});

test("what is said reaches the review list and the pipeline's box, the last said first", async () => {
	const { POST } = await import("../app/api/plan/[planId]/items/route");
	const say = (key: string, body: object) => ask(POST, "POST", { planId: "jane-homes" }, null, { key, name: "Jane", ...body });
	await say(`video:${WAITING}`, { status: "rejected", comment: "Shorter" });
	await new Promise((done) => setTimeout(done, 5));
	await say(await clipKey(db), { status: "approved" });
	const { said } = (await link("GET", VIEWER, { pipelineId: PIPELINE })).body as { said: Array<{ title: string; answer: { status: string }; comments: unknown[] }> };
	assert.deepEqual(said.map((s) => [s.title, s.answer.status, s.comments.length]), [["Price per square foot", "approved", 0], ["Tour of the kitchen", "rejected", 1]]);
	const { saidOfVideos } = await import("../lib/pages/plan-answers");
	const map = await saidOfVideos(db.client, [PIPELINE, SECOND_PIPELINE]);
	assert.deepEqual([[...map.keys()], map.get(WAITING)?.answer?.status], [[WAITING], "rejected"]);
});

test("an AI app makes, reads, opens and closes the page of a pipeline it may edit, and never sees its password", async () => {
	const [tool] = pipelinePlanLinkTools;
	const call = async (userId: string, args: Record<string, unknown>) => (await tool.handler?.(args, { supabase: db.client, userId } as never)) as Record<string, unknown> & { plan: Record<string, unknown> | null };
	assert.deepEqual(await call(MAKER, { pipelineId: SECOND_PIPELINE }), { plan: null, plansWithoutPipeline: [{ name: "own-plan", title: "own-plan" }] });
	await assert.rejects(call(MAKER, { pipelineId: SECOND_PIPELINE, op: "open" }), /no plan page yet/);
	await assert.rejects(call(OTHER, { pipelineId: PIPELINE }), /not found/);
	await assert.rejects(call(VIEWER, { pipelineId: PIPELINE, op: "close" }), /editor/);
	await assert.rejects(call(MAKER, { pipelineId: SECOND_PIPELINE, op: "connect", name: "theirs" }), /Pick another name/);
	assert.deepEqual((await call(MAKER, { pipelineId: SECOND_PIPELINE, op: "connect", name: "second-2027", title: "Second" })).plan, { url: "https://site.example/plan/second-2027", name: "second-2027", title: "Second", open: true, hasPassword: false, approvers: "link" });
	// Another address, by who may edit the pipeline; the old one still leads there.
	await assert.rejects(call(VIEWER, { pipelineId: PIPELINE, op: "rename", name: "jane-2027" }), /editor/);
	await assert.rejects(call(EDITOR, { pipelineId: PIPELINE, op: "rename", name: "theirs" }), /Pick another name/);
	await assert.rejects(call(EDITOR, { pipelineId: PIPELINE, op: "rename" }), /name/);
	assert.equal((await call(EDITOR, { pipelineId: PIPELINE, op: "rename", name: "jane-2027" })).plan?.url, "https://site.example/plan/jane-2027");
	assert.deepEqual(db.tables.plan_old_names, [{ name: "jane-homes", page_id: CLIENT_PAGE }]);
	page(CLIENT_PAGE).data.password = "salt.hash";
	const closed = await call(EDITOR, { pipelineId: PIPELINE, op: "close" });
	assert.deepEqual([closed.plan?.open, closed.plan?.hasPassword, JSON.stringify(closed).includes("salt")], [false, true, false]);
	// Who may approve there is for the pipeline's owner to say.
	await assert.rejects(call(EDITOR, { pipelineId: PIPELINE, op: "approvers", approvers: "link" }), /owner/);
	await assert.rejects(call(MAKER, { pipelineId: PIPELINE, op: "approvers" }), /approvers is one of: link, pipeline, owner/);
	assert.equal((await call(MAKER, { pipelineId: PIPELINE, op: "approvers", approvers: "pipeline" })).plan?.approvers, "pipeline");
	const box = async (viewer: string) => ((await link("GET", viewer, { pipelineId: PIPELINE })).body as { plan: { approvers: string; owner: boolean } }).plan;
	assert.deepEqual([(await box(MAKER)).owner, (await box(EDITOR)).owner, (await box(EDITOR)).approvers], [true, false, "pipeline"]);
	assert.equal((await call(EDITOR, { pipelineId: PIPELINE, op: "disconnect" })).plan, null);
});
