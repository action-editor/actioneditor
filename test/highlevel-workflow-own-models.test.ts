/**
 * A HighLevel workflow's captions, clip ideas and translations with no AI key of the location's or its
 * agency's: the open models on their own machine write them, on their account there, and nobody pays
 * this site (integrations/highlevel-workflows/backends.ts keyWrites, writtenByMachine).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import { handleActionCall, performAction } from "../integrations/highlevel-workflows/actions";
import { type BackendRow, isOwnModelsChoice, keyWrites, parseBackendChoice, pickBackends, writtenByMachine } from "../integrations/highlevel-workflows/backends";
import { classifyInvoke } from "../integrations/highlevel-workflows/logic";
import { MACHINE_TRANSLATE_CHARACTERS, TRANSLATE_LANGUAGES_ARG } from "../lib/fleet/machine-translate";
import { OWN_MACHINE_LANGUAGE_ARG } from "../lib/fleet/own-machine-language";
import { WORKFLOW_MACHINE_ARG, workflowMachineOf } from "../lib/fleet/workflow-stamp";
import { machineWriterNote, WORKFLOW_KEY_ARG, workflowKeyRef } from "../lib/llm/own-keys/job-tools";
import { runScheduledCallNow } from "../lib/mcp/scheduled-calls-edit";
import { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } from "../lib/site/settings";
import { TRANSLATE_TEXT_MAX } from "../workers/ai-image-video/src/translate-box.mjs";
import { fakeTables } from "./helpers/fake-tables";

process.env.GHL_WORKFLOW_ACTION_SECRET ??= "workflow-secret-for-tests";

type Row = Record<string, unknown>;

const HF: BackendRow = { scope: "company", provider: "huggingface", status: "ok" };
const CLORE: BackendRow = { scope: "location", provider: "clore", status: "ok" };
const CLAUDE: BackendRow = { scope: "company", provider: "anthropic", status: "ok" };
const ENGLISH = "Our new menu starts on Monday, and every table gets a free dessert this week.";
const SOURCE = { id: "s1", user_id: "u1", source: "project", source_id: "f1", url: "https://f/a.mp4", media_type: "video", name: "A" };

beforeEach(() => setSiteSettingsSnapshot(SITE_SETTING_DEFAULTS));

/** One call of a step at loc1, whose agency is co1, and what it queued. */
async function step(action: string, data: Row, rows: BackendRow[], over: Row = {}) {
	const calls: Array<{ tool: string; args: Row; opts: Row }> = [];
	const db = fakeTables({ ghl_workflow_runs: [], ghl_workflow_limits: [], ghl_workflow_paid: [], paid_runs: [], mcp_jobs: [], library_items: [SOURCE], ...((over.tables as Record<string, Row[]>) ?? {}) });
	const out = await handleActionCall(action, { data, extras: { locationId: "loc1", workflowId: "wf1", contactId: "c1" } }, {
		supabase: db.client,
		locations: async () => new Map([["loc1", { locationId: "loc1", locationRowId: "row1", companyId: "co1", primaryUserId: "u1", userIds: new Set(["u1"]), shared: false }]]),
		backends: async () => rows,
		payer: async () => (over.payer as "agency" | "location") ?? "agency",
		invoke: (async (_user: string, call: { tool: string; args: Row }, opts: Row) => {
			calls.push({ ...call, opts });
			return { status: 200, body: { result: { status: "running", jobId: "j1" } } };
		}) as never,
		translate: async (ref, _text, target) => `[${ref.provider} ${target}]`,
	});
	return { answer: out.body as Row & { branchId: string; reason: string }, calls, db };
}

test("an AI key of theirs writes where there is one: the one a step names, or the one Automatic takes", () => {
	assert.equal(keyWrites("auto", [HF]), false);
	assert.equal(keyWrites(undefined, [HF, CLAUDE]), true);
	assert.equal(keyWrites("", [CLAUDE]), true);
	assert.equal(keyWrites("auto", [{ ...CLAUDE, status: "needs_reconnect" }, HF]), false, "Automatic passes over a key that needs connecting again");
	assert.equal(keyWrites("auto", [{ ...CLAUDE, keyId: "a1b2c3d4e5", keyName: "Marketing" }, HF]), false, "Automatic never takes a named key");
	// A named one that is not there is refused further on (pickBackends): it is never replaced by the machine's models.
	assert.equal(keyWrites("company:openai", [HF]), true);
	assert.equal(keyWrites("nonsense", [HF]), true);
	for (const own of ["own", " Own ", { label: "No AI key", value: "own" }]) {
		assert.equal(isOwnModelsChoice(own), true);
		assert.equal(keyWrites(own, [HF, CLAUDE]), false);
	}
	for (const other of ["", "auto", "paid", "company:anthropic", null, undefined, {}]) assert.equal(isOwnModelsChoice(other), false, String(other));
	assert.equal(parseBackendChoice("own"), "invalid", "it names no connection");
	assert.deepEqual(writtenByMachine(["writing", "render"]), ["render"]);
	assert.deepEqual(writtenByMachine(["writing"]), ["render"]);
	assert.deepEqual(writtenByMachine(["voice", "media"]), ["voice", "media"]);
});

