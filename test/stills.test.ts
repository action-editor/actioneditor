/**
 * A still of a finished video (lib/clip/still.ts): kept on the video's row without touching the post, by who may
 * change it, never of a video made again since; shown on the plan page and in the emails; and taken for a list of
 * videos a few at a time, only by a page someone looks at.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import type { PlanItem } from "../lib/pages/plan-items";
import { planPicture, planPipeline } from "../lib/pages/plan-pipeline";
import { pictured } from "../lib/pages/plan-passes";
import type { FakeTables } from "./helpers/fake-tables";
import { ask, CLIENT_PAGE, EDITOR, MAKER, OTHER, PIPELINE, planWorld, SCHEDULED, useSite, VIEWER, WAITING } from "./helpers/plan-world";
import { callRoute } from "./helpers/route-call";

const STILL = "https://files.example/still.jpg";
const videoOf = (id: string) => `https://files.example/${id}.mp4`;

let db: FakeTables;
let restore: () => void;
beforeEach(() => {
	db = planWorld();
	restore = useSite(() => db);
});
afterEach(() => restore());

const row = (id: string) => db.tables.pipeline_queue.find((v) => v.id === id) as Record<string, unknown>;
const patch = async (userId: string | undefined, body: Record<string, unknown>) => {
	const { PATCH } = await import("../app/api/pipeline-queue/route");
	return callRoute(PATCH, "/api/pipeline-queue", { userId, method: "PATCH", body });
};

test("a still is kept by who may change the video, and the post it is on its way with stays as it was", async () => {
	const before = { ...row(SCHEDULED) };
	const still = { id: SCHEDULED, stillUrl: STILL, stillOf: videoOf(SCHEDULED) };
	assert.deepEqual([(await patch(undefined, still)).status, (await patch(VIEWER, still)).status, (await patch(OTHER, still)).status], [401, 403, 404]);
	assert.equal(row(SCHEDULED).still_url, undefined);
	assert.deepEqual(await patch(MAKER, still), { status: 200, json: { ok: true } });
	assert.deepEqual(row(SCHEDULED), { ...before, still_url: STILL }, "nothing else, and not the time it was last changed");
	assert.equal((await patch(EDITOR, { ...still, stillUrl: `${STILL}?2` })).status, 200);
	assert.equal(row(SCHEDULED).still_url, `${STILL}?2`);
});

test("a video made again loses its still, and one of the video before is not kept", async () => {
	row(WAITING).still_url = STILL;
	// The same video saved again, or a change of the post alone, keeps it.
	await patch(MAKER, { id: WAITING, trimmedVideoUrl: videoOf(WAITING) });
	await patch(MAKER, { id: WAITING, clipTitle: "Another title" });
	assert.deepEqual([row(WAITING).still_url, row(WAITING).clip_title], [STILL, "Another title"]);
	await patch(MAKER, { id: WAITING, trimmedVideoUrl: "https://files.example/again.mp4" });
	assert.equal(row(WAITING).still_url, null);
	await patch(MAKER, { id: WAITING, stillUrl: STILL, stillOf: videoOf(WAITING) });
	assert.equal(row(WAITING).still_url, null);
	await patch(MAKER, { id: WAITING, stillUrl: STILL, stillOf: "https://files.example/again.mp4" });
	assert.equal(row(WAITING).still_url, STILL);
});

test("the plan page and the emails show the still, and without one what they showed before", async () => {
	const items = async () => new Map(((await planPipeline(db.client, { id: CLIENT_PAGE, pipelineId: PIPELINE }, "jane-homes"))?.items ?? []).map((i): [string, PlanItem] => [i.key, i]));
	assert.ok([...(await items()).values()].every((i) => i.poster === null));
	assert.equal((await planPicture(db.client, WAITING))?.url, "https://files.example/look.png");
	row(WAITING).still_url = STILL;
	assert.equal((await planPicture(db.client, WAITING))?.url, STILL);
	const all = await items();
	const poster = all.get(`video:${WAITING}`)?.poster ?? "";
	assert.equal(pictured(poster.replace("/api/plan-picture/", "")), WAITING, "its address is signed, and says nothing of where the file is");
	assert.equal([...all.values()].filter((i) => i.poster).length, 1);
	const { GET } = await import("../app/api/plan-picture/[name]/route");
	assert.equal((await ask(GET, "GET", { name: poster.replace("/api/plan-picture/", "") }, null)).headers.get("location"), STILL);
	// An address that cannot be read is as good as none.
	row(WAITING).still_url = "javascript:alert(1)";
	assert.equal((await planPicture(db.client, WAITING))?.url, "https://files.example/look.png");
	// A picture post is its own picture, and needs no still.
	Object.assign(row(SCHEDULED), { still_url: STILL, trimmed_video_url: "https://files.example/post.jpg", social_meta: { post_kind: "image" } });
	assert.equal((await planPicture(db.client, SCHEDULED))?.url, "https://files.example/post.jpg");
	assert.equal((await items()).get(`video:${SCHEDULED}`)?.poster, null);
});

test("a list asks for a few stills a visit, one after another, and only in a page someone looks at", async () => {
	const { keepStill, keepStills } = await import("../lib/clip/still");
	const tried: string[] = [];
	// A video element that cannot read anything: a still is given up without a word to anyone.
	const video = () => ({ addEventListener: () => {}, removeAttribute: () => {}, load: () => {}, set src(url: string) { tried.push(url); throw new Error("this browser cannot draw it"); } });
	const page = globalThis as unknown as { document?: unknown; window?: unknown };
	const warn = mock.method(console, "warn", () => {});
	mock.timers.enable({ apis: ["setTimeout"] });
	const settled = async () => {
		for (let i = 0; i < 20; i++) await Promise.resolve();
	};
	const pass = async (ms: number) => {
		await settled();
		mock.timers.tick(ms);
		await settled();
	};
	const list = (n: number, over: Record<string, unknown> = {}) => Array.from({ length: n }, (_, i) => ({ id: `row${i}`, trimmed_video_url: `https://files.example/${i}.mp4`, still_url: null, social_meta: null, ...over }));
	try {
		// On a server, and in a page nobody looks at (a rented machine's, a hidden editor), nothing is taken.
		await keepStill("row0", "https://files.example/0.mp4");
		keepStills(list(3));
		Object.assign(page, { document: { createElement: video }, window: { __isSaladWorker: true } });
		keepStills(list(3));
		page.window = { __editorRealmRole: "session" };
		keepStills(list(3));
		await pass(60_000);
		assert.deepEqual(tried, []);
		page.window = {};
		keepStills([...list(1, { id: "a", still_url: STILL }), ...list(1, { id: "b", trimmed_video_url: null }), ...list(1, { id: "c", social_meta: { post_kind: "image" } }), ...list(20)]);
		keepStills(list(20));
		assert.deepEqual(tried, [], "not at once");
		await pass(2_000);
		assert.deepEqual(tried, ["https://files.example/0.mp4"]);
		await pass(2_000);
		assert.equal(tried.length, 2);
		for (let i = 0; i < 40; i++) await pass(2_000);
		assert.deepEqual(tried, list(12).map((r) => r.trimmed_video_url), "twelve, each once");
		// A video that was just made has its still whatever the list has had; an address that is none has not.
		await keepStill("new", "https://files.example/new.mp4");
		await keepStill(undefined, "https://files.example/x.mp4");
		await keepStill("local", "blob:https://site.example/1");
		assert.equal(tried.at(-1), "https://files.example/new.mp4");
		assert.equal(tried.length, 13);
		assert.equal(warn.mock.callCount(), 13);
	} finally {
		mock.timers.reset();
		warn.mock.restore();
		delete page.document;
		delete page.window;
	}
});
