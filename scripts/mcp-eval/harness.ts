/**
 * scripts/mcp-eval/harness.ts — Offline agent-loop harness for the MCP tool
 * surface: does a change to a tool description, schema, nextStep or the
 * server instructions help or hurt a given model?
 *
 * A model runs against the real `tools/list` (listToolDescriptors, full or
 * guided catalog, no outputSchema) and the real server instructions. Tool
 * calls go through the same steps the route takes (catalog gate, argument
 * repair with validateToolArgs, the rejection body, the correction note,
 * output-schema check), but results come from per-task fixtures instead of
 * the browser, Supabase or a GPU. The server enrichment a real call would get
 * is applied to fixture results with the real workflow.ts builders:
 *   - a running handle gets `nextStepPollJob` (or the guided check_status
 *     step for a macro), as the relay and guided.ts attach it;
 *   - a browser tool's finished result goes through `enrichToolResult`, as
 *     finalizeGenerateImageResult does;
 *   - the `result` of a done mcp_job_status / check_status row is enriched
 *     under the row's `tool`, as the persist step does.
 * A fixture that sets `nextStep: null` opts out.
 *
 * Fixture specs (tool name → spec):
 *   result            returned as-is ({{args.x}} is replaced from the call)
 *   [r1, r2, …]       one per call, the last repeats
 *   {$cases: [{when, result}], $default}   first `when` matching the args
 *   {$sameAs: "tool"} share another tool's spec and its sequence position
 *   {$error: "msg"}   the tool throws (the model sees `Error: msg`)
 *   {$live: true}     run the real server handler (pure handlers only)
 *   {$value: v}       v literally (for an array root)
 *   {$workflow: "nextStepAfterX", args: [...]} anywhere inside a result is
 *                     replaced by that workflow.ts builder's output (null → undefined)
 * A tool with no fixture returns { ok: true }.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import { GUIDED_INSTRUCTIONS, MCP_INSTRUCTIONS } from "../../app/api/mcp/route";
import { GUIDED_MACRO_TOOL_NAMES } from "../../lib/mcp/guided-names";
import { allowMcpTool } from "../../lib/mcp/link-catalog";
import { getTool, listToolDescriptors } from "../../lib/mcp/registry";
import type { McpToolContext, ToolDef } from "../../lib/mcp/types";
import { describeCorrections, validateToolArgs } from "../../lib/mcp/validate-args";
import * as workflow from "../../lib/mcp/workflow";
import {
	type CallEvent,
	type CallOutcome,
	type Correction,
	checkMatcher,
	type ExpectStep,
	type ForbidRule,
	isAnyOfStep,
	isAskStep,
	isFinalStep,
	isToolStep,
	judge,
	type LinearStep,
	linearize,
	matchValue,
	stepToolNames,
	type ToolStep,
	type TranscriptEvent,
	toolNames,
} from "./judge";

export type EvalCatalog = "full" | "guided";
export type FixtureSpec = unknown;

export interface WrongPath {
	/** What the scripted model does under --scripted-wrong. */
	steps: ExpectStep[];
	/** fail (default): the judge must fail the run; repaired: it passes with these corrections. */
	outcome?: "fail" | "repaired";
	/** A regex the judge's failReason must match. */
	failReason?: string;
	/** Corrections the run must record, as `key: from→to` (enum, coerced) or `from→to` (renamed). */
	corrections?: string[];
}

export interface EvalTask {
	id: string;
	user: string;
	catalog: EvalCatalog;
	fixtures: Record<string, FixtureSpec>;
	expect: ExpectStep[];
	forbid: ForbidRule[];
	maxTurns?: number;
	/** The mistake this task is built to catch. */
	trap: string;
	/** Canned user replies, one per question the model asks (a reply containing "?" ). */
	replies?: string[];
	wrong?: WrongPath;
}

export interface TaskFile {
	$comment?: string;
	sharedFixtures?: Record<string, FixtureSpec>;
	tasks: EvalTask[];
}

export const DEFAULT_MAX_TURNS = 12;
export const OPENAI_TOOL_CAP = 128;
export const DEFAULT_TASKS_FILE = path.join(import.meta.dirname, "tasks.json");

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return !!v && typeof v === "object" && !Array.isArray(v);
}

// ─── tool surface ────────────────────────────────────────────────────────────