test("where neither a key nor a machine is there, the step says what would do", () => {
	const refusal = (needs: Parameters<typeof pickBackends>[0], rows: BackendRow[], choice: Row = {}) => {
		const out = pickBackends(needs, rows, undefined, { ownModels: true, ...choice });
		return "refusal" in out ? out.refusal : JSON.stringify(out.picks);
	};
	const CONNECT = "Connect one under Workflows in Action Editor's HighLevel settings.";
	assert.equal(refusal(["writing"], []), `This needs a backend for writing (an AI key, or a machine: Hugging Face, Clore or SaladCloud). ${CONNECT}`);
	assert.equal(refusal(["writing", "render"], []), `This needs a backend for writing (a machine: Hugging Face, Clore or SaladCloud). ${CONNECT}`);
	const NAMED = " Named keys are used only by a step that chooses one: choose it in this step instead of Automatic.";
	const named = (r: BackendRow): BackendRow => ({ ...r, keyId: "a1b2c3d4e5", keyName: "Client A" });
	assert.ok(refusal(["writing"], [named(CLAUDE)]).endsWith(NAMED), "a named key would do for a text");
	assert.ok(refusal(["writing"], [named(HF)]).endsWith(NAMED));
	assert.ok(refusal(["writing", "render"], [named(HF)]).endsWith(NAMED));
	assert.ok(!refusal(["writing", "render"], [named(CLAUDE)]).endsWith(NAMED), "for a caption a key alone would not");
	assert.equal(refusal(["writing", "render"], [HF, CLORE]), JSON.stringify([{ kind: "render", provider: "huggingface", scope: "company" }]), "one machine for both");
	// The step's own choice of machine holds for the writing too.
	assert.equal(refusal(["writing", "render"], [HF, CLORE], { machine: { scope: "location", provider: "clore" } }), JSON.stringify([{ kind: "render", provider: "clore", scope: "location" }]));
	assert.match(refusal(["writing", "render"], [HF], { machine: { scope: "location", provider: "salad" } }), /SaladCloud machines, chosen in this step, is not connected/);
	assert.match(refusal(["writing", "render"], [HF, CLAUDE], { machine: { scope: "company", provider: "anthropic" } }), /cannot do writing \(a machine: Hugging Face, Clore or SaladCloud\)/);
});

test("with a Hugging Face account or rented machines and no AI key, a caption, clip ideas and a translation are each one job on their machine, which nobody pays this site for", async () => {
	const steps: Array<[string, Row, string]> = [
		["write_social_copy", { videoId: "v1" }, "generate_social_meta"],
		["write_social_copy", { videoId: "v1", aiKey: "auto", runOn: "auto" }, "generate_social_meta"],
		["generate_clip_ideas", { sourceId: "f1", count: "3" }, "clip_generate_ideas"],
		["translate", { text: ENGLISH, languages: ["es", "en", "fr"] }, "translate"],
	];
	// A pool is several machines: any of them takes the job, so it names none.
	for (const [row, machine, only] of [[HF, "wf-hfspace-c-co1", "wf-hfspace-c-co1"], [CLORE, "wf-clore-l-loc1-editor", undefined]] as const) {
		for (const [action, data, tool] of steps) {
			const { answer, calls, db } = await step(action, data, [row]);
			const what = `${machine} ${action}`;
			assert.deepEqual([answer.branchId, answer.status, answer.jobId, calls.length], ["done", "running", "j1", 1], `${what}: ${answer.reason}`);
			const [{ args }] = calls;
			assert.deepEqual([calls[0].tool, workflowMachineOf(args, "u1"), args.__instanceId, args.__workerOnly], [tool, machine, only, true], what);
			assert.deepEqual([WORKFLOW_KEY_ARG in args, args[OWN_MACHINE_LANGUAGE_ARG]], [false, tool === "translate" ? undefined : true], what);
			if (tool === "translate") assert.deepEqual([args.text, args.source, args.target, args[TRANSLATE_LANGUAGES_ARG]], [ENGLISH, "en", "es", ["es", "fr"]], what);
			assert.deepEqual([db.tables.paid_runs.length, (db.tables.ghl_workflow_runs[0].result as Row | null)?.charge], [0, undefined], what);
		}
	}
	// Their machines are theirs: a location its agency bills has to connect one of its own.
	const billed = await step("write_social_copy", { videoId: "v1" }, [HF], { payer: "location" });
	assert.deepEqual([billed.answer.branchId, billed.calls.length], ["limit_reached", 0]);
	assert.match(billed.answer.reason, /writing \(a machine: Hugging Face, Clore or SaladCloud\)/);
});

