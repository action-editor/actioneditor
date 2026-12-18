/**
 * scripts/mcp-eval/judge.ts — Pure scoring for the MCP eval harness.
 *
 * Three pieces, no I/O:
 *   - `matchValue`: an argsContain matcher. `"*"` is "present", literals and
 *     arrays compare exactly, a plain object matches the keys it lists, and
 *     `$`-operators ($regex, $absent, $ne, $in, $gte, $contains, $set, $or, …)
 *     test the value itself. Mismatches come back as one readable line,
 *     e.g. `fontSize: expected absent or >= 40, got 24`.
 *   - `judge`: the forbid check over every attempted call, then the task's
 *     `expect` as an ordered subsequence of the transcript (`anyOf` branches
 *     are tried in turn and the closest one explains a failure), then whether
 *     the run ended on an answer.
 *   - `linearize` / `toolNames`: helpers the harness and the scripted
 *     provider share.
 *
 * Unit-tested in test/mcp-eval.test.ts.
 */

export type Matcher = unknown;

/** A tool call the run must contain (in order). */
export interface ToolStep {
	tool: string | string[];
	/** Matched against the arguments the tool received, after repair. */
	args?: Matcher;
	/** The scripted model's arguments for this step (defaults to `args` when literal). */
	call?: Record<string, unknown>;
	/** The first call to this tool in the whole run must be this one. */
	first?: boolean;
	/** The scripted model makes this call (a lookup, say); the judge does not require it. */
	optional?: boolean;
}

/** The model stops to ask the user something (a reply follows). */
export interface AskStep {
	ask: Matcher;
	/** What the scripted model says. */
	say?: string;
}

/** The answer the run ends on. Last step only. */
export interface FinalStep {
	final: Matcher;
	say?: string;
}

/** Alternative paths; each branch is a list of steps. */
export interface AnyOfStep {
	anyOf: ExpectStep[][];
}

export type ExpectStep = ToolStep | AskStep | FinalStep | AnyOfStep;
export type LinearStep = ToolStep | AskStep | FinalStep;

export interface ForbidRule {
	tool: string | string[];
	/** Only calls whose arguments match are forbidden. */
	args?: Matcher;
	reason?: string;
}

export type CallOutcome =
	| "ok"
	| "error"
	| "rejected"
	| "unknown_tool"
	| "not_in_catalog"
	| "bad_json";

export interface Correction {
	kind: string;
	from: string;
	to: string;
	key: string;
}

export interface CallEvent {
	kind: "call";
	turn: number;
	tool: string;
	/** What the model sent. */
	rawArgs: unknown;
	/** What the tool received after repair (outcome ok or error). */
	args?: Record<string, unknown>;
	outcome: CallOutcome;
	corrections: Correction[];
	error?: string;
	/** The reply text the model got, clipped (set by the runner, for the report). */
	reply?: string;
}

export interface SayEvent {
	kind: "say";
	turn: number;
	text: string;
	/** The run ended on this answer. */
	final: boolean;
	/** Text sent alongside tool calls; never a question to the user. */
	commentary?: boolean;
}

export type TranscriptEvent = CallEvent | SayEvent;

export interface JudgeInput {
	events: TranscriptEvent[];
	/** The model answered without a tool call (as opposed to running out of turns). */
	finished: boolean;
	maxTurns: number;
	providerError?: string;
}

export interface JudgeSpec {
	expect: ExpectStep[];
	forbid?: ForbidRule[];
}

export interface Verdict {
	success: boolean;
	failReason?: string;
	/** Steps of the chosen branch that matched. */
	matchedSteps: number;
	totalSteps: number;
	/** Index of the branch (after `linearize`) that passed or came closest. */
	branch: number;
}

// ─── matcher ─────────────────────────────────────────────────────────────────

