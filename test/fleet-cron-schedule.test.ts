import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	assertCronAllowed,
	CRON_PRESETS,
	dailyCron,
	isScheduleDue,
	resolveCronExpr,
} from "../lib/fleet/cron-schedule";
import { dueSchedules, parseQwen9AgentTurn } from "../lib/fleet/agent-dispatch";

test("presets and 5-field UTC cron", () => {
	assert.equal(resolveCronExpr({ preset: "every_15m" }), CRON_PRESETS.every_15m);
	assert.equal(resolveCronExpr({ preset: "hourly" }), "0 * * * *");
	assert.equal(resolveCronExpr({ preset: "daily", hour: 9, minute: 30 }), dailyCron(9, 30));
	assert.equal(resolveCronExpr({ cron: "0 */2 * * *" }), "0 */2 * * *");
});

test("rejects schedules denser than 15 minutes", () => {
	assert.throws(() => assertCronAllowed("*/5 * * * *"));
	assert.doesNotThrow(() => assertCronAllowed("*/15 * * * *"));
	assert.doesNotThrow(() => assertCronAllowed("0 * * * *"));
});

test("isScheduleDue matches the current 15-minute slot once", () => {
	const now = new Date("2026-08-18T14:07:00Z");
	assert.equal(
		isScheduleDue({
			cronExpr: "30 * * * *",
			lastRunAt: null,
			now,
		}),
		false,
	);
	assert.equal(
		isScheduleDue({
			cronExpr: "*/15 * * * *",
			lastRunAt: null,
			now,
		}),
		true,
	);
	assert.equal(
		isScheduleDue({
			cronExpr: "*/15 * * * *",
			lastRunAt: "2026-08-18T14:00:00.000Z",
			now,
		}),
		false,
	);
});

test("dueSchedules skips disabled and already-run rows", () => {
	const now = new Date("2026-08-18T14:00:00Z");
	const due = dueSchedules(
		[
			{
				id: "1",
				name: "a",
				cron_expr: "*/15 * * * *",
				prompt: "hi",
				enabled: true,
				instance_id: null,
				tools: null,
				keep_warm_minutes: 0,
				last_run_at: null,
				created_by: null,
			},
			{
				id: "2",
				name: "b",
				cron_expr: "*/15 * * * *",
				prompt: "hi",
				enabled: false,
				instance_id: null,
				tools: null,
				keep_warm_minutes: 0,
				last_run_at: null,
				created_by: null,
			},
		],
		now,
	);
	assert.deepEqual(
		due.map((r) => r.id),
		["1"],
	);
});

test("parseQwen9AgentTurn reads a tool call or a final answer", () => {
	assert.deepEqual(parseQwen9AgentTurn('{"tool":"worker_status","args":{}}'), {
		kind: "tool",
		name: "worker_status",
		args: {},
	});
	assert.deepEqual(parseQwen9AgentTurn('{"final":"done"}'), {
		kind: "final",
		text: "done",
	});
	assert.deepEqual(
		parseQwen9AgentTurn('Sure\n{"tool":"probe","args":{"instanceId":"a"}}'),
		{ kind: "tool", name: "probe", args: { instanceId: "a" } },
	);
	assert.deepEqual(parseQwen9AgentTurn("plain answer"), {
		kind: "final",
		text: "plain answer",
	});
});

test("fleet agent schedules call in-Chrome Qwen 3.5 9B", () => {
	const src = readFileSync(join(process.cwd(), "lib/fleet/agent-dispatch.ts"), "utf8");
	assert.match(src, /completeChromeQwen9/);
	assert.match(src, /pickQwen9ChromeBox/);
	assert.doesNotMatch(src, /setMachineLlm/);
	assert.doesNotMatch(src, /\/control\/llm\/agent/);
	assert.doesNotMatch(src, /llm_qwen38/);
});
