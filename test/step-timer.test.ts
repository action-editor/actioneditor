import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { addStepTime, step, withStepTimer } from "../workers/ai-image-video/src/step-timer.mjs";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Row = { ms: number; count: number };
const rows = (timing: { steps: unknown }) => timing.steps as Record<string, Row>;

test("steps add up per name, and the rest of the wall time is otherMs", async () => {
	const { result, timing } = await withStepTimer(async () => {
		await step("a", () => wait(20));
		await step("a", () => wait(20));
		await step("b", () => wait(10));
		addStepTime("c", 5);
		await wait(40);
		return 7;
	});
	const { a, b, c } = rows(timing);
	assert.equal(result, 7);
	assert.equal(a.count, 2);
	assert.ok(a.ms >= 35, `a ${a.ms}`);
	assert.equal(b.count, 1);
	assert.deepEqual(c, { ms: 5, count: 1 });
	assert.ok(timing.otherMs >= 30, `other ${timing.otherMs}`);
	assert.ok(timing.wallMs >= a.ms + b.ms + timing.otherMs);
});

test("a step does nothing outside a timer and still returns its value", async () => {
	assert.equal(await step("a", async () => 3), 3);
	addStepTime("a", 1);
});

test("a failed step still counts and passes the error on", async () => {
	const { timing } = await withStepTimer(async () => {
		await step("bad", async () => {
			throw new Error("no");
		}).catch(() => {});
	});
	assert.equal(rows(timing).bad.count, 1);
});

test("two passes at once keep their own timers", async () => {
	const [one, two] = await Promise.all([
		withStepTimer(() => step("one", () => wait(10))),
		withStepTimer(() => step("two", () => wait(10))),
	]);
	assert.deepEqual(Object.keys(one.timing.steps), ["one"]);
	assert.deepEqual(Object.keys(two.timing.steps), ["two"]);
});

test("a chunked file's summary keeps its timing, so it reaches the job result", () => {
	const src = readFileSync(join(process.cwd(), "workers/ai-image-video/src/vision-index.mjs"), "utf8");
	assert.match(src, /withStepTimer\(\(\) =>\s*indexOneFile\(/);
	assert.match(src, /file\.timing \? \{ timing: file\.timing \}/);
});