test("a key of theirs writes on Automatic as before, and No AI key gives the step to the machine all the same", async () => {
	const rows = [HF, CLAUDE];
	const keyed = await step("write_social_copy", { videoId: "v1" }, rows);
	assert.deepEqual(workflowKeyRef(keyed.calls[0].args, "u1"), { scope: "company", id: "co1", provider: "anthropic" });
	assert.ok(!(OWN_MACHINE_LANGUAGE_ARG in keyed.calls[0].args));
	const translated = await step("translate", { text: ENGLISH, languages: ["es", "fr"] }, rows);
	assert.deepEqual([translated.answer.results, translated.calls.length], [[{ language: "es", text: "[anthropic es]" }, { language: "fr", text: "[anthropic fr]" }], 0]);

	for (const aiKey of ["own", { label: "No AI key", value: "own" }]) {
		const own = await step("write_social_copy", { videoId: "v1", aiKey }, rows);
		assert.deepEqual([WORKFLOW_KEY_ARG in own.calls[0].args, own.calls[0].args[OWN_MACHINE_LANGUAGE_ARG], workflowMachineOf(own.calls[0].args, "u1")], [false, true, "wf-hfspace-c-co1"]);
		const byMachine = await step("translate", { text: ENGLISH, languages: ["es"], aiKey }, rows);
		assert.deepEqual([byMachine.calls.map((c) => c.tool), workflowMachineOf(byMachine.calls[0].args, "u1")], [["translate"], "wf-hfspace-c-co1"]);
	}
	// A key the step names and that is not there is refused, not made up for by the machine.
	const gone = await step("write_social_copy", { videoId: "v1", aiKey: "company:openai" }, rows);
	assert.deepEqual([gone.answer.branchId, gone.calls.length], ["limit_reached", 0]);
	assert.match(gone.answer.reason, /chosen in this step, is not connected/);
	// With only a key, No AI key has nothing to write it.
	const none = await step("translate", { text: ENGLISH, languages: ["es"], aiKey: "own" }, [CLAUDE]);
	assert.deepEqual([none.answer.branchId, none.calls.length], ["limit_reached", 0]);
	assert.match(none.answer.reason, /writing \(an AI key, or a machine: Hugging Face, Clore or SaladCloud\)/);
});

test("a translation on their machine: read before it is queued, and only what is left to make is", async () => {
	const at = (data: Row) => step("translate", { text: ENGLISH, languages: ["es"], ...data }, [HF]);
	for (const [data, reason] of [
		[{ text: " " }, "Text is required. Nothing was run."],
		[{ languages: [] }, "Pick at least one language. Nothing was run."],
		[{ text: "Zumba" }, "Which language this text is in could not be told for certain. Choose it under From in the step. Nothing was run."],
		[{ text: "a ".repeat(4_001) + "b" }, "A translation without an AI key takes at most 8,000 characters, and this text has 8,003. Shorten it, or use an AI key. Nothing was run."],
	] as Array<[Row, string]>) {
		const { answer, calls } = await at(data);
		assert.deepEqual([answer.branchId, answer.reason, calls.length], ["failed", reason, 0]);
	}
	for (const [data, reason] of [[{ languages: ["tlh"] }, /^A translation without an AI key is into English, .* only\. Nothing was run\.$/], [{ source: "tlh" }, /^A translation without an AI key is from English, .* only\. Pick one of them, or leave From empty\. Nothing was run\.$/]] as const) {
		const { answer, calls } = await at(data);
		assert.deepEqual([answer.branchId, calls.length], ["failed", 0]);
		assert.match(answer.reason, reason);
	}
	// Nothing to make: given back as it is, with no job. A machine is not woken for it.
	const same = await at({ languages: ["en"] });
	assert.deepEqual([same.answer.branchId, same.answer.text, same.answer.status, same.calls.length], ["done", ENGLISH, undefined, 0]);
	const thumb = await at({ text: "👍", languages: ["es", "fr"] });
	assert.deepEqual([thumb.answer.branchId, thumb.answer.results, thumb.calls.length], ["done", ["es", "fr"].map((language) => ({ language, text: "👍" })), 0]);

	assert.equal(MACHINE_TRANSLATE_CHARACTERS, TRANSLATE_TEXT_MAX, "a machine cuts a longer text off");
});

