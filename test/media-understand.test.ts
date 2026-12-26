import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test, { mock } from "node:test";
import { classifyMediaLink, mediaLinkRejection } from "../lib/mcp/classify-media-link";
import { isChildRelatedPrompt } from "../lib/image/gen";
import {
	VISION_NON_JSON_ERROR,
	VISION_SYSTEM_BY_MODE,
	parseVisionMode,
	parseVisionStructured,
	visionUserPrompt,
} from "../lib/vision/understand";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("parseVisionMode defaults to describe", () => {
	assert.equal(parseVisionMode(undefined), "describe");
	assert.equal(parseVisionMode("ASK"), "ask");
	assert.equal(parseVisionMode("objects"), "objects");
});

test("parseVisionStructured reads describe JSON from model text", () => {
	const v = parseVisionStructured(
		"describe",
		'Here\n{"caption":"a desk","setting":"office","action":"typing","mood":"calm","camera":"wide"}',
	);
	assert.equal(v.ok, true);
	if (!v.ok) return;
	assert.equal("caption" in v.structured && v.structured.caption, "a desk");
	assert.equal("minor" in v.structured, false, "no minor field since the rule was dropped");
});

test("parseVisionStructured recovers objects and ocr", () => {
	const objects = parseVisionStructured(
		"objects",
		'{"people":["a chef"],"products":["bottle"],"logos":[],"furniture":["table"],"other":[]}',
	);
	assert.equal(objects.ok, true);
	if (objects.ok && "people" in objects.structured) {
		assert.deepEqual(objects.structured.people, ["a chef"]);
		assert.deepEqual(objects.structured.products, ["bottle"]);
	}
	const ocr = parseVisionStructured("ocr", '{"text":"SALE"}');
	assert.equal(ocr.ok, true);
	if (ocr.ok && "text" in ocr.structured) {
		assert.equal(ocr.structured.text, "SALE");
	}
});

test("a minor flag in the answer no longer redacts anything", () => {
	const v = parseVisionStructured(
		"describe",
		`{"caption":"x","setting":"y","action":"z","mood":"m","camera":"c","minor":true}`,
	);
	assert.equal(v.ok, true);
	if (!v.ok || !("caption" in v.structured)) return;
	assert.equal(v.structured.caption, "x");
	assert.equal("minor" in v.structured, false);
	for (const mode of Object.keys(VISION_SYSTEM_BY_MODE)) {
		assert.doesNotMatch(VISION_SYSTEM_BY_MODE[mode as keyof typeof VISION_SYSTEM_BY_MODE], /minor|child/i, `${mode} prompt carries no minor rule`);
	}
});

test("non-JSON fails open", () => {
	const v = parseVisionStructured("ocr", "sorry I cannot");
	assert.equal(v.ok, false);
	if (v.ok) return;
	assert.equal(v.error, VISION_NON_JSON_ERROR);
});

test("worker copies the same system prompts", () => {
	const src = read("workers/ai-image-video/src/vision-job.mjs");
	const studio = read("workers/gpu-panel/run-vision.mjs");
	const lib = read("lib/vision/understand.ts");
	for (const needle of [
		'{"caption":string,"setting":string,"action":string,"mood":string,"camera":string,"people":string[],"logos":string[],"products":string[],"onScreenText":string}',
		"- onScreenText: visible text (titles, captions, signs, UI) exactly, in reading order.",
		'{"people":string[],"products":string[],"logos":string[],"furniture":string[],"other":string[]}',
		'{"text":string}',
		'{"answer":string,"evidence":string}',
		'{"samePerson":boolean,"sameProduct":boolean,"differences":string[]}',
		"containing only the fields the question asks for",
	]) {
		assert.ok(src.includes(needle), `vision-job missing ${needle}`);
		assert.ok(studio.includes(needle), `run-vision missing ${needle}`);
		assert.ok(lib.includes(needle), `lib/vision/understand missing ${needle}`);
	}
	for (const [name, text] of [["vision-job", src], ["run-vision", studio]] as const) {
		assert.doesNotMatch(text, /unambiguously a young child|redactMinor|"minor":boolean/, `${name} carries no minor rule`);
	}
	assert.equal(
		Object.keys(VISION_SYSTEM_BY_MODE).join(","),
		"describe,objects,ocr,ask,compare",
	);
	assert.match(src, /prefetch qwen3vl-8b first/);
});

test("ask user prompt includes the question", () => {
	const p = visionUserPrompt({
		mode: "ask",
		question: "is the CTA cut off?",
		labels: ["Picture 1 (t=0.00s)"],
	});
	assert.match(p, /CTA cut off/);
	assert.match(p, /Picture 1/);
});

