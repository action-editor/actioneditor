/**
 * A language job's answers live on the server between steps
 * (lib/fleet/text-llm-answers.ts, /api/worker/text-llm): the box posts only
 * the newest answer under the step's promptKey, and the answers outlast a
 * scene-timeline wait. A box or server on the older protocol still works.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { answerKeyHash, isAnswerKey } from "../lib/fleet/text-llm-answers";
import { stepQwen38TextJob } from "../lib/fleet/qwen38-text-job";
import { runQwen38TextJob } from "../workers/ai-image-video/src/text-llm-job.mjs";
import { schemaTableStatements } from "./helpers/schema-sql";

const ASK = { prompt: "Name one colour.", thinking: true, maxTokens: 64, temperature: 0.2 };

test("the key covers the prompt and every option that changes the answer", () => {
	const a = answerKeyHash("p", { maxTokens: 10 });
	assert.ok(isAnswerKey(a));
	assert.equal(a, answerKeyHash("p", { maxTokens: 10, thinking: false }));
	assert.notEqual(a, answerKeyHash("p", { maxTokens: 11 }));
	assert.notEqual(a, answerKeyHash("q", { maxTokens: 10 }));
	assert.notEqual(a, answerKeyHash("p", { maxTokens: 10, thinking: true }));
	assert.equal(isAnswerKey("nope"), false);
});

test("stored answers replay by key; each step names the key of its prompt", async () => {
	const base = { tool: "director_ask", args: ASK, userId: "u1", completions: [] };
	const first = await stepQwen38TextJob(base);
	assert.ok(!first.done && "prompt" in first);
	assert.equal(first.promptKey, answerKeyHash(first.prompt, { maxTokens: 64, temperature: 0.2, thinking: true }));
	// An empty thinking answer asks again with thinking off: a new key.
	const answers = new Map([[first.promptKey, ""]]);
	const second = await stepQwen38TextJob({ ...base, answers });
	assert.ok(!second.done && "prompt" in second);
	assert.notEqual(second.promptKey, first.promptKey);
	answers.set(second.promptKey, "teal");
	const last = await stepQwen38TextJob({ ...base, answers });
	assert.deepEqual(last, { done: true, result: { ok: true, text: "teal" } });
});

test("answers posted whole (older box, or saved at a yield) still replay", async () => {
	const first = await stepQwen38TextJob({ tool: "director_ask", args: { ...ASK, thinking: false }, userId: "u1", completions: [] });
	assert.ok(!first.done && "prompt" in first);
	const whole = { prompt: first.prompt, maxTokens: 64, temperature: 0.2, thinking: false, text: "red" };
	assert.deepEqual(
		await stepQwen38TextJob({ tool: "director_ask", args: { ...ASK, thinking: false }, userId: "u1", completions: [whole] }),
		{ done: true, result: { ok: true, text: "red" } },
	);
	assert.deepEqual(
		await stepQwen38TextJob({ tool: "director_ask", args: { ...ASK, thinking: false, __qwenCompletions: [whole] }, userId: "u1", completions: [] }),
		{ done: true, result: { ok: true, text: "red" } },
	);
});

/** A fake /api/worker/text-llm over stepQwen38TextJob, keeping answers like the route. */
function fakeServer(opts: { keyed: boolean }) {
	const stored = new Map<string, string>();
	const bodies: Array<Record<string, unknown>> = [];
	const fetchImpl = async (_url: string, init: { body: string }) => {
		const body = JSON.parse(init.body) as Record<string, unknown>;
		bodies.push(body);
		const answer = body.answer as { key: string; text: string } | undefined;
		if (opts.keyed && answer) stored.set(answer.key, answer.text);
		const step = await stepQwen38TextJob({
			tool: String(body.tool),
			args: body.args as Record<string, unknown>,
			userId: String(body.userId),
			completions: (body.completions as never) ?? [],
			answers: opts.keyed ? stored : undefined,
		});
		const out = opts.keyed || !("promptKey" in step) ? step : (({ promptKey: _k, ...rest }) => rest)(step);
		return { ok: true, status: 200, json: async () => out };
	};
	return { stored, bodies, fetchImpl };
}

async function withFetch<T>(impl: unknown, run: () => Promise<T>): Promise<T> {
	const saved = globalThis.fetch;
	globalThis.fetch = impl as typeof fetch;
	try {
		return await run();
	} finally {
		globalThis.fetch = saved;
	}
}

const job = { jobId: "11111111-1111-4111-8111-111111111111", tool: "director_ask", userId: "u1", args: ASK };
const box = (texts: string[]) => ({
	appBaseUrl: "http://app.test",
	controlToken: "t",
	instanceId: "clore-test",
	complete: async () => texts.shift() ?? "",
});