const OPERATORS = new Set([
	"$regex",
	"$flags",
	"$absent",
	"$exists",
	"$eq",
	"$ne",
	"$in",
	"$gt",
	"$gte",
	"$lt",
	"$lte",
	"$contains",
	"$set",
	"$or",
	"$and",
	"$not",
	"$type",
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return !!v && typeof v === "object" && !Array.isArray(v);
}

function typeOf(v: unknown): string {
	if (v === undefined) return "undefined";
	if (v === null) return "null";
	if (Array.isArray(v)) return "array";
	return typeof v;
}

export function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeOf(a) !== typeOf(b)) return false;
	if (Array.isArray(a) && Array.isArray(b))
		return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
	if (isPlainObject(a) && isPlainObject(b)) {
		const ka = Object.keys(a).filter((k) => a[k] !== undefined);
		const kb = Object.keys(b).filter((k) => b[k] !== undefined);
		return ka.length === kb.length && ka.every((k) => deepEqual(a[k], b[k]));
	}
	return false;
}

/** One-line rendering of an actual value for a failure reason. */
export function show(v: unknown, max = 120): string {
	if (v === undefined) return "(absent)";
	const s = JSON.stringify(v) ?? String(v);
	return s.length > max ? `${s.slice(0, max - 3)}...` : s;
}

/** Human phrase for a matcher, e.g. `absent or >= 40`. */
export function describe(m: Matcher): string {
	if (m === "*") return "present";
	if (Array.isArray(m)) return `[${m.map(describe).join(", ")}]`;
	if (!isPlainObject(m)) return JSON.stringify(m);
	const parts: string[] = [];
	const props: string[] = [];
	for (const [k, v] of Object.entries(m)) {
		if (!k.startsWith("$")) {
			props.push(`${k}: ${describe(v)}`);
			continue;
		}
		switch (k) {
			case "$regex": {
				const flags = typeof m.$flags === "string" ? m.$flags : "";
				parts.push(`/${String(v)}/${flags}`);
				break;
			}
			case "$flags":
				break;
			case "$absent":
				parts.push(v ? "absent" : "present");
				break;
			case "$exists":
				parts.push(v ? "present" : "absent");
				break;
			case "$eq":
				parts.push(JSON.stringify(v));
				break;
			case "$ne":
				parts.push(`not ${JSON.stringify(v)}`);
				break;
			case "$in":
				parts.push(
					`one of ${(Array.isArray(v) ? v : []).map((x) => JSON.stringify(x)).join(" | ")}`,
				);
				break;
			case "$gt":
				parts.push(`> ${String(v)}`);
				break;
			case "$gte":
				parts.push(`>= ${String(v)}`);
				break;
			case "$lt":
				parts.push(`< ${String(v)}`);
				break;
			case "$lte":
				parts.push(`<= ${String(v)}`);
				break;
			case "$contains":
				parts.push(`containing ${describe(v)}`);
				break;
			case "$set":
				parts.push(
					`the set {${(Array.isArray(v) ? v : []).map(describe).join(", ")}}`,
				);
				break;
			case "$or":
				parts.push((Array.isArray(v) ? v : []).map(describe).join(" or "));
				break;
			case "$and":
				parts.push((Array.isArray(v) ? v : []).map(describe).join(" and "));
				break;
			case "$not":
				parts.push(`not (${describe(v)})`);
				break;
			case "$type":
				parts.push(`a ${String(v)}`);
				break;
			default:
				parts.push(`${k}?`);
		}
	}
	if (props.length) parts.unshift(`{${props.join(", ")}}`);
	return parts.join(" and ") || "{}";
}

function join(path: string, key: string | number): string {
	if (typeof key === "number") return `${path}[${key}]`;
	return path ? `${path}.${key}` : key;
}

function fail(path: string, m: Matcher, actual: unknown): string {
	return `${path ? `${path}: ` : ""}expected ${describe(m)}, got ${show(actual)}`;
}

/** Each matcher in `ms` paired with a distinct element of `xs` (tiny arrays). */
function setMatches(ms: Matcher[], xs: unknown[]): boolean {
	if (ms.length !== xs.length) return false;
	const used = new Array<boolean>(xs.length).fill(false);
	const place = (i: number): boolean => {
		if (i === ms.length) return true;
		for (let j = 0; j < xs.length; j++) {
			if (used[j] || matchValue(ms[i], xs[j]) !== null) continue;
			used[j] = true;
			if (place(i + 1)) return true;
			used[j] = false;
		}
		return false;
	};
	return place(0);
}

