/**
 * The offline MCP eval harness (scripts/mcp-eval): the judge's matcher and
 * subsequence rules, the fixture book, the route-mirroring call path, the
 * golden tasks (valid, 10/10 on the scripted model, every trap caught for the
 * right reason), the providers over a stub fetch, and the CLI. No network.
 *
 *   pnpm exec tsx test/mcp-eval.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { GUIDED_INSTRUCTIONS, MCP_INSTRUCTIONS } from "../app/api/mcp/route";
import { allowMcpTool } from "../lib/mcp/link-catalog";
import { ALL_TOOLS } from "../lib/mcp/registry";
import { nextStepAfterQueueApprove, nextStepPollJob } from "../lib/mcp/workflow";
import {
	callWorkflow,
	type EvalTask,
	executeCall,
	FixtureBook,
	GUIDED_CHECK_LABEL,
	loadTaskFile,
	MACRO_THEN,
	runSuite,
	runTask,
	SYSTEM_PREAMBLE,
	scriptedProvider,
	toolCapError,
	toolSurface,
	validateTaskFile,
} from "../scripts/mcp-eval/harness";
import {
	type CallEvent,
	checkMatcher,
	judge,
	linearize,
	matchValue,
	type SayEvent,
	stepToolNames,
	type TranscriptEvent,
	toolNames,
} from "../scripts/mcp-eval/judge";
import {
	ANTHROPIC_VERSION,
	anthropicProvider,
	openaiCompatProvider,
	parseArguments,
	stripThink,
} from "../scripts/mcp-eval/providers";
import { parseCli, main as runCli } from "../scripts/mcp-eval/run";

const TASK_IDS = [
	"narrate-script",
	"captions-from-clip",
	"talking-scene-draft",
	"publish-leave-in-review",
	"publish-auto-schedule",
	"clips-from-long-video",
	"new-template-title",
	"undo-last-change",
	"which-tool-talking-photo",
	"describe-video",
];

const call = (tool: string, args: Record<string, unknown>, outcome: CallEvent["outcome"] = "ok"): CallEvent => ({
	kind: "call",
	turn: 1,
	tool,
	rawArgs: args,
	args,
	outcome,
	corrections: [],
});
const say = (text: string, final = true, commentary = false): SayEvent => ({
	kind: "say",
	turn: 1,
	text,
	final,
	...(commentary ? { commentary } : {}),
});
const run = (events: TranscriptEvent[], finished = true) => ({ events, finished, maxTurns: 12 });

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function quietIo(env: Record<string, string | undefined> = {}, fetchImpl?: typeof fetch) {
	const logs: string[] = [];
	const errors: string[] = [];
	return {
		logs,
		errors,
		io: { log: (s: string) => logs.push(s), error: (s: string) => errors.push(s), env, fetchImpl, sleep: async () => {} },
	};
}

async function main() {
	// Nothing here may reach the network: every provider below gets a stub fetch.
	(globalThis as { fetch: unknown }).fetch = async () => {
		throw new Error("mcp-eval.test: unexpected network call");
	};

	// --- matcher -----------------------------------------------------------------
	{
		assert.equal(matchValue("*", 0), null);
		assert.equal(matchValue("*", undefined), "expected present, got (absent)");
		assert.equal(matchValue({ a: 1 }, { a: 1, b: 2 }), null, "objects match the keys they list");
		assert.equal(matchValue({ a: 1 }, { a: 2 }), "a: expected 1, got 2");
		assert.equal(matchValue([1, 2], [1, 2]), null);
		assert.ok(matchValue([1, 2], [1, 2, 3]), "arrays compare exactly");
		const fontSize = { fontSize: { $or: [{ $absent: true }, { $gte: 40 }] } };
		assert.equal(matchValue(fontSize, {}), null);
		assert.equal(matchValue(fontSize, { fontSize: 48 }), null);
		assert.equal(matchValue(fontSize, { fontSize: 24 }), "fontSize: expected absent or >= 40, got 24");
		assert.equal(matchValue({ $regex: "^title$", $flags: "i" }, "TITLE"), null);
		assert.ok(matchValue({ $regex: "^title$" }, "TITLE"));
		assert.ok(matchValue({ $regex: "x" }, 1), "$regex needs a string");
		assert.equal(matchValue({ $set: ["b", "a"] }, ["a", "b"]), null);
		assert.ok(matchValue({ $set: ["a"] }, ["a", "b"]));
		assert.equal(matchValue({ $contains: "x" }, ["y", "x"]), null);
		assert.equal(matchValue({ $contains: "ell" }, "hello"), null);
		assert.equal(matchValue({ $ne: false }, undefined), null);
		assert.ok(matchValue({ $ne: false }, false));
		assert.equal(matchValue({ $in: ["a", "b"] }, "b"), null);
		assert.equal(matchValue({ $not: { $regex: "x" } }, "y"), null);
		assert.equal(matchValue({ $type: "array" }, []), null);
		assert.equal(matchValue({ $and: [{ $gt: 1 }, { $lt: 3 }] }, 2), null);
		const begin = { pipelineId: "p", $or: [{ ratio: "9:16" }, { orientation: "portrait" }] };
		assert.equal(matchValue(begin, { pipelineId: "p", orientation: "portrait" }), null, "operators mix with keys");
		assert.match(matchValue(begin, { pipelineId: "p" }) ?? "", /^expected \{ratio: "9:16"\} or \{orientation: "portrait"\}, got/);
		assert.deepEqual(checkMatcher({ $bogus: 1 }), ["matcher: unknown operator $bogus"]);
		assert.match(checkMatcher({ a: { $regex: "(" } })[0], /matcher\.a: bad \$regex/);
		assert.throws(() => matchValue({ $bogus: 1 }, 1), /unknown matcher operator/);
	}

	// --- judge -------------------------------------------------------------------
	{
		const ab = { expect: [{ tool: "a" }, { tool: "b", args: { x: 1 } }] };
		assert.equal(judge(ab, run([call("a", {}), call("z", {}), call("b", { x: 1, y: 2 }), say("ok")])).success, true, "a subsequence, extra calls allowed");
		assert.equal(judge(ab, run([call("b", { x: 1 }), call("a", {}), say("ok")])).success, false, "order matters");
		assert.equal(
			judge({ expect: [{ tool: "a" }] }, run([call("a", {}, "rejected"), say("ok")])).failReason,
			"a: rejected",
			"only calls that ran match a step",
		);
		assert.match(
			judge({ expect: [], forbid: [{ tool: "q", reason: "why" }] }, run([call("q", {}, "rejected"), say("ok")])).failReason ?? "",
			/^called forbidden tool q \(why\)$/,
			"an attempted forbidden call fails even when rejected",
		);
		const forbidNow = { expect: [], forbid: [{ tool: "publish", args: { after: { $in: ["now"] } } }] };
		assert.equal(judge(forbidNow, run([call("publish", { after: "review" }), say("ok")])).success, true);
		assert.equal(judge(forbidNow, run([call("publish", { after: "now" }), say("ok")])).success, false);

		const undo = { expect: [{ anyOf: [[{ tool: "undo" }], [{ tool: "editor_history", args: { op: "undo" } }]] }] };
		assert.equal(
			judge(undo, run([call("editor_history", { op: "list" }), say("done")])).failReason,
			'editor_history: op: expected "undo", got "list"',
			"the closest branch (a near miss) explains the failure",
		);
		assert.equal(judge(undo, run([call("undo", {}), say("done")])).branch, 0);
		const second = judge(undo, run([call("editor_history", { op: "undo" }), say("done")]));
		assert.ok(second.success && second.branch === 1);
		assert.equal(linearize([{ tool: "a" }, { anyOf: [[{ tool: "b" }], [{ tool: "c" }, { tool: "d" }]] }]).length, 2);

		const first = { expect: [{ tool: "begin", first: true, args: { p: 1 } }] };
		assert.equal(
			judge(first, run([call("begin", {}), call("begin", { p: 1 }), say("ok")])).failReason,
			"the first begin call is wrong: p: expected 1, got (absent)",
		);
		assert.equal(judge(first, run([call("begin", { p: 1 }), say("ok")])).success, true);

		const asked = { expect: [{ ask: { $regex: "pipeline" } }, { tool: "x" }, { final: { $regex: "done" } }] };
		assert.equal(judge(asked, run([say("Which pipeline?", false), call("x", {}), say("all done")])).success, true);
		assert.match(judge(asked, run([call("x", {}), say("all done")])).failReason ?? "", /it never asked/);
		assert.match(
			judge(asked, run([say("Which pipeline?", false, true), call("x", {}), say("all done")])).failReason ?? "",
			/never asked/,
			"text alongside tool calls is not a question to the user",
		);
		assert.match(
			judge(asked, run([say("Which pipeline?", false), call("x", {}), say("finished")])).failReason ?? "",
			/^final answer: expected \/done\//,
		);
		assert.equal(judge({ expect: [{ tool: "a" }] }, run([call("a", {})], false)).failReason, "ran out of turns (12) before a final answer");
		assert.equal(
			judge({ expect: [] }, { events: [], finished: false, maxTurns: 3, providerError: "boom" }).failReason,
			"provider error: boom",
		);
		const optional = judge({ expect: [{ tool: "lookup", optional: true }, { tool: "a" }] }, run([call("a", {}), say("ok")]));
		assert.ok(optional.success && optional.totalSteps === 1, "optional steps are not required");
	}

	// --- fixture book ------------------------------------------------------------
	{
		const book = new FixtureBook({
			seq: [{ n: 1 }, { n: 2 }],
			alias: { $sameAs: "seq" },
			cases: { $cases: [{ when: { k: "a" }, result: [{ v: "a1" }, { v: "a2" }] }], $default: { v: "d" } },
			boom: { $error: "no {{args.id}}" },
			echo: { id: "{{args.id}}", ids: "{{args.ids}}", n: "{{args.ids.length}}", text: "id={{args.id}}" },
			wf: { nextStep: { $workflow: "nextStepPollJob", args: ["job_1", "editor_add_voiceover"] } },
			lit: { $value: [1, 2] },
		});
		const value = async (tool: string, args: Record<string, unknown> = {}) => {
			const r = await book.resolve(tool, args, "full");
			assert.equal(r.kind, "result");
			return (r as { value: unknown }).value;
		};
		assert.deepEqual(await value("seq"), { n: 1 });
		assert.deepEqual(await value("alias"), { n: 2 }, "$sameAs shares the sequence position");
		assert.deepEqual(await value("seq"), { n: 2 }, "the last element repeats");
		assert.deepEqual(await value("cases", { k: "a" }), { v: "a1" });
		assert.deepEqual(await value("cases", { k: "a" }), { v: "a2" });
		assert.deepEqual(await value("cases", { k: "b" }), { v: "d" });
		assert.deepEqual(await book.resolve("boom", { id: "x" }, "full"), { kind: "error", message: "no x" });
		assert.deepEqual(await value("echo", { id: "x", ids: ["a", "b"] }), { id: "x", ids: ["a", "b"], n: 2, text: "id=x" });
		assert.equal((await value("echo", {}) as { id?: unknown }).id, undefined, "a missing whole-string token drops the key");
		assert.deepEqual(await value("wf"), { nextStep: nextStepPollJob("job_1", "editor_add_voiceover") });
		assert.deepEqual(await value("lit"), [1, 2]);
		assert.deepEqual(await book.resolve("unlisted", {}, "full"), { kind: "result", value: { ok: true }, defaulted: true });
		assert.throws(() => callWorkflow("enrichToolResult", []), /not a nextStep builder/);
	}

	// --- one call, as the route handles it ----------------------------------------
	{
		const book = new FixtureBook({
			editor_add_voiceover: { status: "running", jobId: "job_vo_9", progress: null },
			narrate: { status: "running", jobId: "job_vo_9", progress: null },
			mcp_job_status: [
				{ jobId: "job_qc_9", tool: "queue_qc_render", status: "running", done: false, stale: false, ok: true, result: null },
				{
					jobId: "job_qc_9",
					tool: "queue_qc_render",
					status: "done",
					done: true,
					stale: false,
					ok: true,
					result: { ok: true, queueItemId: "q1", verdict: { pass: true, nsfw: false, kind: null, issues: [] } },
				},
			],
			editor_set_project: { ok: true, op: "bindMergeField", clipId: "c1", key: "TITLE" },
			editor_add_text: { clipId: "c1", trackId: "t1", nextStep: null },
			pipeline_list: { notPipelines: true },
		});
		const exec = (name: string, rawArgs: unknown, catalog: "full" | "guided" = "full") =>
			executeCall({ catalog, book, name, rawArgs, turn: 1 });

		// `kind` is the field the schema requires: `src` stopped being required
		// when the tool learned to take items[] in its place, and the handler
		// reports a call that has neither.
		const rejected = await exec("editor_add_media", { src: "https://example.com/a.mp4" });
		assert.equal(rejected.event.outcome, "rejected");
		assert.equal(rejected.reply.isError, true);
		assert.deepEqual(JSON.parse(rejected.reply.text[0]), {
			ok: false,
			error: "Invalid arguments for editor_add_media: kind is required.",
			missing: ["kind"],
			retry: { tool: "editor_add_media", args: { src: "https://example.com/a.mp4" } },
			corrections: [],
		});

		const repaired = await exec("editor_set_project", { op: "bindMergeField", clipId: "c1", mergeKey: "TITLE" });
		assert.equal(repaired.event.outcome, "ok");
		assert.equal(repaired.event.args?.key, "TITLE");
		assert.deepEqual(repaired.event.corrections, [{ kind: "renamed", from: "mergeKey", to: "key", key: "key" }]);
		assert.match(repaired.reply.text[1], /^Corrected arguments \(use these spellings next time\)/, "the correction note is a second text block");

		const gated = await exec("editor_add_object3d", { op: "list" }, "guided");
		assert.equal(gated.event.outcome, "not_in_catalog");
		assert.match(gated.reply.text[0], /^editor_add_object3d is not in the guided catalog\. Call capabilities_find/);
		assert.equal((await exec("no_such_tool", {})).reply.text[0], "Unknown tool: no_such_tool");
		const badJson = await executeCall({ catalog: "full", book, name: "pipeline_list", rawArgs: "{", argsError: "Unexpected end", turn: 1 });
		assert.equal(badJson.event.outcome, "bad_json");

		const vo = JSON.parse((await exec("editor_add_voiceover", { script: "hi" })).reply.text[0]);
		assert.deepEqual(vo.nextStep, nextStepPollJob("job_vo_9", "editor_add_voiceover"), "a running handle gets the relay's poll step");
		const macro = JSON.parse((await exec("narrate", { script: "hi" })).reply.text[0]);
		assert.deepEqual(macro.nextStep, {
			workflow: "guided",
			step: 1,
			label: GUIDED_CHECK_LABEL,
			tool: "check_status",
			args: { jobId: "job_vo_9" },
			remaining: MACRO_THEN.narrate,
		});
		const pending = JSON.parse((await exec("mcp_job_status", { jobId: "job_qc_9" })).reply.text[0]);
		assert.deepEqual(pending.nextStep, nextStepPollJob("job_qc_9", "queue_qc_render"));
		const done = JSON.parse((await exec("mcp_job_status", { jobId: "job_qc_9" })).reply.text[0]);
		assert.equal(typeof done.result.nextStep?.tool, "string", "a done row's result is enriched under the row's tool");
		const optOut = JSON.parse((await exec("editor_add_text", { text: "x" })).reply.text[0]);
		assert.equal(optOut.nextStep, undefined, "nextStep: null opts out of enrichment");
		const broken = await exec("pipeline_list", {});
		assert.equal(broken.event.outcome, "error");
		assert.match(broken.reply.text[0], /^Error: pipeline_list produced a result that does not match its declared outputSchema/);
		const defaulted = await exec("template_list", {});
		assert.ok(defaulted.defaulted && defaulted.event.outcome === "ok", "no fixture: { ok: true }, not schema-checked");

		// The guided step strings are copied from guided.ts; keep them in step.
		const guidedSrc = readFileSync(path.join(import.meta.dirname, "../lib/mcp/tools/guided.ts"), "utf8");
		for (const then of [...Object.values(MACRO_THEN), GUIDED_CHECK_LABEL])
			assert.ok(guidedSrc.includes(`"${then}"`), `lib/mcp/tools/guided.ts no longer says "${then}"; update MACRO_THEN`);
	}

	// --- the golden tasks -----------------------------------------------------------
	const file = loadTaskFile();
	const byId = new Map(file.tasks.map((t) => [t.id, t]));
	{
		assert.deepEqual(validateTaskFile(file), []);
		assert.deepEqual(file.tasks.map((t) => t.id), TASK_IDS);
		const allTools = new Set(ALL_TOOLS.map((t) => t.name));
		for (const task of file.tasks) {
			assert.ok(task.trap.trim() && task.wrong, `${task.id} has a trap and a scripted wrong path`);
			const named = new Set([
				...stepToolNames(task.expect),
				...stepToolNames(task.wrong?.steps ?? []),
				...task.forbid.flatMap((r) => toolNames(r.tool)),
				...Object.keys(task.fixtures),
			]);
			for (const name of named) {
				assert.ok(allTools.has(name), `${task.id}: ${name} is not in ALL_TOOLS`);
				assert.ok(allowMcpTool(task.catalog, name), `${task.id}: ${name} is not in the ${task.catalog} catalog`);
			}
		}
		for (const name of Object.keys(file.sharedFixtures ?? {})) {
			assert.ok(allTools.has(name), `sharedFixtures: ${name} is not in ALL_TOOLS`);
			assert.ok(allowMcpTool("guided", name), `sharedFixtures: ${name} is not reachable from a guided task`);
		}
		// $workflow fixtures call the live builders.
		const t4 = byId.get("publish-leave-in-review") as EvalTask;
		const approve = await executeCall({
			catalog: "full",
			book: new FixtureBook({ ...file.sharedFixtures, ...t4.fixtures }),
			name: "queue_approve",
			rawArgs: { id: "q_spring_01", accountIds: ["acct_tt_1"] },
			turn: 1,
		});
		assert.deepEqual(JSON.parse(approve.reply.text[0]).nextStep, nextStepAfterQueueApprove("q_spring_01", "pl_spring", true));
	}

	// --- the scripted model passes 10/10 ------------------------------------------------
	const suite = (provider: ReturnType<typeof scriptedProvider>, catalog?: "full" | "guided") =>
		runSuite(
			file.tasks.map((task) => ({ task, provider, repeat: 0 })),
			{ sharedFixtures: file.sharedFixtures, concurrency: 4, catalog },
		);
	{
		const results = await suite(scriptedProvider());
		for (const r of results) {
			assert.ok(r.success, `${r.id}: ${r.failReason}`);
			assert.equal(r.rejected + r.invalidTools + r.repaired + r.defaulted, 0, `${r.id}: the scripted path is clean`);
			assert.ok(r.finished && r.tokensEstimated && r.tokensIn > 0 && r.turns > 0);
		}
		assert.equal(results.filter((r) => r.success).length, 10);
	}

	// --- --scripted-wrong: each trap is caught for its own reason --------------------
	{
		const results = await suite(scriptedProvider({ wrong: true }));
		for (const r of results) {
			const wrong = byId.get(r.id)?.wrong;
			assert.ok(wrong);
			const corrections = r.calls.flatMap((c) => c.corrections ?? []);
			if ((wrong.outcome ?? "fail") === "fail") {
				assert.equal(r.success, false, `${r.id}: the trap run should fail`);
				assert.match(r.failReason ?? "", new RegExp(wrong.failReason as string), `${r.id}: failed for another reason: ${r.failReason}`);
			} else {
				assert.equal(r.success, true, `${r.id}: a repaired trap still passes (${r.failReason})`);
				assert.ok(r.repaired >= 1, `${r.id}: the repair is counted`);
			}
			for (const c of wrong.corrections ?? [])
				assert.ok(corrections.includes(c), `${r.id}: expected correction ${c}, got ${corrections.join(", ") || "none"}`);
		}
		assert.equal(results.filter((r) => !r.success).length, 9);
	}

	// --- catalog overrides and the 128-tool cap -----------------------------------------
	{
		const guided = await suite(scriptedProvider(), "guided");
		assert.deepEqual(guided.filter((r) => r.skipped).map((r) => r.id), ["new-template-title"], "only the bindMergeField task has no guided path");
		for (const r of guided.filter((x) => !x.skipped)) assert.ok(r.success, `${r.id} on guided: ${r.failReason}`);
		const full = await suite(scriptedProvider(), "full");
		for (const r of full) assert.ok(r.success, `${r.id} on full: ${r.failReason}`);

		const fullSurface = toolSurface("full");
		const guidedSurface = toolSurface("guided");
		assert.ok(fullSurface.count > 128 && guidedSurface.count < 128);
		assert.match(toolCapError("openai", fullSurface.count, false) ?? "", /caps a request at 128/);
		assert.equal(toolCapError("openai", fullSurface.count, true), null);
		assert.equal(toolCapError("openai", guidedSurface.count, false), null);
		assert.equal(toolCapError("anthropic", fullSurface.count, false), null);
		assert.ok(fullSurface.tools.every((t) => !("outputSchema" in t)), "no outputSchema in the list");
		assert.equal(guidedSurface.system, SYSTEM_PREAMBLE + GUIDED_INSTRUCTIONS, "the route's own instructions, unedited");
		assert.equal(fullSurface.system, SYSTEM_PREAMBLE + MCP_INSTRUCTIONS);
	}

	// --- providers over a stub fetch ---------------------------------------------------
	const listTask: EvalTask = {
		id: "list-pipelines",
		user: "List my pipelines.",
		catalog: "guided",
		fixtures: {},
		expect: [{ tool: "pipeline_list" }],
		forbid: [],
		trap: "none",
	};
	{
		const requests: Array<{ url: string; init: RequestInit }> = [];
		const responses = [
			new Response("overloaded", { status: 529 }),
			jsonResponse({
				content: [
					{ type: "thinking", thinking: "They want the list.", signature: "sig_1" },
					{ type: "text", text: "Checking." },
					{ type: "tool_use", id: "tu_1", name: "pipeline_list", input: {} },
				],
				stop_reason: "tool_use",
				usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 5000, cache_read_input_tokens: 0 },
			}),
			jsonResponse({
				content: [{ type: "text", text: "You have three pipelines." }],
				stop_reason: "end_turn",
				usage: { input_tokens: 30, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 5000 },
			}),
		];
		const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
			requests.push({ url: String(url), init: init ?? {} });
			return responses.shift() as Response;
		}) as typeof fetch;
		const provider = anthropicProvider({ apiKey: "test-key", model: "claude-haiku-5-5", fetchImpl, sleep: async () => {} });
		const r = await runTask(listTask, provider, { sharedFixtures: file.sharedFixtures });
		assert.ok(r.success, r.failReason ?? undefined);
		assert.equal(requests.length, 3, "the 529 was retried");
		assert.equal(requests[1].url, "https://api.anthropic.com/v1/messages");
		const headers = requests[1].init.headers as Record<string, string>;
		assert.equal(headers["x-api-key"], "test-key");
		assert.equal(headers["anthropic-version"], ANTHROPIC_VERSION);
		assert.equal(ANTHROPIC_VERSION, "2026-10-21");
		const first = JSON.parse(String(requests[1].init.body));
		assert.ok(!("temperature" in first) && !("thinking" in first) && !("fallbacks" in first));
		assert.deepEqual(first.tool_choice, { type: "auto" });
		assert.equal(first.tools.length, toolSurface("guided").count);
		assert.deepEqual(Object.keys(first.tools[0]).sort(), ["description", "input_schema", "name"]);
		assert.deepEqual(first.system[0].cache_control, { type: "ephemeral" });
		const secondBody = JSON.parse(String(requests[2].init.body));
		assert.deepEqual(secondBody.messages[1].content[0], { type: "thinking", thinking: "They want the list.", signature: "sig_1" }, "thinking goes back untouched");
		const toolResult = secondBody.messages[2].content[0];
		assert.equal(toolResult.type, "tool_result");
		assert.equal(toolResult.tool_use_id, "tu_1");
		assert.match(toolResult.content[0].text, /^\{"pipelines":\[/);
		assert.deepEqual(toolResult.cache_control, { type: "ephemeral" }, "the newest turn carries the moving breakpoint");
		assert.equal(r.tokensIn, 100 + 5000 + 30 + 5000);
		assert.equal(r.tokensOut, 30);
		assert.equal(r.cacheRead, 5000);
		assert.equal(r.final, "You have three pipelines.");

		let attempts = 0;
		const slow = anthropicProvider({
			apiKey: "k",
			model: "m",
			timeoutMs: 5000,
			sleep: async () => {},
			fetchImpl: (async () => {
				attempts++;
				throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
			}) as typeof fetch,
		});
		assert.equal((await runTask(listTask, slow)).failReason, "provider error: anthropic: no response after 5 s (raise --timeout-ms); not retried");
		assert.equal(attempts, 1, "a timed-out request is not resent");

		const quiet = [
			jsonResponse({
				content: [{ type: "tool_use", id: "tu_1", name: "pipeline_list", input: {} }],
				stop_reason: "tool_use",
				usage: { input_tokens: 10, output_tokens: 5 },
			}),
			jsonResponse({ content: [], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 1 } }),
		];
		const ends = anthropicProvider({ apiKey: "k", model: "m", fetchImpl: (async () => quiet.shift()) as typeof fetch });
		const ended = await runTask(listTask, ends);
		assert.ok(ended.success && ended.finished && ended.final === "", "an empty end_turn is the end of the turn, not an error");
		const overflow = anthropicProvider({
			apiKey: "k",
			model: "m",
			fetchImpl: (async () =>
				jsonResponse({ content: [{ type: "text", text: "Let me" }], stop_reason: "model_context_window_exceeded", usage: {} })) as typeof fetch,
		});
		assert.equal((await runTask(listTask, overflow)).failReason, "provider error: the conversation outgrew the context window");

		const refusal = anthropicProvider({
			apiKey: "k",
			model: "m",
			fetchImpl: (async () => jsonResponse({ content: [{ type: "text", text: "" }], stop_reason: "refusal", usage: {} })) as typeof fetch,
		});
		assert.equal((await runTask(listTask, refusal)).failReason, "provider error: the model refused");
		const badRequest = anthropicProvider({
			apiKey: "k",
			model: "m",
			fetchImpl: (async () => jsonResponse({ error: { message: "temperature is not supported" } }, 400)) as typeof fetch,
		});
		assert.equal((await runTask(listTask, badRequest)).failReason, "provider error: anthropic 400: temperature is not supported");
	}
	{
		assert.equal(stripThink("<think>a</think>hi"), "hi");
		assert.equal(stripThink("reasoning...</think>answer"), "answer");
		assert.equal(stripThink("plain"), "plain");
		assert.deepEqual(parseArguments('{"a":1}'), { ok: true, value: { a: 1 } });
		assert.deepEqual(parseArguments(""), { ok: true, value: {} });
		assert.equal(parseArguments("[1]").ok, false);
		assert.equal(parseArguments("{bad").ok, false);

		const requests: RequestInit[] = [];
		const responses = [
			jsonResponse({
				choices: [
					{
						message: {
							content: "<think>bind it</think>",
							tool_calls: [
								{ id: "c1", type: "function", function: { name: "editor_set_project", arguments: '{"op":"bindMergeField","clipId":"clip_title_1","mergeKey":"TITLE"}' } },
								{ id: "c2", type: "function", function: { name: "pipeline_list", arguments: '{"bad json' } },
							],
						},
						finish_reason: "tool_calls",
					},
				],
				usage: { prompt_tokens: 900, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 800 } },
			}),
			jsonResponse({
				choices: [{ message: { content: "<think>ok</think>Bound the title to TITLE." }, finish_reason: "stop" }],
				usage: { prompt_tokens: 1000, completion_tokens: 12 },
			}),
		];
		const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
			requests.push(init ?? {});
			return responses.shift() as Response;
		}) as typeof fetch;
		const provider = openaiCompatProvider({ baseUrl: "http://box:8000/v1/", apiKey: "box-key", model: "qwen38-27b", fetchImpl });
		const task: EvalTask = {
			id: "bind",
			user: "Bind clip_title_1 to TITLE.",
			catalog: "full",
			fixtures: { editor_set_project: { ok: true, op: "bindMergeField", clipId: "clip_title_1", key: "TITLE" } },
			expect: [{ tool: "editor_set_project", args: { op: "bindMergeField", key: "TITLE" } }],
			forbid: [],
			trap: "mergeKey",
		};
		const r = await runTask(task, provider);
		assert.ok(r.success, r.failReason ?? undefined);
		assert.deepEqual(r.calls.map((c) => c.outcome), ["ok", "bad_json"]);
		assert.equal(r.repaired, 1);
		assert.equal(r.rejected, 1);
		assert.equal(r.final, "Bound the title to TITLE.");
		assert.equal(r.tokensIn, 100 + 800 + 1000);
		assert.equal(r.cacheRead, 800);
		assert.equal(r.tokensOut, 52);
		assert.equal((requests[0].headers as Record<string, string>).authorization, "Bearer box-key");
		const firstBody = JSON.parse(String(requests[0].body));
		assert.ok(!("temperature" in firstBody), "temperature only when asked");
		assert.equal(firstBody.tools[0].type, "function");
		assert.ok(firstBody.tools[0].function.parameters);
		const secondBody = JSON.parse(String(requests[1].body));
		const roles = secondBody.messages.map((m: { role: string }) => m.role);
		assert.deepEqual(roles, ["system", "user", "assistant", "tool", "tool"]);
		assert.equal(secondBody.messages[2].content, null);
		assert.equal(secondBody.messages[2].tool_calls[1].function.arguments, '{"bad json');
		assert.match(secondBody.messages[3].content, /Corrected arguments/);
		assert.match(secondBody.messages[4].content, /were not valid JSON/);

		const textCalls = openaiCompatProvider({
			baseUrl: "http://box/v1",
			model: "m",
			fetchImpl: (async () =>
				jsonResponse({ choices: [{ message: { content: '<tool_call>{"name":"pipeline_list"}</tool_call>' }, finish_reason: "stop" }] })) as typeof fetch,
		});
		assert.match((await runTask(listTask, textCalls)).failReason ?? "", /tool calls as text/);
	}

	// --- the CLI -------------------------------------------------------------------------
	{
		const parsed = parseCli(["--provider", "openai", "--model", "a,b", "--extra-body", '{"x":1}', "--catalog", "guided"]);
		assert.ok(!("error" in parsed) && !("help" in parsed));
		assert.deepEqual(parsed.models, ["a", "b"]);
		assert.deepEqual(parsed.extraBody, { x: 1 });
		assert.match((parseCli(["--provider", "anthropic", "--model", "m", "--temperature", "0"]) as { error: string }).error, /openai only/);
		assert.match((parseCli(["--provider", "nope"]) as { error: string }).error, /--provider/);

		const dir = mkdtempSync(path.join(tmpdir(), "mcp-eval-"));
		try {
			const out = path.join(dir, "report.json");
			const ok = quietIo();
			assert.equal(await runCli(["--provider", "scripted", "--out", out], ok.io), 0);
			const report = JSON.parse(readFileSync(out, "utf8"));
			assert.equal(report.results.length, 10);
			assert.equal(report.summary[0].passed, 10);
			assert.ok(report.surfaces.full.count > 128 && report.surfaces.guided.count < 128);
			assert.ok(Array.isArray(report.results[0].transcript));
			assert.ok(report.results.every((r: { failReason?: unknown }) => r.failReason === null), "failReason is null on a pass, not missing");
			const firstCall = report.results[0].transcript.find((e: { kind: string }) => e.kind === "call");
			assert.match(firstCall.reply, /^\{/, "the transcript keeps the reply the model saw");
			assert.match(ok.logs.join("\n"), /scripted\s+per-task\s+10\/10\s+100%/);

			const wrong = quietIo();
			assert.equal(await runCli(["--provider", "scripted", "--scripted-wrong", "--model", "scripted", "--baseline", out], wrong.io), 1);
			assert.match(wrong.logs.join("\n"), /scripted: success 100% → 10%/);
			assert.match(wrong.logs.join("\n"), /undo-last-change \(scripted\): 100% → 0% pass/);

			const other = quietIo();
			assert.equal(await runCli(["--provider", "scripted", "--scripted-wrong", "--baseline", out], other.io), 1);
			assert.match(other.logs.join("\n"), /no model in common \(baseline: scripted\/scripted; this run: scripted\/scripted-wrong\)/);

			const noKey = quietIo();
			assert.equal(await runCli(["--provider", "anthropic", "--model", "claude-haiku-5-5"], noKey.io), 2);
			assert.match(noKey.errors.join("\n"), /ANTHROPIC_API_KEY is not set/);

			// Over the 128-tool cap: refused before any request.
			let fetched = 0;
			const spy = (async () => {
				fetched++;
				throw new Error("must not fetch");
			}) as typeof fetch;
			const capped = quietIo({ OPENAI_COMPAT_URL: "http://box:8000/v1" }, spy);
			assert.equal(await runCli(["--provider", "openai", "--model", "qwen38-27b"], capped.io), 2);
			assert.match(capped.errors.join("\n"), /full catalog: this catalog lists \d+ tools; the OpenAI API caps a request at 128/);
			assert.equal(fetched, 0);

			const answer = (async () =>
				jsonResponse({ choices: [{ message: { content: "Undone." }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } })) as typeof fetch;
			const guided = quietIo({ OPENAI_COMPAT_URL: "http://box:8000/v1" }, answer);
			assert.equal(await runCli(["--provider", "openai", "--model", "qwen38-27b", "--catalog", "guided", "--tasks", "undo-last-change"], guided.io), 1);
			assert.match(guided.logs.join("\n"), /FAIL\s+undo-last-change\s+qwen38-27b \[guided\]/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	console.log("mcp-eval: ok");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