test("the box posts its job id and only the newest answer; the server keeps them", async () => {
	const server = fakeServer({ keyed: true });
	const result = await withFetch(server.fetchImpl, () => runQwen38TextJob(job, box(["", "teal"])));
	assert.deepEqual(result, { ok: true, text: "teal" });
	assert.equal(server.bodies.length, 3);
	for (const body of server.bodies) {
		assert.equal(body.jobId, job.jobId);
		assert.deepEqual(body.completions, [], "nothing posted whole");
	}
	assert.equal(server.bodies[0].answer, undefined);
	assert.equal((server.bodies[1].answer as { text: string }).text, "");
	assert.equal((server.bodies[2].answer as { text: string }).text, "teal");
	assert.equal(server.stored.size, 2);
});

test("answers outlast a park: a fresh box run picks up from the stored answers", async () => {
	const server = fakeServer({ keyed: true });
	// First run answers the thinking prompt, then the box goes away at the next.
	let calls = 0;
	await withFetch(server.fetchImpl, () =>
		runQwen38TextJob(job, {
			...box([]),
			complete: async () => {
				calls += 1;
				if (calls > 1) throw new Error("box went away");
				return "";
			},
		}),
	).catch(() => null);
	assert.equal(server.stored.size, 1, "the first answer was stored with the next step");
	const asked: string[] = [];
	const result = await withFetch(server.fetchImpl, () =>
		runQwen38TextJob(job, {
			...box([]),
			complete: async (spec: { prompt: string; thinking?: boolean }) => {
				asked.push(spec.thinking ? "thinking" : "plain");
				return "teal";
			},
		}),
	);
	assert.deepEqual(result, { ok: true, text: "teal" });
	assert.deepEqual(asked, ["plain"], "the stored thinking answer was not asked again");
});

test("an older server (no promptKey) still gets every answer whole", async () => {
	const server = fakeServer({ keyed: false });
	const result = await withFetch(server.fetchImpl, () => runQwen38TextJob(job, box(["", "teal"])));
	assert.deepEqual(result, { ok: true, text: "teal" });
	assert.equal((server.bodies[2].completions as unknown[]).length, 2);
});

test("the route stores the posted answer and loads the job's answers", () => {
	const route = readFileSync("app/api/worker/text-llm/route.ts", "utf8");
	assert.match(route, /saveJobAnswer\(supabase, jobId, posted\.key, posted\.text\)/);
	assert.match(route, /answers = await loadJobAnswers\(supabase, jobId\)/);
	const sql = schemaTableStatements("mcp_job_llm_answers");
	assert.match(sql, /PRIMARY KEY \("job_id", "key_hash"\)/);
	assert.match(sql, /FOREIGN KEY \("job_id"\) REFERENCES "public"\."mcp_jobs"\("id"\) ON DELETE CASCADE/);
});

test("a dropped step or a gateway reply is sent again, not failed (QA 2026-11-09, job a117b753)", async () => {
	const server = fakeServer({ keyed: true });
	let calls = 0;
	const flaky = async (url: string, init: { body: string }) => {
		calls += 1;
		if (calls === 2) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
		if (calls === 3) return { ok: false, status: 502, json: async () => ({}) };
		return server.fetchImpl(url, init);
	};
	const result = await withFetch(flaky, () =>
		runQwen38TextJob(job, { ...box(["", "teal"]), stepRetryDelaysMs: [0, 0, 0] }),
	);
	assert.deepEqual(result, { ok: true, text: "teal" });
	assert.equal(server.stored.size, 2, "each answer stored once although its step was sent again");
});

test("a step that keeps failing ends the job once the retries run out", async () => {
	let calls = 0;
	const down = async () => {
		calls += 1;
		throw new TypeError("fetch failed");
	};
	await assert.rejects(
		withFetch(down, () => runQwen38TextJob(job, { ...box(["teal"]), stepRetryDelaysMs: [0, 0] })),
		/fetch failed/,
	);
	assert.equal(calls, 3);
});

test("a 4xx from the step is not sent again", async () => {
	let calls = 0;
	const bad = async () => {
		calls += 1;
		return { ok: false, status: 400, json: async () => ({ error: "tool is required" }) };
	};
	await assert.rejects(
		withFetch(bad, () => runQwen38TextJob(job, { ...box(["teal"]), stepRetryDelaysMs: [0, 0] })),
		/tool is required/,
	);
	assert.equal(calls, 1);
});

test("Node's dropped-connection wording is retryable", async () => {
	const { isRetryableBrowserError } = await import("../lib/mcp/retryable");
	assert.equal(isRetryableBrowserError("fetch failed"), true);
	assert.equal(isRetryableBrowserError("UND_ERR_SOCKET other side closed"), true);
	assert.equal(isRetryableBrowserError("Pipeline not found"), false);
});