export interface ToolDescriptor {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export interface ToolSurface {
	catalog: EvalCatalog;
	/** The server's instructions, framed the way an MCP client puts them in the system prompt. */
	system: string;
	tools: ToolDescriptor[];
	count: number;
	/** JSON bytes of the tool list. */
	bytes: number;
	systemBytes: number;
	/** sha256 of tools + system, first 12 hex chars: changes with any description or schema. */
	sha: string;
}

const surfaces = new Map<EvalCatalog, ToolSurface>();

/** Claude Code's framing for server instructions; the rest of a client's system prompt is not modelled. */
export const SYSTEM_PREAMBLE =
	"# MCP Server Instructions\n\nThe following MCP servers have provided instructions for how to use their tools and resources:\n\n## extensible-content\n";

/**
 * What a non-admin connection sees: `tools/list` without livestream/support
 * tools or outputSchema, and the catalog's instructions. (The full catalog's
 * initialize also appends a livestream paragraph that is not exported from
 * the route; it is about livestream_* tools only.)
 */
export function toolSurface(catalog: EvalCatalog): ToolSurface {
	const cached = surfaces.get(catalog);
	if (cached) return cached;
	const tools: ToolDescriptor[] = listToolDescriptors({
		catalog,
		includeLivestream: false,
		advertiseOutputSchema: false,
	}).map((t) => ({
		name: t.name,
		description: t.description,
		inputSchema: t.inputSchema as unknown as Record<string, unknown>,
	}));
	const instructions = catalog === "guided" ? GUIDED_INSTRUCTIONS : MCP_INSTRUCTIONS;
	const system = `${SYSTEM_PREAMBLE}${instructions}`;
	const json = JSON.stringify(tools);
	const surface: ToolSurface = {
		catalog,
		system,
		tools,
		count: tools.length,
		bytes: Buffer.byteLength(json),
		systemBytes: Buffer.byteLength(system),
		sha: createHash("sha256").update(json).update(system).digest("hex").slice(0, 12),
	};
	surfaces.set(catalog, surface);
	return surface;
}

/** The OpenAI API's 128-tool cap, unless the operator says the server takes more. */
export function toolCapError(provider: string, count: number, allowOverCap: boolean): string | null {
	if (provider !== "openai" || allowOverCap || count <= OPENAI_TOOL_CAP) return null;
	return `this catalog lists ${count} tools; the OpenAI API caps a request at ${OPENAI_TOOL_CAP}. Run with --catalog guided, or pass --allow-over-cap if the server accepts more.`;
}

// ─── fixtures ────────────────────────────────────────────────────────────────

function getPath(obj: unknown, dotted: string): unknown {
	let cur: unknown = obj;
	for (const part of dotted.split(".")) {
		if (cur === null || cur === undefined) return undefined;
		if (Array.isArray(cur) && part === "length") cur = cur.length;
		else cur = (cur as Record<string, unknown>)[part];
	}
	return cur;
}

const WHOLE_TOKEN = /^\{\{args\.([A-Za-z0-9_.]+)\}\}$/;
const TOKEN = /\{\{args\.([A-Za-z0-9_.]+)\}\}/g;

/** Replace {{args.x}} from the call's arguments. A whole-string token keeps the value's type. */
export function interpolate(v: unknown, args: Record<string, unknown>, missing?: string): unknown {
	if (typeof v === "string") {
		const whole = v.match(WHOLE_TOKEN);
		if (whole) return getPath(args, whole[1]) ?? missing;
		return v.replace(TOKEN, (_, p: string) => {
			const x = getPath(args, p);
			if (x === undefined) return missing ?? "";
			return typeof x === "string" ? x : JSON.stringify(x);
		});
	}
	if (Array.isArray(v)) return v.map((x) => interpolate(x, args, missing));
	if (isPlainObject(v))
		return Object.fromEntries(
			Object.entries(v).map(([k, x]) => [k, interpolate(x, args, missing)]),
		);
	return v;
}

/** Call a nextStep builder exported by lib/mcp/workflow.ts (JSON null → undefined). */
export function callWorkflow(name: string, args: unknown[]): unknown {
	const fn = (workflow as unknown as Record<string, unknown>)[name];
	if (!name.startsWith("nextStep") || typeof fn !== "function")
		throw new Error(`$workflow: ${name} is not a nextStep builder exported by lib/mcp/workflow.ts`);
	return (fn as (...a: unknown[]) => unknown)(...args.map((a) => (a === null ? undefined : a)));
}

/** Replace every {$workflow, args} object inside a result. */
export function resolveDirectives(v: unknown): unknown {
	if (Array.isArray(v)) return v.map(resolveDirectives);
	if (!isPlainObject(v)) return v;
	if (typeof v.$workflow === "string")
		return callWorkflow(v.$workflow, Array.isArray(v.args) ? v.args.map(resolveDirectives) : []);
	return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolveDirectives(x)]));
}

export type FixtureResolution =
	| { kind: "result"; value: unknown; defaulted?: boolean }
	| { kind: "error"; message: string };

/** Per-run fixture state: sequences advance per tool (and per `$cases` branch). */
export class FixtureBook {
	private readonly pointers = new Map<string, number>();

	constructor(private readonly specs: Record<string, FixtureSpec>) {}

	async resolve(
		tool: string,
		args: Record<string, unknown>,
		catalog: EvalCatalog,
	): Promise<FixtureResolution> {
		let key = tool;
		let spec = this.specs[tool];
		const seen = new Set<string>([tool]);
		while (isPlainObject(spec) && typeof spec.$sameAs === "string") {
			key = spec.$sameAs;
			if (seen.has(key)) throw new Error(`fixture $sameAs loop at ${key}`);
			seen.add(key);
			spec = this.specs[key];
		}
		if (spec === undefined) return { kind: "result", value: { ok: true }, defaulted: true };
		return this.resolveSpec(spec, key, tool, args, catalog);
	}

	private async resolveSpec(
		spec: FixtureSpec,
		stateKey: string,
		tool: string,
		args: Record<string, unknown>,
		catalog: EvalCatalog,
	): Promise<FixtureResolution> {
		if (Array.isArray(spec)) {
			if (!spec.length) return { kind: "result", value: { ok: true }, defaulted: true };
			const i = this.pointers.get(stateKey) ?? 0;
			this.pointers.set(stateKey, i + 1);
			const at = Math.min(i, spec.length - 1);
			return this.resolveSpec(spec[at], `${stateKey}[${at}]`, tool, args, catalog);
		}
		if (isPlainObject(spec)) {
			if (Array.isArray(spec.$cases)) {
				for (let i = 0; i < spec.$cases.length; i++) {
					const c = spec.$cases[i] as { when?: unknown; result?: unknown };
					if (matchValue(c.when ?? {}, args) === null)
						return this.resolveSpec(c.result, `${stateKey}/case${i}`, tool, args, catalog);
				}
				if ("$default" in spec)
					return this.resolveSpec(spec.$default, `${stateKey}/default`, tool, args, catalog);
				return { kind: "result", value: { ok: true }, defaulted: true };
			}
			if (typeof spec.$error === "string")
				return { kind: "error", message: String(interpolate(spec.$error, args)) };
			if (spec.$live === true) return runLive(tool, args, catalog);
			if ("$value" in spec)
				return { kind: "result", value: resolveDirectives(interpolate(spec.$value, args)) };
		}
		return { kind: "result", value: resolveDirectives(interpolate(spec, args)) };
	}
}

/** Run a pure server handler for real (no Supabase, no invoke). */
async function runLive(
	tool: string,
	args: Record<string, unknown>,
	catalog: EvalCatalog,
): Promise<FixtureResolution> {
	const def = getTool(tool);
	if (!def?.handler) return { kind: "error", message: `${tool} has no server handler to run live` };
	const ctx: McpToolContext = {
		userId: "mcp-eval",
		supabase: null as unknown as McpToolContext["supabase"],
		catalog,
	};
	try {
		return { kind: "result", value: await def.handler(args, ctx) };
	} catch (err) {
		return { kind: "error", message: err instanceof Error ? err.message : String(err) };
	}
}