function opHolds(
	op: string,
	operand: unknown,
	m: Record<string, unknown>,
	actual: unknown,
): boolean {
	switch (op) {
		case "$regex": {
			if (typeof actual !== "string") return false;
			const flags = typeof m.$flags === "string" ? m.$flags : "";
			return new RegExp(String(operand), flags).test(actual);
		}
		case "$flags":
			return true;
		case "$absent":
			return operand ? actual === undefined : actual !== undefined;
		case "$exists":
			return operand ? actual !== undefined : actual === undefined;
		case "$eq":
			return deepEqual(actual, operand);
		case "$ne":
			return !deepEqual(actual, operand);
		case "$in":
			return Array.isArray(operand) && operand.some((x) => deepEqual(actual, x));
		case "$gt":
			return typeof actual === "number" && actual > Number(operand);
		case "$gte":
			return typeof actual === "number" && actual >= Number(operand);
		case "$lt":
			return typeof actual === "number" && actual < Number(operand);
		case "$lte":
			return typeof actual === "number" && actual <= Number(operand);
		case "$contains":
			if (typeof actual === "string" && typeof operand === "string")
				return actual.includes(operand);
			return (
				Array.isArray(actual) && actual.some((x) => matchValue(operand, x) === null)
			);
		case "$set":
			return Array.isArray(actual) && Array.isArray(operand) && setMatches(operand, actual);
		case "$or":
			return Array.isArray(operand) && operand.some((x) => matchValue(x, actual) === null);
		case "$and":
			return Array.isArray(operand) && operand.every((x) => matchValue(x, actual) === null);
		case "$not":
			return matchValue(operand, actual) !== null;
		case "$type":
			return typeOf(actual) === operand;
		default:
			throw new Error(`unknown matcher operator ${op}`);
	}
}

/**
 * Match `actual` against `m`. Returns null on a match, or one line saying
 * where and why it did not.
 */
export function matchValue(m: Matcher, actual: unknown, path = ""): string | null {
	if (m === "*") return actual === undefined ? fail(path, m, actual) : null;
	if (Array.isArray(m)) {
		if (!Array.isArray(actual) || actual.length !== m.length) return fail(path, m, actual);
		for (let i = 0; i < m.length; i++) {
			const why = matchValue(m[i], actual[i], join(path, i));
			if (why) return why;
		}
		return null;
	}
	if (!isPlainObject(m)) return deepEqual(m, actual) ? null : fail(path, m, actual);

	const ops = Object.keys(m).filter((k) => k.startsWith("$"));
	for (const op of ops) {
		if (!opHolds(op, m[op], m, actual)) {
			// Report the operator part alone; property parts report their own path.
			const opOnly = Object.fromEntries(ops.map((k) => [k, m[k]]));
			return fail(path, opOnly, actual);
		}
	}
	const props = Object.keys(m).filter((k) => !k.startsWith("$"));
	if (!props.length) return null;
	if (!isPlainObject(actual)) return fail(path, m, actual);
	for (const k of props) {
		const why = matchValue(m[k], actual[k], join(path, k));
		if (why) return why;
	}
	return null;
}

/** Problems with a matcher's own syntax (unknown operators, bad regex). */
export function checkMatcher(m: Matcher, path = "matcher"): string[] {
	const problems: string[] = [];
	if (Array.isArray(m)) {
		m.forEach((x, i) => {
			problems.push(...checkMatcher(x, `${path}[${i}]`));
		});
		return problems;
	}
	if (!isPlainObject(m)) return problems;
	for (const [k, v] of Object.entries(m)) {
		if (!k.startsWith("$")) {
			problems.push(...checkMatcher(v, `${path}.${k}`));
			continue;
		}
		if (!OPERATORS.has(k)) {
			problems.push(`${path}: unknown operator ${k}`);
			continue;
		}
		if (k === "$regex") {
			try {
				new RegExp(String(v), typeof m.$flags === "string" ? m.$flags : "");
			} catch (err) {
				problems.push(`${path}: bad $regex: ${(err as Error).message}`);
			}
		}
		if ((k === "$in" || k === "$set" || k === "$or" || k === "$and") && !Array.isArray(v))
			problems.push(`${path}: ${k} takes an array`);
		if ((k === "$set" || k === "$or" || k === "$and") && Array.isArray(v))
			v.forEach((x, i) => {
				problems.push(...checkMatcher(x, `${path}.${k}[${i}]`));
			});
		if (k === "$contains" || k === "$not") problems.push(...checkMatcher(v, `${path}.${k}`));
	}
	return problems;
}