test("a saved caption call runs on their machine's models too, and the word for it goes on only beside a machine", async () => {
	const saved = { scheduled_tool_calls: [{ id: "call1", user_id: "u1", tool: "generate_social_meta", status: "scheduled" }] };
	const { answer, calls } = await step("run_saved_call", { scheduledId: "call1" }, [HF], { tables: saved });
	assert.deepEqual([answer.branchId, answer.status, calls.length], ["done", "running", 1], answer.reason);
	const [{ tool, args }] = calls;
	assert.deepEqual([tool, args[OWN_MACHINE_LANGUAGE_ARG], workflowMachineOf(args, "u1"), WORKFLOW_KEY_ARG in args], ["scheduled_call", true, "wf-hfspace-c-co1", false]);
	// One that writes nothing carries no such word.
	const seen: Row[] = [];
	await performAction("run_saved_call", { scheduledId: "call1" }, "u1", {
		supabase: fakeTables({}).client,
		invoke: (async (_user: string, call: { args: Row }) => {
			seen.push(call.args);
			return { status: 200, body: { result: { ok: true } } };
		}) as never,
		ownModels: true,
		workflowMachine: "wf-hfspace-c-co1",
		savedTool: "template_render_video",
	});
	assert.ok(!(OWN_MACHINE_LANGUAGE_ARG in seen[0]));

	// The tool that runs it hands both on to the saved call's own job.
	const kept: Row = { id: "call1", user_id: "u1", tool: "generate_social_meta", args: { queueItemId: "v1" }, status: "scheduled", scheduled_for: "2026-12-01T13:00:00.000Z" };
	const stamps = { [WORKFLOW_MACHINE_ARG]: "stamp", [OWN_MACHINE_LANGUAGE_ARG]: true };
	let sent: Row = {};
	await runScheduledCallNow(fakeTables({ scheduled_tool_calls: [kept] }).client, "u1", "call1", async (_user, _tool, given) => {
		sent = given;
		return { status: 200, body: { result: { status: "running", jobId: "j1" } } };
	}, stamps);
	assert.deepEqual(sent, { queueItemId: "v1", ...stamps });
	const source = readFileSync(new URL("../lib/mcp/tools/schedule.ts", import.meta.url), "utf8");
	assert.match(source, /if \(stamps\.__workflowMachine !== undefined && args\[OWN_MACHINE_LANGUAGE_ARG\] === true\) stamps\[OWN_MACHINE_LANGUAGE_ARG\] = true;/);
});

test("a saved call that has only started holds its step until its job ends", () => {
	assert.deepEqual(classifyInvoke({ status: 200, body: { result: { ok: true, status: "started", jobId: "j7" } } }), { kind: "running", jobId: "j7" });
	assert.deepEqual(classifyInvoke({ status: 200, body: { result: { ok: true, status: "done" } } }).kind, "done");
	assert.deepEqual(classifyInvoke({ status: 200, body: { result: { ok: true, status: "started" } } }).kind, "done", "with no job there is nothing to wait for");
});

test("when their machine's model fails, the step says that and not that a payment was spared", () => {
	const at = (instance: string) => machineWriterNote({ [WORKFLOW_MACHINE_ARG]: { instance } });
	assert.equal(at("wf-hfspace-c-co1"), "The language model on the machine this step ran on could not be used, so nothing was written. Run the step again, or give it an AI key.");
	assert.equal(at("wf-hfspace-c-house"), "Action Editor's AI could not be used. Nothing was charged.");
	for (const none of [undefined, null, {}, { [WORKFLOW_MACHINE_ARG]: "copied" }]) assert.equal(machineWriterNote(none as never), at("wf-clore-l-loc1-editor-3"));
});