// ─── server enrichment (mirrors relay.ts, persist-generated.ts, guided.ts) ──

const MACROS = new Set<string>(GUIDED_MACRO_TOOL_NAMES);

/** guided.ts `pass(result, then)`: what each macro says comes after its job. */
export const MACRO_THEN: Record<string, string> = {
	narrate: "editor_render_preview → editor_save_template",
	add_captions: "editor_render_preview",
	talking_scene: "editor_add_media { kind: 'video', src: result.url }",
	video_from_clips: "publish { queueItemIds: result.videos[].queueItemId }",
};

export const GUIDED_CHECK_LABEL = "Wait for the job, then follow result.nextStep";

/** guided.ts `checkStatusStep`. */
export function guidedCheckStatusStep(jobId: string, then?: string): workflow.McpNextStep {
	return {
		workflow: "guided",
		step: 1,
		label: GUIDED_CHECK_LABEL,
		tool: "check_status",
		args: { jobId },
		...(then ? { remaining: then } : {}),
	};
}

function isRunningHandle(v: Record<string, unknown>): v is Record<string, unknown> & { jobId: string } {
	return v.status === "running" && typeof v.jobId === "string";
}

/** The nextStep enrichment a real call's result gets on its way back to the client. */
export function serverPostProcess(name: string, def: ToolDef, value: unknown): unknown {
	if (!isPlainObject(value)) return value;
	const out: Record<string, unknown> = { ...value };
	if (out.nextStep === null) {
		delete out.nextStep;
		return out;
	}
	if (name === "mcp_job_status" || name === "check_status") {
		if (isPlainObject(out.result) && typeof out.tool === "string") {
			if (out.result.nextStep === null) {
				const { nextStep: _drop, ...rest } = out.result;
				out.result = rest;
			} else {
				out.result = workflow.enrichToolResult(out.tool, out.result);
			}
		}
		const running = out.done !== true && (out.status === "running" || out.status === "pending");
		if (running && !out.nextStep)
			out.nextStep =
				name === "check_status"
					? guidedCheckStatusStep(String(out.jobId))
					: workflow.nextStepPollJob(String(out.jobId), String(out.tool));
		return out;
	}
	if (isRunningHandle(out)) {
		if (!out.nextStep)
			out.nextStep = MACROS.has(name)
				? guidedCheckStatusStep(out.jobId, MACRO_THEN[name])
				: workflow.nextStepPollJob(out.jobId, name);
		return out;
	}
	if (def.runtime === "browser") return workflow.enrichToolResult(name, out);
	return out;
}

const outAjv = new Ajv2020({ strict: false, allErrors: true });
const outValidators = new Map<string, ValidateFunction | null>();

/** The route's strict output check: an error string, or null when the result fits. */
export function outputSchemaError(def: ToolDef, result: unknown): string | null {
	if (!def.outputSchema) return null;
	let validate = outValidators.get(def.name);
	if (validate === undefined) {
		try {
			validate = outAjv.compile(def.outputSchema as object);
		} catch {
			validate = null;
		}
		outValidators.set(def.name, validate);
	}
	if (!validate || validate(result)) return null;
	return outAjv.errorsText(validate.errors, { separator: "; " });
}

// ─── one call ────────────────────────────────────────────────────────────────

export interface ToolReply {
	/** Content blocks, as the route returns them (result JSON, then any correction note). */
	text: string[];
	isError: boolean;
}

export interface CallRecord {
	event: CallEvent;
	reply: ToolReply;
	/** No fixture: the default { ok: true } came back. */
	defaulted?: boolean;
}

export function formatCorrection(c: Correction): string {
	return c.kind === "renamed" ? `${c.from}→${c.to}` : `${c.key}: ${c.from}→${c.to}`;
}

/** One tools/call, as app/api/mcp/route.ts handles it, with a fixture for the tool. */
export async function executeCall(opts: {
	catalog: EvalCatalog;
	book: FixtureBook;
	name: string;
	rawArgs: unknown;
	turn: number;
	/** The provider could not parse the arguments (OpenAI-compatible JSON string). */
	argsError?: string;
}): Promise<CallRecord> {
	const { catalog, name, turn } = opts;
	const base = { kind: "call" as const, turn, tool: name, rawArgs: opts.rawArgs };
	const refuse = (outcome: CallOutcome, message: string, corrections: Correction[] = []) => ({
		event: { ...base, outcome, corrections, error: message },
		reply: { text: [message], isError: true },
	});
	if (opts.argsError !== undefined)
		return refuse(
			"bad_json",
			`Error: the arguments for ${name} were not valid JSON (${opts.argsError}). Send the call again with a JSON object.`,
		);
	if (!allowMcpTool(catalog, name))
		return refuse(
			"not_in_catalog",
			`${name} is not in the guided catalog. Call capabilities_find to see which tool does this, or connect without ?catalog=guided for the full tool list.`,
		);
	const def = getTool(name);
	if (!def) return refuse("unknown_tool", `Unknown tool: ${name}`);

	const raw = isPlainObject(opts.rawArgs) ? opts.rawArgs : {};
	const checked = validateToolArgs(def, raw);
	if (!checked.ok) {
		const body = {
			ok: false,
			error: `Invalid arguments for ${name}: ${checked.problems.join("; ")}.`,
			missing: checked.missing,
			retry: checked.retry,
			corrections: checked.corrections,
		};
		return {
			event: { ...base, outcome: "rejected", corrections: checked.corrections, error: body.error },
			reply: { text: [JSON.stringify(body)], isError: true },
		};
	}
	const args = checked.args;
	const corrections = checked.corrections;
	const resolved = await opts.book.resolve(name, args, catalog);
	if (resolved.kind === "error")
		return {
			event: { ...base, args, outcome: "error", corrections, error: resolved.message },
			reply: { text: [`Error: ${resolved.message}`], isError: true },
		};
	const result = serverPostProcess(name, def, resolved.value);
	// The default { ok: true } is a harness stand-in, not a claim about the tool's shape.
	const schemaError = resolved.defaulted ? null : outputSchemaError(def, result);
	if (schemaError) {
		const message = `${name} produced a result that does not match its declared outputSchema: ${schemaError}`;
		return {
			event: { ...base, args, outcome: "error", corrections, error: message },
			reply: { text: [`Error: ${message}`], isError: true },
		};
	}
	const failed = isPlainObject(result) && (result.ok === false || result.status === "error");
	const note = describeCorrections(corrections);
	return {
		event: { ...base, args, outcome: "ok", corrections },
		reply: { text: [JSON.stringify(result), ...(note ? [note] : [])], isError: failed },
		defaulted: resolved.defaulted,
	};
}

