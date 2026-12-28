/**
 * A person's own Space has its room's walls edited on their studio Space (workers/ai-image-video/src/studio-edit.mjs).
 * The studio sleeps after a while without work and answers 503 until it has started again: on 2026-12-27 every
 * wall of a room was given up within a second, and the room was called done.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { studioStageStep } from "../lib/compute/hf-studio";

const box = await import("../workers/ai-image-video/src/studio-edit.mjs");
const { leftOut } = await import("../workers/ai-image-video/src/set-cuboid.mjs");

const SITE = { appBaseUrl: "https://site.example", instanceId: "hfspace-1", controlToken: "t" };
const OPTS = { jobId: "job-1", image1: "https://files.example/wall.jpg", prompt: "Flatten the wall" };
const STUDIO = "https://actioneditor-action-editor-studio.hf.space";
const PICTURE = `${STUDIO}/gradio_api/file=/tmp/zg/wall.jpg`;

type Answer = { status?: number; body?: unknown };

/** The studio and our site, played from lists: what each start answers, and the studio's state at each look. */
function played(starts: Answer[], stages: string[]) {
	const seen = { starts: 0, looks: 0, wakes: 0, waited: 0, told: 0 };
	const fetchImpl = async (url: string, init?: { body?: string }) => {
		const answer = (status: number, body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
		if (url.startsWith("https://huggingface.co/api/spaces/")) {
			const stage = stages[Math.min(seen.looks++, stages.length - 1)];
			return answer(200, { stage });
		}
		if (url === `${STUDIO}/gradio_api/app_id`) {
			seen.wakes++;
			return answer(503, "starting");
		}
		if (url.startsWith(`${SITE.appBaseUrl}/api/worker/studio-edit`)) {
			assert.equal((JSON.parse(init?.body ?? "{}") as { fn: string }).fn, "start");
			const next = starts[Math.min(seen.starts++, starts.length - 1)];
			return answer(next.status ?? 200, next.body ?? { answerUrl: `${STUDIO}/gradio_api/queue/data?session_hash=abcdefgh`, eventId: "e1" });
		}
		if (url.startsWith(`${STUDIO}/gradio_api/queue/data?`)) {
			return answer(200, `data: ${JSON.stringify({ msg: "process_completed", event_id: "e1", success: true, output: { data: [{ job: "j1", done: true, status: "Done", files: [PICTURE] }] } })}\n\n`);
		}
		if (url === PICTURE) return new Response(new Uint8Array([1, 2, 3]));
		throw new Error(`unexpected request: ${url}`);
	};
	let clock = 0;
	const waits = { now: () => clock, sleep: async (ms: number) => void ((clock += ms), seen.waited++) };
	const run = () => box.studioWallEdit(SITE, { ...OPTS, onWaking: () => void seen.told++ }, fetchImpl as never, waits);
	return { seen, run };
}

const ASLEEP: Answer = { status: 502, body: { error: "The Hugging Face studio answered 503. It may be starting up: try again in a minute." } };

test("the box reads the studio's state as the tab does", () => {
	for (const stage of ["RUNNING", "SLEEPING", "STOPPED", "BUILDING", "RUNNING_BUILDING", "RUNNING_APP_STARTING", "APP_STARTING", "STARTING", "PAUSED", "BUILD_ERROR", "RUNTIME_ERROR", "CONFIG_ERROR", "NO_APP_FILE", "DELETING", "SOMETHING_NEW", undefined]) {
		assert.equal(box.studioStep(stage), studioStageStep(stage), String(stage));
	}
});

test("a sleeping studio is woken once and waited for, and the wall is made", async () => {
	const { seen, run } = played([ASLEEP, {}], ["SLEEPING", "APP_STARTING", "APP_STARTING", "RUNNING"]);
	assert.deepEqual([...((await run()) ?? [])], [1, 2, 3]);
	assert.equal(seen.wakes, 1);
	assert.equal(seen.starts, 2);
	assert.equal(seen.told, 3);
});

test("a studio that runs but does not answer yet is asked again", async () => {
	const { seen, run } = played([ASLEEP, ASLEEP, {}], ["RUNNING"]);
	assert.deepEqual([...((await run()) ?? [])], [1, 2, 3]);
	assert.equal(seen.starts, 3);
	assert.equal(seen.wakes, 0);
});

test("a studio that keeps failing is given up with its own words, for this wall only", async () => {
	const { seen, run } = played([ASLEEP], ["RUNNING"]);
	await assert.rejects(run(), (e: Error) => /answered 503/.test(e.message) && !(e instanceof box.StudioEditUnavailable));
	assert.equal(seen.starts, 4);
});

test("a studio that cannot start, or does not in ten minutes, ends the edits of the room", async () => {
	await assert.rejects(played([ASLEEP], ["PAUSED"]).run(), (e: Error) => e instanceof box.StudioEditUnavailable && /not running \(PAUSED\)/.test(e.message));
	await assert.rejects(played([ASLEEP], ["SLEEPING", "APP_STARTING"]).run(), (e: Error) => e instanceof box.StudioEditUnavailable && /10 minutes/.test(e.message));
});

test("no Hugging Face sign-in, or a refused request, is said at once", async () => {
	const none = played([{ status: 409, body: { error: "Hugging Face is not connected on this account.", code: "not_connected" } }], ["SLEEPING"]);
	await assert.rejects(none.run(), (e: Error) => e instanceof box.StudioEditUnavailable);
	const refused = played([{ status: 400, body: { error: "start takes a prompt" } }], ["SLEEPING"]);
	await assert.rejects(refused.run(), /start takes a prompt/);
	for (const { seen } of [none, refused]) assert.deepEqual([seen.starts, seen.looks, seen.wakes], [1, 0, 0]);
});

test("a room says which surfaces it was built without, and why", () => {
	const edits = [{ face: "PosZ", kind: "rectify" }, { face: "NegZ", kind: "fill" }, { face: "ceiling", kind: "surface" }];
	assert.deepEqual(leftOut(edits, ["PosZ", "NegZ", "ceiling"], "x"), {});
	const left = leftOut(edits, ["ceiling"], "The Hugging Face studio is not running (PAUSED).") as { skipped: string[]; note: string };
	assert.deepEqual(left.skipped, ["PosZ", "NegZ"]);
	assert.equal(left.note, "The room was built without new pictures for PosZ, NegZ. The Hugging Face studio is not running (PAUSED). Build it again to make them.");
});