// ─── steps ───────────────────────────────────────────────────────────────────

export function isToolStep(s: ExpectStep): s is ToolStep {
	return "tool" in s;
}
export function isAskStep(s: ExpectStep): s is AskStep {
	return "ask" in s;
}
export function isFinalStep(s: ExpectStep): s is FinalStep {
	return "final" in s;
}
export function isAnyOfStep(s: ExpectStep): s is AnyOfStep {
	return "anyOf" in s;
}

export function toolNames(tool: string | string[]): string[] {
	return Array.isArray(tool) ? tool : [tool];
}

/** Every path through the `anyOf` choices, as flat step lists, in order. */
export function linearize(steps: ExpectStep[]): LinearStep[][] {
	let acc: LinearStep[][] = [[]];
	for (const s of steps) {
		if (isAnyOfStep(s)) {
			const next: LinearStep[][] = [];
			for (const prefix of acc)
				for (const branch of s.anyOf)
					for (const tail of linearize(branch)) next.push([...prefix, ...tail]);
			acc = next;
		} else {
			acc = acc.map((p) => [...p, s]);
		}
	}
	return acc;
}

/** Every tool name a list of steps mentions (all branches). */
export function stepToolNames(steps: ExpectStep[]): string[] {
	const out = new Set<string>();
	for (const s of steps) {
		if (isToolStep(s)) for (const n of toolNames(s.tool)) out.add(n);
		if (isAnyOfStep(s)) for (const b of s.anyOf) for (const n of stepToolNames(b)) out.add(n);
	}
	return [...out];
}

// ─── judge ───────────────────────────────────────────────────────────────────

function isCall(e: TranscriptEvent): e is CallEvent {
	return e.kind === "call";
}

function describeEvent(e: TranscriptEvent | undefined): string {
	if (!e) return "the start";
	return e.kind === "call" ? e.tool : `the reply ${show(e.text, 60)}`;
}

function callMismatch(step: ToolStep, e: CallEvent): string | null {
	if (e.outcome !== "ok") return `${e.outcome}${e.error ? ` (${show(e.error, 160)})` : ""}`;
	if (step.args === undefined) return null;
	return matchValue(step.args, e.args ?? {});
}

interface BranchResult {
	ok: boolean;
	matched: number;
	nearMiss: boolean;
	reason?: string;
}