// ─── providers ───────────────────────────────────────────────────────────────

export interface ModelCall {
	id: string;
	name: string;
	args?: unknown;
	argsError?: string;
}

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface ModelTurn {
	text: string;
	calls: ModelCall[];
	usage: Usage;
	/** Token counts are estimates (the scripted provider). */
	estimated?: boolean;
	stopReason?: string;
	/** The turn cannot be used (max_tokens, refusal, malformed response). */
	error?: string;
}

export interface ToolResultMessage {
	callId: string;
	name: string;
	text: string[];
	isError: boolean;
}

export interface SessionInit {
	system: string;
	tools: ToolDescriptor[];
	user: string;
	task: EvalTask;
	catalog: EvalCatalog;
}

export interface ProviderSession {
	next(): Promise<ModelTurn>;
	addToolResults(results: ToolResultMessage[]): void;
	addUserMessage(text: string): void;
}

export interface Provider {
	name: string;
	model: string;
	open(init: SessionInit): ProviderSession;
}

type ScriptAction = { type: "call"; name: string; args: Record<string, unknown> } | { type: "say"; text: string };

function hasOperators(m: unknown): boolean {
	if (m === "*") return true;
	if (Array.isArray(m)) return m.some(hasOperators);
	if (!isPlainObject(m)) return false;
	return Object.entries(m).some(([k, v]) => k.startsWith("$") || hasOperators(v));
}

/** The scripted model's arguments for a tool step. */
export function scriptedArgs(step: ToolStep): Record<string, unknown> {
	if (step.call) return structuredClone(step.call);
	if (step.args === undefined) return {};
	if (isPlainObject(step.args) && !hasOperators(step.args)) return structuredClone(step.args);
	throw new Error(`step for ${toolNames(step.tool).join("|")} needs \`call\` (its args use operators)`);
}

/** Can every tool step in this branch be called in `catalog`? */
export function branchRunnableIn(steps: LinearStep[], catalog: EvalCatalog): boolean {
	return steps.every((s) => !isToolStep(s) || toolNames(s.tool).some((n) => allowMcpTool(catalog, n)));
}

export function taskRunnableIn(task: EvalTask, catalog: EvalCatalog): boolean {
	return linearize(task.expect).some((b) => branchRunnableIn(b, catalog));
}

/** The scripted model's plan: the first branch it can run in this catalog, step by step. */
export function scriptFor(steps: ExpectStep[], catalog: EvalCatalog): ScriptAction[] {
	const branches = linearize(steps);
	const branch = branches.find((b) => branchRunnableIn(b, catalog)) ?? branches[0];
	const plan: ScriptAction[] = branch.map((s): ScriptAction => {
		if (isToolStep(s)) {
			const names = toolNames(s.tool);
			const name = names.find((n) => allowMcpTool(catalog, n)) ?? names[0];
			return { type: "call", name, args: scriptedArgs(s) };
		}
		if (isAskStep(s)) return { type: "say", text: s.say ?? "Which pipeline should this go on?" };
		return { type: "say", text: (s as { say?: string }).say ?? "Done." };
	});
	if (plan[plan.length - 1]?.type !== "say") plan.push({ type: "say", text: "Done." });
	return plan;
}

const estimateTokens = (chars: number) => Math.ceil(chars / 4);

/**
 * A deterministic model: it follows the task's `expect` (or, with `wrong`,
 * the task's `wrong.steps`) one call per turn. Tokens are chars/4 estimates of
 * the context it would have been sent, so catalogs can be compared offline.
 */
export function scriptedProvider(opts: { wrong?: boolean; model?: string } = {}): Provider {
	return {
		name: "scripted",
		model: opts.model ?? (opts.wrong ? "scripted-wrong" : "scripted"),
		open(init) {
			const steps = opts.wrong ? (init.task.wrong?.steps ?? []) : init.task.expect;
			const plan = scriptFor(steps, init.catalog);
			let i = 0;
			let n = 0;
			let contextChars = init.system.length + JSON.stringify(init.tools).length + init.user.length;
			return {
				async next() {
					const action = plan[i++] ?? { type: "say", text: "Done." };
					const out = action.type === "say" ? action.text : JSON.stringify({ name: action.name, input: action.args });
					const usage: Usage = {
						input: estimateTokens(contextChars),
						output: estimateTokens(out.length),
						cacheRead: 0,
						cacheWrite: 0,
					};
					contextChars += out.length;
					if (action.type === "say") return { text: action.text, calls: [], usage, estimated: true };
					n++;
					return {
						text: "",
						calls: [{ id: `call_${n}`, name: action.name, args: action.args }],
						usage,
						estimated: true,
					};
				},
				addToolResults(results) {
					for (const r of results) contextChars += r.text.join("\n").length;
				},
				addUserMessage(text) {
					contextChars += text.length;
				},
			};
		},
	};
}

// ─── one task ────────────────────────────────────────────────────────────────