test("YouTube is refused with upload-link guidance", () => {
	const c = classifyMediaLink("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
	assert.equal(c.ingestible, false);
	assert.match(mediaLinkRejection(c), /account_upload_link|upload/i);
	const tool = read("lib/mcp/tools/media-understand.ts");
	assert.match(tool, /classifyMediaLink/);
	assert.match(tool, /isChildRelatedPrompt/);
});

test("child-related questions use the still-gen regex", () => {
	assert.equal(isChildRelatedPrompt("what is the child holding?"), true);
	assert.equal(isChildRelatedPrompt("is the CTA cut off?"), false);
});

type Row = Record<string, unknown>;
const SPACE = "hfspace-u1";

/** What is up when the call is made, as the tables the relay reads. */
const UP: Record<"space" | "tab" | "nothing", () => Record<string, Row[]>> = {
	space: () => ({
		own_cloud_connections: [{ user_id: "u1", host: "hf_space", instance_id: SPACE, enabled: true }],
		worker_instances: [
			{
				instance_id: SPACE,
				provider: "hf_space",
				status: "ready",
				enabled: true,
				last_seen_at: new Date().toISOString(),
				llm_tier: "gemma270m",
				image_family: "browser-editor",
				dedicated_user_id: "u1",
			},
		],
	}),
	tab: () => ({
		device_sessions: [
			{
				user_id: "u1",
				device_id: "dev_1",
				last_seen_at: new Date().toISOString(),
				capabilities: { tier: "high", cpuCores: 12, memoryGb: 32, webgpu: true, isMobile: false, budgetBytes: 12 * 1024 ** 3, loadedBytes: 0, pressure: "ok" },
			},
		],
	}),
	nothing: () => ({}),
};

/** The tool itself on a stand-in database, its job left at `status`: the handle's note, and what a poll says it waits for. */
async function waitingNotes(up: keyof typeof UP, status: "pending" | "running", args: Row, env: Record<string, string> = {}) {
	const { mediaUnderstandTools } = await import("../lib/mcp/tools/media-understand");
	const { handler } = mediaUnderstandTools[0];
	assert.ok(handler);
	const { pendingJobWaitNote } = await import("../lib/mcp/relay");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	const settings = { PUBLIC_SUPABASE_URL: "http://db.test", SUPABASE_SERVICE_ROLE_KEY: "test", SALAD_FALLBACK_ENABLED: "0", ...env };
	const before = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
	const realFetch = globalThis.fetch;
	const tables = UP[up]();
	let sent: Row = {};
	const reply = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
	Object.assign(process.env, settings);
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const table = new URL(input instanceof Request ? input.url : String(input)).pathname.split("/").pop() ?? "";
		if (table !== "mcp_jobs") return reply(tables[table] ?? []);
		if (init?.method === "POST") sent = (JSON.parse(String(init.body)) as { args: Row }).args;
		return reply({ id: "job-1", status, progress: null, result: null, error: null, args: sent });
	}) as typeof fetch;
	// The relay holds a call open for 20 seconds before it answers with a handle.
	mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	try {
		let answered = false;
		const work = Promise.resolve(handler(args, { userId: "u1" } as never)).finally(() => {
			answered = true;
		});
		work.catch(() => undefined);
		for (let turn = 1; !answered && turn < 4_000; turn++) {
			await new Promise((next) => setImmediate(next));
			if (turn % 4 === 0) mock.timers.tick(1_500);
		}
		assert.ok(answered, "the call came back");
		const handle = (await work) as { status: string; note: string };
		assert.equal(handle.status, "running");
		return { note: handle.note, poll: await pendingJobWaitNote(getServiceSupabase(), "u1", "media_understand", sent), sent };
	} finally {
		mock.timers.reset();
		globalThis.fetch = realFetch;
		for (const [key, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

const ASKS: [string, Row][] = [
	["a picture question", { images: ["https://example.com/a.png"], mode: "ask", question: "What is this?" }],
	["a scene timeline", { videoUrl: "https://example.com/a.mp4", clipTimeline: true }],
];

for (const [what, args] of ASKS) {
	test(`${what} that waits says where it really is, not that a GPU box has it`, async () => {
		const held = await waitingNotes("space", "pending", args);
		assert.equal(held.sent.__instanceId, SPACE);
		assert.match(held.note, /^Not started yet: waiting for your own cloud machine/);
		assert.equal(held.poll, held.note);
		assert.match((await waitingNotes("space", "running", args)).note, /^Running on your own cloud machine/);

		assert.match((await waitingNotes("tab", "pending", args)).note, /^Not started yet: queued until your tab/);
		assert.match((await waitingNotes("tab", "running", args)).note, /^Started where it was claimed \(your tab/);

		// Nothing on, on a site that starts no cloud worker: a tab opened later takes it by itself.
		const nobody = await waitingNotes("nothing", "pending", args);
		assert.match(nobody.note, /^Not started yet: queued until a tab of yours or a machine that can look at pictures takes it\. .*opening Action Editor in a desktop browser starts it there/);
		assert.equal(nobody.poll, nobody.note);

		for (const { note } of [held, nobody]) assert.doesNotMatch(note, /GPU box|vision worker|render worker|worker_prefetch/);

		// A site with cloud workers of its own still says one of those is to come.
		const boxes = { SALAD_FALLBACK_ENABLED: "1", FLEET_ENABLED: "1", WORKER_TOKEN_SECRET: "test" };
		assert.match((await waitingNotes("nothing", "pending", args, boxes)).note, /^Queued on the cloud render worker/);
	});
}