function matchBranch(steps: LinearStep[], run: JudgeInput): BranchResult {
	const ev = run.events;
	let pos = 0;
	let matched = 0;
	for (const step of steps) {
		if (isToolStep(step) && step.optional) continue;
		if (isToolStep(step)) {
			const names = toolNames(step.tool);
			const label = names.join(" or ");
			if (step.first) {
				const firstIdx = ev.findIndex((e) => isCall(e) && names.includes(e.tool));
				if (firstIdx >= 0) {
					const e = ev[firstIdx] as CallEvent;
					const why =
						callMismatch(step, e) ??
						(firstIdx < pos ? `it came before ${describeEvent(ev[pos - 1])}` : null);
					if (why)
						return {
							ok: false,
							matched,
							nearMiss: true,
							reason: `the first ${e.tool} call is wrong: ${why}`,
						};
				}
			}
			let idx = -1;
			for (let i = pos; i < ev.length; i++) {
				const e = ev[i];
				if (isCall(e) && names.includes(e.tool) && callMismatch(step, e) === null) {
					idx = i;
					break;
				}
			}
			if (idx < 0) {
				const later = ev.slice(pos).filter(isCall).filter((e) => names.includes(e.tool));
				if (later.length) {
					const e = later.find((x) => x.outcome === "ok") ?? later[0];
					return { ok: false, matched, nearMiss: true, reason: `${e.tool}: ${callMismatch(step, e)}` };
				}
				const anywhere = ev.some((e) => isCall(e) && names.includes(e.tool));
				const want = step.args !== undefined ? describe(step.args) : "";
				const withArgs = want && want.length <= 160 ? ` with ${want}` : "";
				return {
					ok: false,
					matched,
					nearMiss: false,
					reason: anywhere
						? `expected a call to ${label}${withArgs} after ${describeEvent(ev[pos - 1])}`
						: `expected a call to ${label}${withArgs}; never called`,
				};
			}
			pos = idx + 1;
			matched++;
			continue;
		}
		if (isAskStep(step)) {
			let idx = -1;
			let asked: SayEvent | undefined;
			for (let i = pos; i < ev.length; i++) {
				const e = ev[i];
				if (e.kind !== "say" || e.final || e.commentary) continue;
				asked ??= e;
				if (matchValue(step.ask, e.text) === null) {
					idx = i;
					break;
				}
			}
			if (idx < 0)
				return {
					ok: false,
					matched,
					nearMiss: !!asked,
					reason: asked
						? `expected a question to the user matching ${describe(step.ask)}; it asked ${show(asked.text, 160)}`
						: `expected the model to ask the user (matching ${describe(step.ask)}) after ${describeEvent(ev[pos - 1])}; it never asked`,
				};
			pos = idx + 1;
			matched++;
			continue;
		}
		const last = ev[ev.length - 1];
		if (!last || last.kind !== "say" || !last.final)
			return {
				ok: false,
				matched,
				nearMiss: false,
				reason: `no final answer (ran out of turns at ${run.maxTurns})`,
			};
		const why = matchValue(step.final, last.text);
		if (why)
			return {
				ok: false,
				matched,
				nearMiss: true,
				reason: `final answer: expected ${describe(step.final)}, got ${show(last.text, 200)}`,
			};
		matched++;
	}
	return { ok: true, matched, nearMiss: false };
}

/**
 * Score one run. Order: provider error, forbidden calls (any attempt counts,
 * even a rejected one: the intent was wrong), the expected subsequence (only
 * calls that ran match a step), then whether the run ended on an answer.
 */
export function judge(spec: JudgeSpec, run: JudgeInput): Verdict {
	const branches = linearize(spec.expect);
	const required = (b: LinearStep[]) => b.filter((s) => !(isToolStep(s) && s.optional)).length;
	const longest = Math.max(0, ...branches.map(required));
	if (run.providerError)
		return {
			success: false,
			failReason: `provider error: ${run.providerError}`,
			matchedSteps: 0,
			totalSteps: longest,
			branch: 0,
		};
	for (const call of run.events.filter(isCall)) {
		for (const rule of spec.forbid ?? []) {
			if (!toolNames(rule.tool).includes(call.tool)) continue;
			if (rule.args !== undefined && matchValue(rule.args, call.args ?? call.rawArgs) !== null)
				continue;
			return {
				success: false,
				failReason: `called forbidden tool ${call.tool}${rule.reason ? ` (${rule.reason})` : ""}`,
				matchedSteps: 0,
				totalSteps: longest,
				branch: 0,
			};
		}
	}
	let best: (BranchResult & { branch: number; total: number }) | null = null;
	for (let i = 0; i < branches.length; i++) {
		const r = matchBranch(branches[i], run);
		if (r.ok) {
			if (!run.finished)
				return {
					success: false,
					failReason: `ran out of turns (${run.maxTurns}) before a final answer`,
					matchedSteps: r.matched,
					totalSteps: required(branches[i]),
					branch: i,
				};
			return { success: true, matchedSteps: r.matched, totalSteps: required(branches[i]), branch: i };
		}
		if (
			!best ||
			r.matched > best.matched ||
			(r.matched === best.matched && r.nearMiss && !best.nearMiss)
		)
			best = { ...r, branch: i, total: required(branches[i]) };
	}
	// branches always has at least one entry, so best is set here.
	const b = best as BranchResult & { branch: number; total: number };
	return {
		success: false,
		failReason: b.reason,
		matchedSteps: b.matched,
		totalSteps: b.total,
		branch: b.branch,
	};
}