export interface TaskResult {
	id: string;
	provider: string;
	model: string;
	catalog: EvalCatalog;
	repeat: number;
	success: boolean;
	/** The judge's reason; null when the task passed or was skipped. */
	failReason: string | null;
	/** Set when the task cannot run in the requested catalog. */
	skipped?: string;
	turns: number;
	toolCalls: number;
	/** input + cache reads + cache writes, summed over turns. */
	tokensIn: number;
	tokensOut: number;
	cacheRead: number;
	cacheWrite: number;
	tokensEstimated: boolean;
	/** Accepted calls whose arguments were repaired. */
	repaired: number;
	/** Calls rejected by validation, plus unparseable arguments. */
	rejected: number;
	/** Calls to a tool that does not exist or is not in the catalog. */
	invalidTools: number;
	/** Calls that hit no fixture (the default { ok: true }). */
	defaulted: number;
	finished: boolean;
	durationMs: number;
	branch: number;
	matchedSteps: number;
	totalSteps: number;
	calls: Array<{ tool: string; outcome: CallOutcome; corrections?: string[] }>;
	/** Questions the model put to the user (each got a canned reply). */
	asked: string[];
	final?: string;
	transcript?: TranscriptEvent[];
}

export interface RunTaskOptions {
	/** Overrides every task's own catalog. */
	catalog?: EvalCatalog;
	maxTurns?: number;
	sharedFixtures?: Record<string, FixtureSpec>;
	repeat?: number;
	keepTranscript?: boolean;
	log?: (line: string) => void;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);
/** How much of each tool reply the transcript keeps (the model saw all of it). */
const REPLY_CLIP = 2000;

export async function runTask(task: EvalTask, provider: Provider, opts: RunTaskOptions = {}): Promise<TaskResult> {
	const catalog = opts.catalog ?? task.catalog;
	const repeat = opts.repeat ?? 0;
	const maxTurns = opts.maxTurns ?? task.maxTurns ?? DEFAULT_MAX_TURNS;
	const empty: TaskResult = {
		id: task.id,
		provider: provider.name,
		model: provider.model,
		catalog,
		repeat,
		success: false,
		failReason: null,
		turns: 0,
		toolCalls: 0,
		tokensIn: 0,
		tokensOut: 0,
		cacheRead: 0,
		cacheWrite: 0,
		tokensEstimated: false,
		repaired: 0,
		rejected: 0,
		invalidTools: 0,
		defaulted: 0,
		finished: false,
		durationMs: 0,
		branch: 0,
		matchedSteps: 0,
		totalSteps: 0,
		calls: [],
		asked: [],
	};
	if (!taskRunnableIn(task, catalog)) {
		const missing = stepToolNames(task.expect).filter((n) => !allowMcpTool(catalog, n));
		return { ...empty, skipped: `no path in the ${catalog} catalog (needs ${missing.join(", ")})` };
	}

	const surface = toolSurface(catalog);
	const book = new FixtureBook({ ...(opts.sharedFixtures ?? {}), ...task.fixtures });
	const replies = [...(task.replies ?? [])];
	const events: TranscriptEvent[] = [];
	const result: TaskResult = { ...empty };
	const log = opts.log;
	let finished = false;
	let providerError: string | undefined;
	const started = Date.now();
	const session = provider.open({ system: surface.system, tools: surface.tools, user: task.user, task, catalog });
	log?.(`[${task.id}] user: ${clip(task.user, 200)}`);

	while (result.turns < maxTurns) {
		result.turns++;
		let turn: ModelTurn;
		try {
			turn = await session.next();
		} catch (err) {
			providerError = err instanceof Error ? err.message : String(err);
			break;
		}
		result.tokensIn += turn.usage.input + turn.usage.cacheRead + turn.usage.cacheWrite;
		result.tokensOut += turn.usage.output;
		result.cacheRead += turn.usage.cacheRead;
		result.cacheWrite += turn.usage.cacheWrite;
		if (turn.estimated) result.tokensEstimated = true;
		if (turn.error) {
			providerError = turn.error;
			break;
		}
		const text = turn.text.trim();
		if (!turn.calls.length) {
			// A question gets the next canned reply; anything else ends the run.
			if (replies.length && text.includes("?")) {
				events.push({ kind: "say", turn: result.turns, text, final: false });
				result.asked.push(text);
				const reply = replies.shift() as string;
				log?.(`[${task.id}] model asks: ${clip(text, 200)}\n[${task.id}] user: ${reply}`);
				session.addUserMessage(reply);
				continue;
			}
			events.push({ kind: "say", turn: result.turns, text, final: true });
			log?.(`[${task.id}] final: ${clip(text, 300)}`);
			finished = true;
			break;
		}
		if (text) events.push({ kind: "say", turn: result.turns, text, final: false, commentary: true });
		const results: ToolResultMessage[] = [];
		for (const call of turn.calls) {
			const rec = await executeCall({
				catalog,
				book,
				name: call.name,
				rawArgs: call.args,
				argsError: call.argsError,
				turn: result.turns,
			});
			events.push({ ...rec.event, reply: clip(rec.reply.text.join("\n"), REPLY_CLIP) });
			results.push({ callId: call.id, name: call.name, text: rec.reply.text, isError: rec.reply.isError });
			if (rec.defaulted) result.defaulted++;
			log?.(
				`[${task.id}] ${call.name} ${clip(JSON.stringify(call.args ?? {}), 200)} → ${rec.event.outcome}: ${clip(rec.reply.text.join(" | "), 240)}`,
			);
		}
		session.addToolResults(results);
	}

	const verdict = judge(
		{ expect: task.expect, forbid: task.forbid },
		{ events, finished, maxTurns, providerError },
	);
	const calls = events.filter((e): e is CallEvent => e.kind === "call");
	const last = events[events.length - 1];
	return {
		...result,
		success: verdict.success,
		failReason: verdict.failReason ?? null,
		toolCalls: calls.length,
		repaired: calls.filter((c) => c.outcome === "ok" && c.corrections.length > 0).length,
		rejected: calls.filter((c) => c.outcome === "rejected" || c.outcome === "bad_json").length,
		invalidTools: calls.filter((c) => c.outcome === "unknown_tool" || c.outcome === "not_in_catalog").length,
		finished,
		durationMs: Date.now() - started,
		branch: verdict.branch,
		matchedSteps: verdict.matchedSteps,
		totalSteps: verdict.totalSteps,
		calls: calls.map((c) => ({
			tool: c.tool,
			outcome: c.outcome,
			...(c.corrections.length ? { corrections: c.corrections.map(formatCorrection) } : {}),
		})),
		...(last?.kind === "say" && last.final ? { final: clip(last.text, 600) } : {}),
		...(opts.keepTranscript ? { transcript: events } : {}),
	};
}

// ─── a suite ─────────────────────────────────────────────────────────────────

export interface SuiteJob {
	task: EvalTask;
	provider: Provider;
	repeat: number;
}

/** Run jobs with at most `concurrency` in flight; results keep the jobs' order. */
export async function runSuite(
	jobs: SuiteJob[],
	opts: RunTaskOptions & { concurrency?: number; onResult?: (r: TaskResult) => void } = {},
): Promise<TaskResult[]> {
	const results = new Array<TaskResult>(jobs.length);
	let next = 0;
	const worker = async () => {
		while (next < jobs.length) {
			const i = next++;
			const job = jobs[i];
			results[i] = await runTask(job.task, job.provider, { ...opts, repeat: job.repeat });
			opts.onResult?.(results[i]);
		}
	};
	const n = Math.max(1, Math.min(opts.concurrency ?? 2, jobs.length || 1));
	await Promise.all(Array.from({ length: n }, worker));
	return results;
}

// ─── report ──────────────────────────────────────────────────────────────────

export interface SummaryRow {
	provider: string;
	model: string;
	catalog: string;
	tasks: number;
	passed: number;
	skipped: number;
	successRate: number;
	meanTurns: number;
	meanTokensIn: number;
	meanTokensOut: number;
	repaired: number;
	rejected: number;
	invalidTools: number;
	tokensEstimated: boolean;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const round = (x: number, d = 2) => Math.round(x * 10 ** d) / 10 ** d;

/** One row per provider + model + catalog label ("per-task" when tasks keep their own). */
export function summarize(results: TaskResult[], catalogLabel?: string): SummaryRow[] {
	const groups = new Map<string, TaskResult[]>();
	for (const r of results) {
		const key = `${r.provider}\u0000${r.model}`;
		const list = groups.get(key) ?? [];
		list.push(r);
		groups.set(key, list);
	}
	return [...groups.values()].map((rs) => {
		const ran = rs.filter((r) => !r.skipped);
		const passed = ran.filter((r) => r.success).length;
		return {
			provider: rs[0].provider,
			model: rs[0].model,
			catalog: catalogLabel ?? "per-task",
			tasks: ran.length,
			passed,
			skipped: rs.length - ran.length,
			successRate: ran.length ? round(passed / ran.length, 3) : 0,
			meanTurns: round(mean(ran.map((r) => r.turns))),
			meanTokensIn: Math.round(mean(ran.map((r) => r.tokensIn))),
			meanTokensOut: Math.round(mean(ran.map((r) => r.tokensOut))),
			repaired: ran.reduce((n, r) => n + r.repaired, 0),
			rejected: ran.reduce((n, r) => n + r.rejected, 0),
			invalidTools: ran.reduce((n, r) => n + r.invalidTools, 0),
			tokensEstimated: ran.some((r) => r.tokensEstimated),
		};
	});
}

function table(header: string[], rows: string[][]): string {
	const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
	const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd();
	return [line(header), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n");
}

const kilo = (n: number) => (n >= 10_000 ? `${(n / 1000).toFixed(1)}k` : String(n));

export function formatSummary(rows: SummaryRow[]): string {
	return table(
		["model", "catalog", "passed", "success", "mean turns", "mean tok in", "mean tok out", "repaired", "rejected", "bad tools"],
		rows.map((r) => [
			r.model,
			r.catalog,
			`${r.passed}/${r.tasks}${r.skipped ? ` (+${r.skipped} skipped)` : ""}`,
			`${Math.round(r.successRate * 100)}%`,
			r.meanTurns.toFixed(1),
			`${kilo(r.meanTokensIn)}${r.tokensEstimated ? "~" : ""}`,
			`${kilo(r.meanTokensOut)}${r.tokensEstimated ? "~" : ""}`,
			String(r.repaired),
			String(r.rejected),
			String(r.invalidTools),
		]),
	);
}

export function formatResults(results: TaskResult[]): string {
	return results
		.map((r) => {
			const head = `${r.skipped ? "SKIP" : r.success ? "PASS" : "FAIL"}  ${r.id.padEnd(26)} ${r.model}${r.repeat ? ` #${r.repeat + 1}` : ""} [${r.catalog}]`;
			if (r.skipped) return `${head}  ${r.skipped}`;
			const stats = `turns ${r.turns}, calls ${r.toolCalls}, tok ${kilo(r.tokensIn)}/${kilo(r.tokensOut)}${r.repaired ? `, repaired ${r.repaired}` : ""}${r.rejected ? `, rejected ${r.rejected}` : ""}${r.invalidTools ? `, bad tools ${r.invalidTools}` : ""}`;
			return `${head}  ${stats}${r.failReason ? `\n      ${r.failReason}` : ""}`;
		})
		.join("\n");
}

export interface EvalReport {
	version: 1;
	startedAt: string;
	finishedAt: string;
	provider: string;
	models: string[];
	catalog: string;
	surfaces: Record<string, { count: number; bytes: number; systemBytes: number; sha: string }>;
	options: Record<string, unknown>;
	git?: { sha?: string };
	results: TaskResult[];
	summary: SummaryRow[];
}

/** What changed against an earlier report: per-task flips and summary deltas. */
export function compareReports(baseline: EvalReport, current: EvalReport): string {
	const key = (r: TaskResult) => `${r.model}\u0000${r.id}`;
	const before = new Map<string, TaskResult[]>();
	for (const r of baseline.results) before.set(key(r), [...(before.get(key(r)) ?? []), r]);
	const lines: string[] = [];
	const seen = new Set<string>();
	for (const r of current.results) {
		const k = key(r);
		if (seen.has(k)) continue;
		seen.add(k);
		const now = current.results.filter((x) => key(x) === k && !x.skipped);
		const then = (before.get(k) ?? []).filter((x) => !x.skipped);
		if (!now.length || !then.length) continue;
		const rate = (xs: TaskResult[]) => xs.filter((x) => x.success).length / xs.length;
		const a = rate(then);
		const b = rate(now);
		if (a !== b) lines.push(`  ${r.id} (${r.model}): ${Math.round(a * 100)}% → ${Math.round(b * 100)}% pass`);
	}
	let common = 0;
	for (const row of current.summary) {
		const old = baseline.summary.find((s) => s.model === row.model && s.provider === row.provider);
		if (!old) continue;
		common++;
		const d = (x: number, y: number, unit = "") => `${y - x >= 0 ? "+" : ""}${round(y - x)}${unit}`;
		const catalogs = old.catalog === row.catalog ? "" : ` (catalog ${old.catalog} → ${row.catalog})`;
		lines.push(
			`  ${row.model}${catalogs}: success ${Math.round(old.successRate * 100)}% → ${Math.round(row.successRate * 100)}%, mean turns ${d(old.meanTurns, row.meanTurns)}, mean tok in ${d(old.meanTokensIn, row.meanTokensIn)}, out ${d(old.meanTokensOut, row.meanTokensOut)}`,
		);
	}
	if (!common) {
		const names = (r: EvalReport) => r.summary.map((s) => `${s.provider}/${s.model}`).join(", ") || "none";
		return `Against the baseline: no model in common (baseline: ${names(baseline)}; this run: ${names(current)}). Run the same --provider and --model to compare.`;
	}
	for (const [cat, s] of Object.entries(current.surfaces)) {
		const old = baseline.surfaces[cat];
		if (old && old.sha !== s.sha)
			lines.push(`  ${cat} tool surface changed: ${old.sha} → ${s.sha} (${old.bytes} → ${s.bytes} bytes)`);
	}
	return lines.length ? `Against the baseline:\n${lines.join("\n")}` : "Against the baseline: no change.";
}

// ─── task file ───────────────────────────────────────────────────────────────

export function loadTaskFile(file = DEFAULT_TASKS_FILE): TaskFile {
	return JSON.parse(readFileSync(file, "utf8")) as TaskFile;
}

function* fixtureLeaves(spec: FixtureSpec): Generator<unknown> {
	if (Array.isArray(spec)) {
		for (const s of spec) yield* fixtureLeaves(s);
		return;
	}
	if (isPlainObject(spec)) {
		if (Array.isArray(spec.$cases)) {
			for (const c of spec.$cases) yield* fixtureLeaves((c as { result?: unknown }).result);
			if ("$default" in spec) yield* fixtureLeaves(spec.$default);
			return;
		}
		if ("$sameAs" in spec || "$error" in spec || "$live" in spec) return;
		if ("$value" in spec) {
			yield spec.$value;
			return;
		}
	}
	yield spec;
}

/** The arguments each scripted step sends, per tool: what fixtures are interpolated with when checked. */
function scriptedCallsByTool(steps: ExpectStep[], into = new Map<string, Record<string, unknown>[]>()) {
	for (const s of steps) {
		if (isAnyOfStep(s)) for (const b of s.anyOf) scriptedCallsByTool(b, into);
		if (!isToolStep(s)) continue;
		let call: Record<string, unknown>;
		try {
			call = scriptedArgs(s);
		} catch {
			continue;
		}
		for (const name of toolNames(s.tool)) {
			const def = getTool(name);
			const checked = def ? validateToolArgs(def, call) : null;
			if (checked?.ok) into.set(name, [...(into.get(name) ?? []), checked.args]);
		}
	}
	return into;
}

function fixtureProblems(
	tool: string,
	spec: FixtureSpec,
	where: string,
	names: Set<string>,
	samples: Record<string, unknown>[] = [],
): string[] {
	const problems: string[] = [];
	const def = getTool(tool);
	if (!def) return [`${where}: fixture for unknown tool ${tool}`];
	if (isPlainObject(spec) && typeof spec.$sameAs === "string" && !names.has(spec.$sameAs))
		problems.push(`${where}: $sameAs ${spec.$sameAs} has no fixture`);
	if (isPlainObject(spec) && spec.$live === true && !def.handler)
		problems.push(`${where}: $live needs a server handler`);
	if (isPlainObject(spec) && Array.isArray(spec.$cases))
		spec.$cases.forEach((c, i) => {
			problems.push(...checkMatcher((c as { when?: unknown }).when ?? {}, `${where}.$cases[${i}].when`));
		});
	for (const leaf of fixtureLeaves(spec)) {
		// A leaf is fine when it fits the schema for one of the scripted calls
		// (or with no arguments when nothing scripted calls this tool).
		let value: unknown;
		let why: string | null = null;
		for (const args of samples.length ? samples : [{}]) {
			try {
				value = serverPostProcess(tool, def, resolveDirectives(interpolate(leaf, args)));
			} catch (err) {
				why = (err as Error).message;
				continue;
			}
			why = outputSchemaError(def, value);
			if (!why) break;
		}
		if (why) {
			problems.push(`${where}: result does not match ${tool}'s outputSchema: ${why}`);
			continue;
		}
		// A finished job row also carries the original tool's result.
		if ((tool === "mcp_job_status" || tool === "check_status") && isPlainObject(value)) {
			const inner = getTool(String(value.tool));
			if (!inner) problems.push(`${where}: job row names unknown tool ${String(value.tool)}`);
			else if (isPlainObject(value.result)) {
				const innerWhy = outputSchemaError(inner, value.result);
				if (innerWhy) problems.push(`${where}: job result does not match ${inner.name}'s outputSchema: ${innerWhy}`);
			}
		}
	}
	return problems;
}

function stepsProblems(
	steps: ExpectStep[],
	where: string,
	catalog: EvalCatalog,
	opts: { selfCheck: boolean },
): string[] {
	const problems: string[] = [];
	for (const name of stepToolNames(steps)) {
		if (!getTool(name)) problems.push(`${where}: unknown tool ${name}`);
		else if (!allowMcpTool(catalog, name)) problems.push(`${where}: ${name} is not in the ${catalog} catalog`);
	}
	const walk = (list: ExpectStep[], at: string) => {
		list.forEach((s, i) => {
			const here = `${at}[${i}]`;
			if (isAnyOfStep(s)) {
				if (!s.anyOf.length) problems.push(`${here}: empty anyOf`);
				s.anyOf.forEach((b, j) => {
					walk(b, `${here}.anyOf[${j}]`);
				});
				return;
			}
			if (isAskStep(s)) {
				problems.push(...checkMatcher(s.ask, `${here}.ask`));
				if (s.say !== undefined && !s.say.includes("?"))
					problems.push(`${here}: an ask's say must contain "?" to count as a question`);
				return;
			}
			if (isFinalStep(s)) {
				problems.push(...checkMatcher(s.final, `${here}.final`));
				return;
			}
			if (!isToolStep(s)) {
				problems.push(`${here}: a step needs tool, ask, final or anyOf`);
				return;
			}
			if (s.args !== undefined) problems.push(...checkMatcher(s.args, `${here}.args`));
			let call: Record<string, unknown>;
			try {
				call = scriptedArgs(s);
			} catch (err) {
				problems.push(`${here}: ${(err as Error).message}`);
				return;
			}
			for (const name of toolNames(s.tool)) {
				const def = getTool(name);
				if (!def || !allowMcpTool(catalog, name)) continue;
				const checked = validateToolArgs(def, call);
				if (!checked.ok) {
					problems.push(`${here}: scripted call to ${name} is rejected: ${checked.problems.join("; ")}`);
					continue;
				}
				if (!opts.selfCheck) continue;
				if (checked.corrections.length)
					problems.push(`${here}: scripted call to ${name} needs repair: ${checked.corrections.map(formatCorrection).join(", ")}`);
				const why = s.args === undefined ? null : matchValue(s.args, checked.args);
				if (why) problems.push(`${here}: scripted call to ${name} does not satisfy its own args: ${why}`);
			}
		});
	};
	walk(steps, where);
	for (const [b, branch] of linearize(steps).entries())
		branch.forEach((s, i) => {
			if (isFinalStep(s) && i !== branch.length - 1)
				problems.push(`${where} (branch ${b}): a final step must be last`);
		});
	return problems;
}

/** Everything wrong with a task file; empty when it is usable. */
export function validateTaskFile(file: TaskFile): string[] {
	const problems: string[] = [];
	const ids = new Set<string>();
	const shared = file.sharedFixtures ?? {};
	for (const [tool, spec] of Object.entries(shared))
		problems.push(...fixtureProblems(tool, spec, `sharedFixtures.${tool}`, new Set(Object.keys(shared))));
	if (!Array.isArray(file.tasks) || !file.tasks.length) return [...problems, "tasks: none"];
	for (const task of file.tasks) {
		const at = `task ${task.id ?? "(no id)"}`;
		if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(task.id ?? "")) problems.push(`${at}: id must be kebab-case`);
		if (ids.has(task.id)) problems.push(`${at}: duplicate id`);
		ids.add(task.id);
		if (task.catalog !== "full" && task.catalog !== "guided") {
			problems.push(`${at}: catalog must be full or guided`);
			continue;
		}
		if (!task.user?.trim()) problems.push(`${at}: user prompt is empty`);
		if (!task.trap?.trim()) problems.push(`${at}: trap is empty`);
		if (!Array.isArray(task.expect) || !task.expect.length) problems.push(`${at}: expect is empty`);
		if (!Array.isArray(task.forbid)) problems.push(`${at}: forbid must be an array`);
		const names = new Set([...Object.keys(shared), ...Object.keys(task.fixtures ?? {})]);
		const samples = scriptedCallsByTool([...(task.expect ?? []), ...(task.wrong?.steps ?? [])]);
		for (const [tool, spec] of Object.entries(task.fixtures ?? {})) {
			if (!allowMcpTool(task.catalog, tool))
				problems.push(`${at}: fixture for ${tool}, which is not in the ${task.catalog} catalog`);
			problems.push(...fixtureProblems(tool, spec, `${at} fixtures.${tool}`, names, samples.get(tool)));
		}
		for (const [i, rule] of (task.forbid ?? []).entries()) {
			for (const name of toolNames(rule.tool)) {
				if (!getTool(name)) problems.push(`${at}: forbid[${i}] names unknown tool ${name}`);
				else if (!allowMcpTool(task.catalog, name))
					problems.push(`${at}: forbid[${i}] names ${name}, which is not in the ${task.catalog} catalog`);
			}
			if (rule.args !== undefined) problems.push(...checkMatcher(rule.args, `${at} forbid[${i}].args`));
		}
		problems.push(...stepsProblems(task.expect ?? [], `${at} expect`, task.catalog, { selfCheck: true }));
		if (!taskRunnableIn(task, task.catalog)) problems.push(`${at}: no expect branch runs in its own catalog`);
		const plan = scriptFor(task.expect ?? [], task.catalog);
		const maxTurns = task.maxTurns ?? DEFAULT_MAX_TURNS;
		if (plan.length > maxTurns) problems.push(`${at}: the scripted path takes ${plan.length} turns, over maxTurns ${maxTurns}`);
		const asks = plan.filter((a, i) => a.type === "say" && i < plan.length - 1).length;
		if (asks > (task.replies ?? []).length)
			problems.push(`${at}: the scripted path asks ${asks} question(s) but there are ${(task.replies ?? []).length} replies`);
		if (!task.wrong) problems.push(`${at}: wrong path missing (every task needs its trap scripted)`);
		else {
			problems.push(...stepsProblems(task.wrong.steps ?? [], `${at} wrong`, task.catalog, { selfCheck: false }));
			const outcome = task.wrong.outcome ?? "fail";
			if (outcome === "fail") {
				if (!task.wrong.failReason) problems.push(`${at}: wrong.failReason is required when the wrong path fails`);
				else
					try {
						new RegExp(task.wrong.failReason);
					} catch (err) {
						problems.push(`${at}: wrong.failReason is not a regex: ${(err as Error).message}`);
					}
			} else if (!task.wrong.corrections?.length) {
				problems.push(`${at}: a repaired wrong path lists the corrections it expects`);
			}
		}
	}
	return problems;
}
