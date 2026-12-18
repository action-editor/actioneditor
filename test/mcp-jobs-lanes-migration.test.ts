import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { movedPath } from "../scripts/repo-organization/moved-path.mjs";
import { isFullEditorOnlyTool } from "../lib/fleet/browser-editor-replica";
import { EDITOR_VISION_TOOLS } from "../lib/fleet/editor-vision-fallback";
import { isSidecarTool, QWEN38_TEXT_TOOLS } from "../lib/fleet/features";
import { laneForTool } from "../lib/fleet/lane-liveness";
import {
	BROWSER_EDITOR_NAMED_EDIT_TOOLS,
	COMFY_PENDING_TOOLS,
	editorToolsHeldByComfy,
	VISION_PENDING_TOOLS,
} from "../lib/fleet/pending-scan";
import { DEFAULT_SOFT_PIN_MS, isHardPin, PIN_HARD_ARG, softPinMs, softPinTool } from "../lib/fleet/retry-pin";
import { SALAD_TRANSCRIBE_TOOLS } from "../lib/fleet/transcribe-replica";
import { LANE_TOOLS, laneForTool as jobLaneForTool, priorityFromArgs, RUNNER_KINDS, runnerKindsFor } from "../lib/mcp/job-lanes";
import { BROWSER_TOOL_NAMES } from "../lib/mcp/registry";
import { TRANSCRIBE_JOB_TOOLS } from "../lib/mcp/transcribe-job-tools";
import {
	SCHEMA_STATEMENTS,
	schemaColumn,
	schemaFor,
	schemaFunction,
	schemaHasFunction,
	schemaHasTable,
	schemaIndex,
	schemaPrivileges,
	schemaTable,
	SUPABASE_STUBS,
} from "./helpers/schema-sql";

/**
 * mcp_jobs' lanes in supabase/schema.sql: the lane columns, the SQL mapping
 * (mcp_job_lane_for, mcp_job_runner_kinds_for, mcp_job_priority_for), the
 * fill trigger and the backfill RPC. This pins what the schema has, that the
 * fill path reads no table, and that the SQL mapping agrees with the
 * TypeScript rules it restates (lane-liveness.ts laneForTool, job-lanes.ts,
 * retry-pin.ts, browser-editor-replica.ts).
 *
 * The last test runs the trigger itself in PGlite, on the table built from
 * the schema's own statements, when PGLITE_ENTRY is the path of
 * @electric-sql/pglite's dist/index.js (not a dependency of this repo).
 */

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const SCRIPT = "scripts/backfill-mcp-job-lanes.ts";

const squash = (text: string) => text.replace(/\s+/g, " ").trim();

/** One line without its `--` comment, leaving `--` inside a quoted string alone. */
function stripLineComment(line: string): string {
	let quoted = false;
	for (let i = 0; i < line.length; i++) {
		if (line[i] === "'") quoted = !quoted;
		else if (!quoted && line[i] === "-" && line[i + 1] === "-") return line.slice(0, i);
	}
	return line;
}

/** What Postgres runs: SQL without its comments, whitespace squashed. */
const executableOf = (text: string) => squash(text.split("\n").map(stripLineComment).join("\n"));

const quoted = (text: string) => [...text.matchAll(/'([^']*)'/g)].map((m) => m[1]);

interface SqlFunction {
	name: string;
	/** The parameter types, as the schema writes them without their quotes: `text, jsonb`. */
	argTypes: string;
	/** Everything before the body, on one line, with a space at each end. */
	head: string;
	/** The body between its dollar quotes: no comments, whitespace squashed, a space at each end. */
	body: string;
}

/** The lane functions, by name. */
const FUNCTION_NAMES = [
	"mcp_job_lane_for",
	"mcp_job_priority_for",
	"mcp_job_runner_kinds_for",
	"mcp_job_soft_pin_ms",
	"mcp_jobs_backfill_lanes",
	"mcp_jobs_fill_lane",
];

/** A function as supabase/schema.sql defines it. */
function fn(name: string): SqlFunction {
	const text = schemaFunction(name);
	const open = /\n\s+AS (\$\w*\$)\n/.exec(text);
	assert.ok(open, `${name}: a dollar-quoted body`);
	const first = text.split("\n")[0];
	const argTypes = first
		.slice(first.indexOf("(") + 1, first.indexOf(") RETURNS "))
		.split(/, (?="p_)/)
		.filter(Boolean)
		.map((param) =>
			param
				.replace(/^"\w+" /, "")
				.replace(/ DEFAULT .*$/, "")
				.replaceAll('"', ""),
		)
		.join(", ");
	return {
		name,
		argTypes,
		head: ` ${squash(text.slice(0, open.index))} `,
		body: ` ${executableOf(text.slice(open.index + open[0].length, text.lastIndexOf(open[1])))} `,
	};
}

/** Everything the schema says in a statement that starts by naming mcp_jobs, one statement each. */
const TABLE_STATEMENTS = SCHEMA_STATEMENTS.filter((s) =>
	/^(CREATE TABLE IF NOT EXISTS|ALTER TABLE( ONLY)?) "public"\."mcp_jobs"\s|^CREATE (UNIQUE )?INDEX "\w+" ON "public"\."mcp_jobs" |^CREATE OR REPLACE TRIGGER "\w+" .* ON "public"\."mcp_jobs" /.test(s),
);

const COLUMNS: [name: string, definition: string][] = [
	["lane", '"text"'],
	["runner_kinds", '"text"[]'],
	["priority", "smallint DEFAULT 30 NOT NULL"],
	["pin_instance_id", '"text"'],
	["pin_kind", '"text"'],
	["pin_until", "timestamp with time zone"],
	["parent_job_id", '"uuid"'],
	["batch_id", '"text"'],
	["wait_on_job_id", '"uuid"'],
	["not_before", "timestamp with time zone"],
	["requeued_at", "timestamp with time zone"],
	["lease_until", "timestamp with time zone"],
	["lease_owner", '"text"'],
	["lease_epoch", "integer DEFAULT 0 NOT NULL"],
	["result_ref", '"uuid"'],
	["lane_version", "smallint"],
];

const INDEXES = [
	{ name: "idx_mcp_jobs_claim", on: '("lane", "priority" DESC, "created_at")', where: `("status" = 'pending'::"text")` },
	{ name: "idx_mcp_jobs_lease", on: '("lease_until")', where: `("status" = 'running'::"text")` },
] as const;

// ─── The lane mapping, read from the SQL and run here ──────────────────────

type Args = Record<string, unknown>;

interface Arm {
	condition: string;
	lane: string | null;
	matches: (tool: string, args: Args) => boolean;
}

/** One `when` of mcp_job_lane_for. An arm of another shape fails the test, so it is read before it ships. */
function armMatcher(condition: string): Arm["matches"] {
	if (condition === "p_tool is null or p_tool = ''") return (tool) => !tool;
	let m = condition.match(/^p_tool = '(\w+)'$/);
	if (m) {
		const only = m[1];
		return (tool) => tool === only;
	}
	m = condition.match(/^p_tool in \(([^)]*)\)$/);
	if (m) {
		const tools = new Set(quoted(m[1]));
		return (tool) => tools.has(tool);
	}
	m = condition.match(/^p_tool in \(([^)]*)\) and lower\(btrim\(p_args ->> 'provider', E' \\t\\r\\n'\)\) = '(\w+)'$/);
	if (m) {
		const tools = new Set(quoted(m[1]));
		const provider = m[2];
		return (tool, args) => tools.has(tool) && String(args.provider ?? "").trim().toLowerCase() === provider;
	}
	m = condition.match(/^starts_with\(p_tool, '(\w+)'\)$/);
	if (m) {
		const prefix = m[1];
		return (tool) => tool.startsWith(prefix);
	}
	throw new Error(`an arm this test cannot read yet: ${condition}`);
}

/** The arms of one `select case ... else <lane> end`, and its else. */
function laneCase(body: string): { arms: Arm[]; otherwise: string | null } {
	const at = body.indexOf("select case ");
	const tail = body.match(/ else (null|'(\w+)') end $/);
	assert.ok(at >= 0 && tail?.index != null && tail.index > at, "mcp_job_lane_for is one case with an else");
	const arms = [...body.slice(at + "select case ".length, tail.index).matchAll(/when (.+?) then (null|'(\w+)')/g)].map((m) => ({
		condition: m[1],
		lane: m[3] ?? null,
		matches: armMatcher(m[1]),
	}));
	return { arms, otherwise: tail[2] ?? null };
}

const LANE_CASE = laneCase(fn("mcp_job_lane_for").body);
const ARMS: Arm[] = LANE_CASE.arms;

function sqlLane(tool: string, args: Args = {}): string | null {
	for (const arm of ARMS) if (arm.matches(tool, args)) return arm.lane;
	return LANE_CASE.otherwise;
}

/** The tab-only page tools, from the arm mcp_job_lane_for marks for them. */
const TAB_TOOLS = (() => {
	const arm = ARMS.find((a) => a.lane === "editor" && a.condition.includes("'provider_browse'"));
	assert.ok(arm, "the tab-only arm");
	return quoted(arm.condition);
})();

/**
 * Where the SQL lane is not lane-liveness.ts laneForTool's, and why:
 * - editor_captions_from_audio runs in the editor session's page;
 *   laneForTool reads it as transcription because isTranscribeJobTool lists it.
 * - the tab-only page tools and translate are claimed by the tab alone;
 *   laneForTool has no lane for them (no machine scan returns them).
 * - look_plan_ideas is run by the app (server).
 */
const LANE_OVERRIDES: Record<string, string> = {
	editor_captions_from_audio: "editor",
	translate: "language",
	look_plan_ideas: "server",
	...Object.fromEntries(TAB_TOOLS.map((tool) => [tool, "editor"])),
};

const TOOL_UNIVERSE = [
	...new Set<string>([
		...COMFY_PENDING_TOOLS,
		...VISION_PENDING_TOOLS,
		...SALAD_TRANSCRIBE_TOOLS,
		...QWEN38_TEXT_TOOLS,
		...BROWSER_EDITOR_NAMED_EDIT_TOOLS,
		...BROWSER_TOOL_NAMES,
		...TRANSCRIBE_JOB_TOOLS,
		...EDITOR_VISION_TOOLS,
		"clip_generate_ideas",
		"generate_social_meta",
		...ARMS.flatMap((arm) => quoted(arm.condition)).filter((tool) => /^[a-z]\w+$/.test(tool)),
		"editor_generate_portrait",
		"editor_not_yet_written",
		"worker_test",
		"some_new_tool",
		"",
	]),
];

const ARG_SHAPES: Args[] = [{}, { provider: "chrome" }, { provider: " Chrome " }, { provider: "comfy" }, { provider: 5 }];

// ─── Columns and indexes ────────────────────────────────────────────────────

test("every lane column, with its type and default", () => {
	for (const [name, definition] of COLUMNS) {
		assert.equal(schemaColumn("mcp_jobs", name), `"${name}" ${definition}`, `column ${name}`);
	}
});

test("pin_kind's check: hard, soft or none", () => {
	const check = TABLE_STATEMENTS.find((s) => s.includes('ADD CONSTRAINT "mcp_jobs_pin_kind_check" '));
	assert.ok(check, "the check is in the schema");
	assert.ok(check.includes(`CHECK ((("pin_kind" IS NULL) OR ("pin_kind" = ANY (ARRAY['hard'::"text", 'soft'::"text"]))))`));
});

test("the claim and lease indexes: partial, over the rows a claim and a lease sweep read", () => {
	for (const index of INDEXES) {
		assert.equal(
			schemaIndex(index.name),
			`CREATE INDEX "${index.name}" ON "public"."mcp_jobs" USING "btree" ${index.on} WHERE ${index.where};`,
			`missing or changed: ${index.name}`,
		);
	}
});

// ─── Functions and triggers ──────────────────────────────────────────────────

test("every function: search_path '', never security definer, execute for the service role alone", () => {
	for (const name of FUNCTION_NAMES) {
		const f = fn(name);
		assert.match(f.head, / SET "search_path" TO '' $/, `${name}: search_path ''`);
		assert.doesNotMatch(f.head, /SECURITY DEFINER/i, `${name}: runs as its caller`);
		const granted = schemaPrivileges(name).split("\n");
		assert.equal(granted.length, 2, `${name}: one revoke and one grant`);
		assert.match(granted[0], new RegExp(`^REVOKE ALL ON FUNCTION "public"\\."${name}"\\(.*\\) FROM PUBLIC;$`), name);
		assert.match(granted[1], new RegExp(`^GRANT ALL ON FUNCTION "public"\\."${name}"\\(.*\\) TO "service_role";$`), name);
	}
	assert.equal(fn("mcp_job_lane_for").argTypes, "text, jsonb");
	assert.equal(fn("mcp_job_runner_kinds_for").argTypes, "text, jsonb");
	assert.equal(fn("mcp_job_priority_for").argTypes, "jsonb");
	assert.equal(fn("mcp_job_soft_pin_ms").argTypes, "");
	assert.equal(fn("mcp_jobs_fill_lane").argTypes, "");
	assert.match(fn("mcp_job_runner_kinds_for").head, / RETURNS "text"\[\] LANGUAGE "plpgsql" IMMUTABLE PARALLEL SAFE SET "search_path" TO '' $/);
	// The Realtime wakes are gone: no function and no trigger sends one.
	for (const name of ["mcp_jobs_wake", "mcp_jobs_wake_requeue"]) assert.equal(schemaHasFunction(name), false, name);
});

test("the fill path reads no table: immutable mappings over the row's own tool and args", () => {
	for (const name of ["mcp_job_lane_for", "mcp_job_runner_kinds_for", "mcp_job_priority_for", "mcp_job_soft_pin_ms", "mcp_jobs_fill_lane"]) {
		// `is distinct from` compares; it reads nothing.
		const body = fn(name).body.replace(/\bis (not )?distinct from\b/g, "is distinct");
		assert.doesNotMatch(body, /\bfrom\b|\bjoin\b|\bperform\b|\bexecute\b|\binsert\b|\bupdate\b|\bdelete\b/, `${name} reads or writes nothing`);
	}
	for (const name of ["mcp_job_lane_for", "mcp_job_runner_kinds_for", "mcp_job_priority_for"]) {
		assert.match(fn(name).head, / IMMUTABLE PARALLEL SAFE /, `${name} immutable`);
	}
	assert.match(fn("mcp_job_soft_pin_ms").head, / STABLE PARALLEL SAFE /);
	const fill = fn("mcp_jobs_fill_lane").body;
	// Args are read once: the backfill's UPDATE OF tool hands the trigger a stored, maybe TOASTed, value.
	assert.match(fill, /a constant jsonb := coalesce\(new\.args, '\{\}'::jsonb\) \|\| '\{\}'::jsonb;/);
	for (const column of ["lane", "runner_kinds", "priority", "parent_job_id", "batch_id", "wait_on_job_id", "requeued_at", "pin_instance_id", "pin_kind", "pin_until", "lane_version"]) {
		assert.match(fill, new RegExp(`new\\.${column} := `), `fills ${column}`);
	}
	// What other writers own, it leaves alone.
	for (const column of ["not_before", "lease_until", "lease_owner", "lease_epoch", "result_ref"]) {
		assert.doesNotMatch(fill, new RegExp(`new\\.${column}\\b`), `leaves ${column}`);
	}
	assert.match(fill, /new\.lane_version := 1; return new;/);
});

test("the triggers: the fill before an insert or an args or tool write, and no wake", () => {
	const triggers = TABLE_STATEMENTS.filter((s) => s.startsWith("CREATE OR REPLACE TRIGGER "));
	assert.ok(
		triggers.includes(
			'CREATE OR REPLACE TRIGGER "mcp_jobs_fill_lane" BEFORE INSERT OR UPDATE OF "args", "tool" ON "public"."mcp_jobs" FOR EACH ROW EXECUTE FUNCTION "public"."mcp_jobs_fill_lane"();',
		),
	);
	const names = triggers.map((s) => /^CREATE OR REPLACE TRIGGER "(\w+)" /.exec(s)?.[1]);
	assert.deepEqual(names, ["mcp_jobs_fill_host_tag", "mcp_jobs_fill_lane"]);
	// BEFORE triggers fire in name order, and the host tag (the only other one) leaves args alone:
	// the fill reads the args the insert wrote.
	assert.doesNotMatch(schemaFunction("mcp_jobs_fill_host_tag"), /new\.args\s*:=/i);
});

// ─── The mapping against the TypeScript rules ───────────────────────────────

test("the lane case lists every tool of the fleet's pending lists", () => {
	const listed = new Set(ARMS.flatMap((arm) => quoted(arm.condition)));
	for (const list of [COMFY_PENDING_TOOLS, VISION_PENDING_TOOLS, SALAD_TRANSCRIBE_TOOLS, QWEN38_TEXT_TOOLS, BROWSER_EDITOR_NAMED_EDIT_TOOLS]) {
		for (const tool of list) assert.ok(listed.has(tool), `mcp_job_lane_for names ${tool}`);
	}
});

test("the lane is lane-liveness.ts laneForTool's for every tool and provider, apart from the overrides", () => {
	for (const tool of TOOL_UNIVERSE) {
		for (const args of ARG_SHAPES) {
			// A tool the liveness lists do not name is editor work.
			const want = tool in LANE_OVERRIDES ? LANE_OVERRIDES[tool] : (laneForTool(tool, args) ?? (tool ? "editor" : null));
			assert.equal(sqlLane(tool, args), want, `${tool} ${JSON.stringify(args)}`);
			// And job-lanes.ts laneForTool, the TypeScript twin, agrees everywhere.
			assert.equal(sqlLane(tool, args), jobLaneForTool(tool, args), `job-lanes.ts: ${tool} ${JSON.stringify(args)}`);
		}
	}
	// A Chrome picture or animation is editor work; the same tool for Comfy is not.
	assert.equal(sqlLane("editor_generate_image", { provider: "chrome" }), "editor");
	assert.equal(sqlLane("editor_generate_image", {}), "comfy");
	assert.equal(sqlLane("editor_animate_image", { provider: " CHROME " }), "editor");
});

test("each lane override is still needed", () => {
	for (const [tool, lane] of Object.entries(LANE_OVERRIDES)) {
		assert.notEqual(laneForTool(tool, {}), lane, `${tool}: laneForTool now says ${lane}; drop the override`);
	}
	assert.equal(TAB_TOOLS.length, 8);
});

test("runner kinds: lane-liveness.ts's kinds, and an arm for every lane", () => {
	const liveness = read("lib/fleet/lane-liveness.ts");
	const union = liveness.match(/export type RunnerKind =([\s\S]*?);/);
	assert.ok(union, "RunnerKind union");
	const known = new Set([...union[1].matchAll(/"(\w+)"/g)].map((m) => m[1]));
	const body = fn("mcp_job_runner_kinds_for").body;
	const kinds = new Set(
		[...body.matchAll(/'(salad_\w+|box_\w+|clore_\w+|own_gpu|tab|worker_page)'/g)].map((m) => m[1]),
	);
	// worker_page is a box's Chrome page: it claims as box_chrome. No
	// clore_vision_fallback (no runner claims as it).
	assert.deepEqual([...kinds].sort(), [...known].filter((k) => k !== "worker_page").sort());
	assert.deepEqual([...kinds].sort(), [...RUNNER_KINDS].sort(), "job-lanes.ts RUNNER_KINDS, exactly");
	const caseLanes = new Set([...body.matchAll(/when ((?:'\w+'(?:, )?)+) then/g)].flatMap((m) => quoted(m[1])));
	const lanes = new Set(ARMS.map((arm) => arm.lane).filter((lane): lane is string => lane !== null));
	assert.deepEqual([...caseLanes].sort(), [...lanes].filter((lane) => lane !== "server").sort());
	// __tabOnly leaves the tab alone or nobody.
	assert.match(body, /if v_tab_only then v_kinds := case when 'tab' = any\(v_kinds\) then array\['tab'\] else '\{\}'::text\[\] end; end if; return array_remove\(v_kinds, null\);/);
});

// ─── The lane rules ─────────────────────────────────────────────────────────

/** The named edit tools: mcp_job_lane_for's editor arm that lists set_build_tour. */
const NAMED_EDIT_TOOLS = (() => {
	const arm = ARMS.find((a) => a.lane === "editor" && a.condition.includes("'set_build_tour'"));
	assert.ok(arm, "the named edit tools arm");
	return quoted(arm.condition);
})();

/** The editor-lane branch that leaves a job to the tab alone: the tools it spares. */
function tabAloneBranch(): string[] {
	const body = fn("mcp_job_runner_kinds_for").body;
	const m = body.match(
		/if v_lane = 'editor' and not starts_with\(p_tool, 'editor_'\) and p_tool not in \(([^)]*)\) then v_kinds := array\[case when v_tab then 'tab' end\];/,
	);
	assert.ok(m, "the tab-alone branch");
	return quoted(m[1]);
}

test("a tool no arm names is editor work, null or empty is no lane, the server tools stay server", () => {
	assert.equal(LANE_CASE.otherwise, "editor");
	for (const tool of ["some_new_tool", "worker_test", "link_stats", "rss_poll_feed", "provider_browse"]) {
		assert.equal(sqlLane(tool), "editor", tool);
		assert.equal(jobLaneForTool(tool, {}), "editor", `job-lanes.ts ${tool}`);
	}
	assert.equal(sqlLane(""), null);
	assert.equal(sqlLane("look_plan_ideas"), "server");
	assert.equal(sqlLane("generate_run"), "render");
	assert.equal(sqlLane("editor_not_yet_written"), "editor");
});

test("an unnamed editor-lane tool is the tab's alone, as job-lanes.ts runnerKindsFor has it", () => {
	const named = tabAloneBranch();
	assert.deepEqual(named, NAMED_EDIT_TOOLS);
	// The same named tools as job-lanes.ts's editor lane (its editor_* tools aside).
	assert.deepEqual([...named].sort(), LANE_TOOLS.editor.filter((tool) => !tool.startsWith("editor_")).sort());
	// The tab-only page tools fall in this branch; their old list is gone from the runner kinds.
	for (const tool of TAB_TOOLS) assert.ok(!named.includes(tool) && !tool.startsWith("editor_"), tool);
	const body = fn("mcp_job_runner_kinds_for").body;
	assert.doesNotMatch(body, /'provider_browse'/);
	// The pin is the one the trigger reads into pin_instance_id.
	assert.ok(
		body.includes(
			"v_pinned constant boolean := coalesce(jsonb_typeof(a -> '__instanceId') = 'string' and btrim(a ->> '__instanceId', v_ws) <> '', false);",
		),
	);
	// The pin is part of v_tab, so it takes the tab off every lane.
	assert.ok(
		body.includes(
			`v_tab constant boolean := not (a @> '{"__workerOnly": true}' or a @> '{"__comfyJob": true}' or a @> '{"__sidecarJob": true}') and not v_pinned;`,
		),
	);
	assert.match(body, /if p_tool = 'translate' then v_kinds := array\[case when v_tab then 'tab' end\];/);
	// What runnerKindsFor answers for the same tools and stamps.
	const tabAlone = (args: Args) =>
		args.__workerOnly === true ||
		args.__comfyJob === true ||
		args.__sidecarJob === true ||
		typeof args.__instanceId === "string"
			? []
			: ["tab"];
	const stamps: Args[] = [
		{},
		{ __workerOnly: true },
		{ __comfyJob: true },
		{ __sidecarJob: true },
		{ __instanceId: "box-1" },
		{ __tabOnly: true },
		{ __sessionId: "s1" },
		{ __background: true },
	];
	for (const tool of ["some_new_tool", "worker_test", "translate", ...TAB_TOOLS]) {
		for (const args of stamps) assert.deepEqual(runnerKindsFor(tool, args), tabAlone(args), `${tool} ${JSON.stringify(args)}`);
	}
});

test("the runner kinds never read a realm stamp; the realm is the claim's rule", () => {
	const body = fn("mcp_job_runner_kinds_for").body;
	assert.doesNotMatch(body, /__sessionId|__deviceId/);
	for (const tool of ["editor_add_text", "source_transcribe", "generate_social_meta", "editor_compose_image", "some_new_tool"]) {
		for (const realm of [{ __sessionId: "s1" }, { __deviceId: "d1" }]) {
			assert.deepEqual(runnerKindsFor(tool, realm), runnerKindsFor(tool, {}), `${tool} ${JSON.stringify(realm)}`);
		}
	}
});

test("the priority rule, and job-lanes.ts priorityFromArgs reads the same table", () => {
	const { body } = fn("mcp_job_priority_for");
	assert.ok(body.includes(`v_background constant boolean := a @> '{"__background": true}' or a @> '{"__platform": true}';`));
	assert.ok(body.includes("v_base constant integer := case when v_background then 20 else 30 end;"));
	assert.ok(body.includes("if jsonb_typeof(a -> '__priority') is distinct from 'number' then return v_base; end if;"));
	assert.ok(body.includes("v_set := round((a ->> '__priority')::numeric);"));
	assert.ok(
		body.includes(
			"if v_background then v_priority := case when v_set >= 20 then 20 else least(20, v_base + least(v_set, 0)) end; else v_priority := case when v_set >= 20 then least(v_set, 80) else v_base + v_set end; end if; return greatest(least(v_priority, 80), 0)::smallint;",
		),
	);
	// The table, also run against PostgreSQL: [stamp, plain, background or platform].
	const table: Array<[unknown, number, number]> = [
		[-1, 29, 19],
		[0, 30, 20],
		[19, 49, 20],
		[20, 20, 20],
		[50, 50, 20],
		[80, 80, 20],
		[100, 80, 20],
		["x", 30, 20],
		[undefined, 30, 20],
		[-1.5, 28, 18],
		[49.5, 50, 20],
		[-100, 0, 0],
	];
	for (const [stamp, plain, background] of table) {
		const withStamp = (args: Args) => (stamp === undefined ? args : { ...args, __priority: stamp });
		assert.equal(priorityFromArgs(withStamp({})), plain, `plain ${String(stamp)}`);
		assert.equal(priorityFromArgs(withStamp({ __background: true })), background, `background ${String(stamp)}`);
		assert.equal(priorityFromArgs(withStamp({ __platform: true })), background, `platform ${String(stamp)}`);
	}
});

test("the light editor's refusals are browser-editor-replica.ts isFullEditorOnlyTool's, exactly", () => {
	const body = fn("mcp_job_runner_kinds_for").body;
	const named = body.match(/or p_tool in \(([^)]*)\) or case when p_tool = 'ai_load_model'/);
	assert.ok(named, "the full-editor tool list");
	// Not the captions: every editor tier bakes Whisper.
	assert.deepEqual(quoted(named[1]), ["editor_generate_portrait", "ai_create_cloned_voice", "ai_preview_voice"]);
	for (const tool of quoted(named[1])) assert.equal(isFullEditorOnlyTool(tool, {}), true, tool);
	assert.equal(isFullEditorOnlyTool("editor_captions_from_audio", {}), false);
	const categories = body.match(/case when p_tool = 'ai_load_model' then a ->> 'category' in \(([^)]*)\)/);
	assert.ok(categories, "ai_load_model categories");
	for (const category of quoted(categories[1])) assert.equal(isFullEditorOnlyTool("ai_load_model", { category }), true, category);
	assert.equal(isFullEditorOnlyTool("ai_load_model", { category: "tts", voiceId: "clone:x" }), false, "only the category counts");
	for (const args of [{ voiceId: "clone:x" }, { voiceIds: ["a", "clone:x"] }, { cast: [{ voiceId: "clone:x" }] }]) {
		assert.equal(isFullEditorOnlyTool("editor_export_video", args), true, JSON.stringify(args));
	}
	for (const path of ["$.voiceId ? (@ starts with \"clone:\")", "$.voiceIds[*] ? (@ starts with \"clone:\")", "$.cast[*] ? (@.voiceId starts with \"clone:\")"]) {
		assert.ok(body.includes(`a @? 'strict ${path}'`), path);
	}
	assert.equal(isFullEditorOnlyTool("editor_generate_image", { provider: "chrome" }), true);
});

// ─── Runner kinds, row by row ───────────────────────────────────────────────

/**
 * Six groups of rows where the runner kinds are easy to get wrong, with what
 * mcp_job_runner_kinds_for answers for each (the last test asks PostgreSQL
 * when PGlite is there). Sets: the column is read with `= any`. A user's own
 * GPU machine ('own_gpu') takes compare and Comfy work.
 */
const ALIGNED: Array<[group: number, tool: string, args: Args, kinds: string[]]> = [
	// 1. __sidecarJob (and __comfyJob) on page work: no page claims it.
	[1, "editor_add_text", { __sidecarJob: true }, []],
	[1, "template_render_video", { __sidecarJob: true }, []],
	[1, "source_transcribe", { __sidecarJob: true }, ["salad_transcribe"]],
	[1, "editor_add_text", { __comfyJob: true }, []],
	[1, "generate_run", { __comfyJob: true }, []],
	[1, "source_transcribe", { __comfyJob: true }, ["salad_transcribe"]],
	// The editor box's page still takes a vision sidecar stamped for it.
	[1, "media_understand", { __sidecarJob: true }, ["salad_vision", "box_chrome"]],
	// 2. __comfyJob on language: the 9B box's controller runs it, and it alone.
	[2, "generate_social_meta", { __comfyJob: true }, ["box_chrome"]],
	[2, "clip_generate_ideas", { __comfyJob: true }, ["box_chrome"]],
	[2, "director_ask", { __comfyJob: true }, ["box_chrome"]],
	// 3. The captions: the light editor has Whisper too.
	[3, "editor_captions_from_audio", {}, ["tab", "box_chrome", "box_chrome_light"]],
	[3, "editor_captions_from_audio", { voiceId: "clone:x" }, ["tab", "box_chrome"]],
	// 4. A Chrome animation: off every box scan, the tab alone.
	[4, "editor_animate_image", { provider: "chrome" }, ["tab"]],
	[4, "editor_generate_image", { provider: "chrome" }, ["tab", "box_chrome"]],
	// 5. A box pin takes the tab off every lane.
	[5, "editor_generate_image", { __instanceId: "box-1" }, ["clore_comfy", "own_gpu"]],
	[5, "source_transcribe", { __instanceId: "box-1" }, ["salad_transcribe", "box_chrome"]],
	[5, "generate_social_meta", { __instanceId: "box-1" }, ["box_chrome"]],
	[5, "editor_add_text", { __instanceId: "box-1" }, ["box_chrome", "box_chrome_light"]],
	[5, "source_index_vision", { __instanceId: "box-1", __browserIndex: true }, ["salad_vision", "box_chrome"]],
	// 6. No clore_vision_fallback.
	[6, "media_understand", {}, ["salad_vision", "box_chrome"]],
	[6, "queue_qc_render", {}, ["salad_vision", "box_chrome"]],
	[6, "source_index_moments", {}, ["salad_vision", "box_chrome"]],
];

test("the six groups of rows are runnerKindsFor's", () => {
	for (const [group, tool, args, kinds] of ALIGNED) {
		assert.deepEqual([...runnerKindsFor(tool, args)].sort(), [...kinds].sort(), `group ${group}: ${tool} ${JSON.stringify(args)}`);
	}
	assert.deepEqual([...new Set(ALIGNED.map(([group]) => group))], [1, 2, 3, 4, 5, 6]);
});

test("the SQL says each group's rule", () => {
	const { body } = fn("mcp_job_runner_kinds_for");
	// It reads the lane from mcp_job_lane_for.
	assert.match(body, /v_lane constant text := public\.mcp_job_lane_for\(p_tool, p_args\);/);
	// 1. Page kinds on transcription, render and editor work need neither stamp.
	assert.ok(body.includes(`v_page_plain constant boolean := not (a @> '{"__comfyJob": true}' or a @> '{"__sidecarJob": true}');`));
	assert.ok(
		body.includes(
			"v_kinds := array['salad_transcribe', case when v_tab then 'tab' end, case when v_page_plain then 'box_chrome' end];",
		),
	);
	assert.ok(body.includes("and v_page_plain then 'box_chrome' end"), "render/editor box_chrome needs v_page_plain");
	assert.ok(body.includes("case when v_box_scan and v_page_plain and not v_full_editor then 'box_chrome_light' end"));
	// The vision lanes keep the stamped box page: v_page reads __comfyJob only.
	assert.ok(body.includes(`v_page constant boolean := not a @> '{"__comfyJob": true}';`));
	// 2. The language arm lists the box unconditionally.
	assert.match(body, /case when v_tab and p_tool <> 'director_ask' then 'tab' end, 'box_chrome'\];/);
	// 3. The captions are not full-editor-only.
	assert.doesNotMatch(body, /'editor_captions_from_audio'/);
	// 4. The editor scan: editor_* less the Comfy box's tools.
	const scan = body.match(/v_box_scan constant boolean := p_tool not in \(([^)]*)\);/);
	assert.ok(scan, "v_box_scan");
	assert.deepEqual(quoted(scan[1]).sort(), [...new Set(editorToolsHeldByComfy())].sort());
	// 5. The pin is part of v_tab, and the tab arms read v_tab alone.
	assert.doesNotMatch(body, /not v_pinned then 'tab'/);
	assert.match(body, /and not v_pinned;/);
	// 6. No fallback kind.
	assert.doesNotMatch(body, /clore_vision_fallback/);
});

// ─── Language is page work ──────────────────────────────────────────────────

/**
 * Language rows: a stamped one keeps the 9B box alone, whose controller runs
 * it; an unstamped one keeps the tab too.
 */
const LANGUAGE_ROWS: Array<[tool: string, args: Args, kinds: string[]]> = [
	["generate_social_meta", { __comfyJob: true }, ["box_chrome"]],
	["clip_generate_ideas", { __sidecarJob: true }, ["box_chrome"]],
	["clip_generate_ideas", { __comfyJob: true, __workerOnly: true }, ["box_chrome"]],
	["generate_social_meta", { __comfyJob: true, __instanceId: "clore-80994" }, ["box_chrome"]],
	["director_ask", { __sidecarJob: true }, ["box_chrome"]],
	["translate", { __comfyJob: true }, []],
	["generate_social_meta", {}, ["tab", "box_chrome"]],
	["clip_generate_ideas", { __workerOnly: true }, ["box_chrome"]],
	["clip_generate_ideas", { __instanceId: "box-1" }, ["box_chrome"]],
];

test("language: a stamped language row lists the 9B box alone", () => {
	for (const [tool, args, kinds] of LANGUAGE_ROWS) {
		assert.deepEqual([...runnerKindsFor(tool, args)].sort(), [...kinds].sort(), `${tool} ${JSON.stringify(args)}`);
	}
});

test("soft pins: only retry-pin.ts softPinTool's tools, and every stamp isHardPin reads makes the pin hard", () => {
	const fill = fn("mcp_jobs_fill_lane").body;
	const tools = fill.match(/if new\.tool in \(([^)]*)\) and not coalesce\(/);
	assert.ok(tools, "the soft-pin tool list");
	const listed = quoted(tools[1]);
	assert.deepEqual(listed.sort(), TOOL_UNIVERSE.filter((tool) => tool && softPinTool(tool)).sort());
	for (const tool of listed) assert.equal(isSidecarTool(tool), true, tool);
	const hard = fill.slice(fill.indexOf("and not coalesce("), fill.indexOf(", false) then v_ms := public.mcp_job_soft_pin_ms();"));
	const sqlKeys = new Set([...hard.matchAll(/"(__\w+)"|'(__\w+)'/g)].map((m) => m[1] ?? m[2]));
	const source = read("lib/fleet/retry-pin.ts");
	const isHardPinSource = source.slice(source.indexOf("export function isHardPin"), source.indexOf("\n}\n", source.indexOf("export function isHardPin")));
	const tsKeys = new Set([PIN_HARD_ARG, ...[...isHardPinSource.matchAll(/args\.(__\w+)/g)].map((m) => m[1])]);
	assert.deepEqual([...sqlKeys].sort(), [...tsKeys].sort());
	const value: Record<string, unknown> = { __pinHard: true, __aiLoadRouted: true, __parallelBoxes: 2, __plate: 0, __line: 0 };
	for (const key of sqlKeys) assert.equal(isHardPin({ [key]: value[key] ?? "x" }), true, key);
	// The pin claimers read: __instanceId (lib/fleet/scheduler.ts pinnedInstanceId).
	assert.match(fill, /v_pin := case when jsonb_typeof\(a -> '__instanceId'\) = 'string' then nullif\(btrim\(a ->> '__instanceId', v_ws\), ''\) end;/);
	assert.match(read("lib/fleet/scheduler.ts"), /export function pinnedInstanceId\(args: Record<string, unknown>\): string \| null \{\s*const v = args\.__instanceId;/);
});

test("the soft-pin window is JOB_SOFT_PIN_MS's, read from app.job_soft_pin_ms", () => {
	const { body } = fn("mcp_job_soft_pin_ms");
	assert.match(body, /current_setting\('app\.job_soft_pin_ms', true\)/);
	const defaults = [...body.matchAll(/return ([1-9]\d*);/g)].map((m) => Number(m[1]));
	assert.deepEqual(defaults, [DEFAULT_SOFT_PIN_MS, DEFAULT_SOFT_PIN_MS]);
	const off = body.match(/if v in \(([^)]*)\) then return 0;/);
	assert.ok(off, "the off words");
	for (const word of quoted(off[1])) assert.equal(softPinMs({ JOB_SOFT_PIN_MS: word }), 0, word);
	// pin_until runs from the later of created_at and a requeue (retry-pin.ts pinnedSinceMs).
	assert.match(
		fn("mcp_jobs_fill_lane").body,
		/new\.pin_until := greatest\(coalesce\(new\.created_at, now\(\)\), coalesce\(new\.requeued_at, '-infinity'::timestamptz\)\) \+ v_ms \* interval '1 millisecond';/,
	);
});


// ─── Who is talking in the tab, CLIP windows on a box ───────────────────────

/** Who-is-talking and CLIP rows, by the TypeScript twin. */
const SPEAKERS_TAB_ROWS: Array<[tool: string, args: Args, kinds: string[]]> = [
	// box_chrome: the editor's Chrome as the backup.
	["source_index_speakers", {}, ["salad_vision", "box_chrome"]],
	["source_index_speakers", { __browserIndex: true }, ["tab", "salad_vision", "box_chrome"]],
	["source_index_speakers", { __browserIndex: true, __tabOnly: true }, ["tab"]],
	["source_index_speakers", { __tabOnly: true }, ["tab"]],
	["source_index_speakers", { __browserIndex: true, __workerOnly: true }, ["salad_vision", "box_chrome"]],
	["source_index_speakers", { __browserIndex: true, __instanceId: "salad-vision-1" }, ["salad_vision", "box_chrome"]],
	["source_index_speakers", { __sidecarJob: true, __editorVision: "clore-80994" }, ["salad_vision", "box_chrome"]],
	["source_index_speakers", { __comfyJob: true }, ["salad_vision"]],
	["source_search_vision", { model: "clip_vit_b32" }, ["salad_vision", "box_chrome"]],
	["source_index_segments", { __reindexModel: "clip_vit_b32" }, ["salad_vision", "box_chrome"]],
	["source_index_segments", { __browserIndex: true }, ["tab", "salad_vision", "box_chrome"]],
];

test("speakers in the tab: the tab joins the vision box when the job was offered there, and a CLIP job keeps the boxes", () => {
	for (const [tool, args, kinds] of SPEAKERS_TAB_ROWS) {
		assert.deepEqual([...runnerKindsFor(tool, args)].sort(), [...kinds].sort(), `${tool} ${JSON.stringify(args)}`);
	}
});

// ─── Card meaning vectors in the vision_index lane ──────────────────────────

test("the card job: the vision_index lane in the SQL and both TypeScript twins, a soft box pin, the CLIP pair's runner kinds", () => {
	assert.equal(sqlLane("source_embed_cards"), "vision_index");
	assert.equal(laneForTool("source_embed_cards", {}), "vision_index");
	assert.equal(jobLaneForTool("source_embed_cards", {}), "vision_index");
	assert.equal(softPinTool("source_embed_cards"), true);
	assert.match(fn("mcp_jobs_fill_lane").body, /'source_index_speakers', 'source_embed_cards', 'set_generate_room'/);
	// Runner kinds come from the vision_index arm, which names no tool: the CLIP pair's kinds.
	assert.deepEqual(runnerKindsFor("source_embed_cards", {}), runnerKindsFor("source_index_segments", {}));
	assert.deepEqual(
		runnerKindsFor("source_embed_cards", { __browserIndex: true }),
		runnerKindsFor("source_index_segments", { __browserIndex: true }),
	);
});

// ─── The backfill ────────────────────────────────────────────────────────────

test("the backfill RPC fills live rows only, 500 at most, oldest first, through the trigger", () => {
	const f = fn("mcp_jobs_backfill_lanes");
	assert.equal(f.argTypes, "integer, timestamp with time zone, uuid, boolean");
	assert.match(f.body, /where j\.status in \('pending', 'running', 'paused'\) and \(p_refill or j\.lane_version is null\)/);
	assert.match(f.body, /order by j\.created_at, j\.id limit least\(greatest\(coalesce\(p_limit, 500\), 1\), 500\) for update of j skip locked/);
	assert.match(f.body, /update public\.mcp_jobs j set tool = j\.tool from picked p where j\.id = p\.id/);
	// The keyset matches the order.
	assert.match(f.body, /j\.created_at > p_after_created_at or \(j\.created_at = p_after_created_at and j\.id > coalesce\(p_after_id,/);
});

test("the backfill script calls the RPC by its parameter names, and is a dry run unless --apply", () => {
	const script = read(SCRIPT);
	const params = [...fn("mcp_jobs_backfill_lanes").head.matchAll(/"(p_\w+)" /g)].map((m) => m[1]);
	assert.deepEqual(params, ["p_limit", "p_after_created_at", "p_after_id", "p_refill"]);
	const call = script.match(/rpc\("mcp_jobs_backfill_lanes", \{([^}]*)\}\)/);
	assert.ok(call, "the RPC call");
	assert.deepEqual([...call[1].matchAll(/(p_\w+):/g)].map((m) => m[1]), params);
	assert.match(script, /const LIVE = \["pending", "running", "paused"\];/);
	assert.match(script, /const BATCH = 500;/);
	const main = script.slice(script.indexOf("async function main()"));
	assert.ok(main.indexOf("if (!APPLY) {") >= 0 && main.indexOf("if (!APPLY) {") < main.indexOf("await pass("), "dry run first");
});

test("every file the lane functions cite exists", () => {
	const cited = new Set(
		[...FUNCTION_NAMES.map(schemaFunction).join("\n").matchAll(/\b((?:lib|app|packages|scripts|test)\/[\w./[\]-]+?\.tsx?)\b/g)].map((m) => m[1]),
	);
	assert.ok(cited.size >= 3);
	// A function keeps its comments as it was written, so a path it cites follows later moves here
	// (scripts/repo-organization/moves.json).
	for (const file of cited) assert.ok(existsSync(join(process.cwd(), movedPath(file))), file);
});

// ─── What is gone, and the blender arm ──────────────────────────────────────

test("no svg lane, no Lightning studio kind, no CLIP rule; account_clip_ideas and the studios' table are gone", () => {
	for (const name of ["mcp_job_lane_for", "mcp_job_runner_kinds_for", "mcp_jobs_fill_lane"]) {
		assert.doesNotMatch(fn(name).body, /svg|lightning|v_studio|v_clip|account_clip_ideas/, name);
	}
	assert.equal(jobLaneForTool("account_clip_ideas", {}), "editor");
	assert.equal(schemaHasTable("account_clip_ideas"), false);
	assert.equal(schemaHasTable("user_lightning_studios"), false);
	assert.equal(SCHEMA_STATEMENTS.filter((s) => /lightning|omnisvg/i.test(s)).length, 0);
	// A box's GPU mode: the same list as lib/fleet/types.ts, without svg.
	assert.ok(
		schemaTable("worker_instances").includes(
			`CONSTRAINT "worker_instances_gpu_mode_check" CHECK (("gpu_mode" = ANY (ARRAY['chrome'::"text", 'comfy'::"text", 'llm'::"text", 'idle'::"text"])))`,
		),
	);
	assert.deepEqual([...read("lib/fleet/types.ts").matchAll(/export const GPU_MODES: GpuMode\[\] = \[([^\]]+)\]/g)].map((m) => m[1]), ['"chrome", "comfy", "llm", "idle"']);
});

test("the blender arm: the Comfy image's Blender, and a person's own Space built with it", () => {
	assert.ok(fn("mcp_job_runner_kinds_for").body.includes("when 'blender' then v_kinds := array['clore_comfy', 'box_chrome_light'];"));
	for (const tool of ["object_bake_blender", "object_edit_mesh", "set_generate_room"]) {
		assert.equal(sqlLane(tool), "blender", tool);
		assert.deepEqual([...runnerKindsFor(tool, {})].sort(), ["box_chrome_light", "clore_comfy"], tool);
	}
});

// ── The SQL, in Postgres (PGlite) ──────────────────────────────────────────

interface Pg {
	query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
	exec(sql: string): Promise<unknown>;
	close(): Promise<void>;
}

const PGLITE = process.env.PGLITE_ENTRY ?? "";

test(
	"in Postgres: the functions answer as the TypeScript twins for every tool and stamp, and the trigger fills a row",
	{ skip: existsSync(PGLITE) ? false : "PGLITE_ENTRY is not the path of @electric-sql/pglite's dist/index.js" },
	async () => {
		const { PGlite } = (await import(pathToFileURL(PGLITE).href)) as { PGlite: new () => Pg };
		const pg = new PGlite();
		const q = async (text: string, params?: unknown[]) => (await pg.query(text, params)).rows;
		// The table as the schema makes it: its keys, indexes and triggers with the functions they run.
		await pg.exec(SUPABASE_STUBS);
		await pg.exec(schemaFor({ tables: ["mcp_jobs"], functions: ["mcp_jobs_backfill_lanes"] }));
		const sorted = (kinds: unknown) => (Array.isArray(kinds) ? [...kinds].sort() : kinds);

		// Lane, runner kinds and priority, for every tool under every stamp set.
		const stamps: Args[] = [
			...ARG_SHAPES,
			{ __workerOnly: true },
			{ __comfyJob: true },
			{ __sidecarJob: true },
			{ __instanceId: "box-1" },
			{ __tabOnly: true },
			{ __browserIndex: true },
			{ __browserIndex: true, __tabOnly: true },
			{ __sessionId: "s1" },
			{ __background: true, __priority: 5 },
			{ voiceId: "clone:x" },
			{ category: "txt2img" },
			{ mode: "describe", __browserIndex: true },
			{ mode: "transcribe", __browserIndex: true },
		];
		const cases = TOOL_UNIVERSE.flatMap((tool) => stamps.map((args) => ({ tool, args })));
		const answers = await q(
			`select t.n, public.mcp_job_lane_for(t.tool, t.args::jsonb) as lane,
			        public.mcp_job_runner_kinds_for(t.tool, t.args::jsonb) as kinds,
			        public.mcp_job_priority_for(t.args::jsonb) as priority
			   from unnest($1::text[], $2::text[]) with ordinality as t(tool, args, n) order by t.n`,
			[cases.map((c) => c.tool), cases.map((c) => JSON.stringify(c.args))],
		);
		assert.equal(answers.length, cases.length);
		assert.ok(cases.length > 1000, `${cases.length} pairs`);
		for (const [i, { tool, args }] of cases.entries()) {
			const at = `${tool} ${JSON.stringify(args)}`;
			assert.equal(answers[i].lane, jobLaneForTool(tool, args), `lane: ${at}`);
			// No lane, no kinds: the SQL answers null where the twin answers an empty list.
			assert.deepEqual(sorted(answers[i].kinds ?? []), [...runnerKindsFor(tool, args)].sort(), `runner kinds: ${at}`);
			assert.equal(answers[i].priority, priorityFromArgs(args), `priority: ${at}`);
		}

		// The rows spelled out above, through the trigger.
		const rows: Array<[tool: string, args: Args, kinds: string[]]> = [
			...ALIGNED.map(([, tool, args, kinds]) => [tool, args, kinds] as [string, Args, string[]]),
			...LANGUAGE_ROWS,
			...SPEAKERS_TAB_ROWS,
		];
		for (const [tool, args, kinds] of rows) {
			const [row] = await q("insert into public.mcp_jobs (user_id, tool, args) values ('u1', $1, $2::jsonb) returning runner_kinds, lane, lane_version", [
				tool,
				JSON.stringify(args),
			]);
			assert.deepEqual(sorted(row.runner_kinds), [...kinds].sort(), `${tool} ${JSON.stringify(args)}`);
			assert.equal(row.lane, jobLaneForTool(tool, args));
			assert.equal(row.lane_version, 1);
		}

		// Pins: soft for a sidecar tool, for the soft-pin window from created_at; hard with a hard stamp or for any other tool.
		const pin = async (tool: string, args: Args) =>
			(
				await q(
					"insert into public.mcp_jobs (user_id, tool, args) values ('u1', $1, $2::jsonb) returning pin_instance_id, pin_kind, (extract(epoch from pin_until - created_at) * 1000)::int as ms, parent_job_id, batch_id",
					[tool, JSON.stringify(args)],
				)
			)[0];
		assert.deepEqual(await pin("media_understand", { __instanceId: " box-1 " }), {
			pin_instance_id: "box-1",
			pin_kind: "soft",
			ms: DEFAULT_SOFT_PIN_MS,
			parent_job_id: null,
			batch_id: null,
		});
		assert.equal((await pin("media_understand", { __instanceId: "box-1", [PIN_HARD_ARG]: true })).pin_kind, "hard");
		assert.equal((await pin("editor_add_text", { __instanceId: "box-1" })).pin_kind, "hard");
		assert.deepEqual(await pin("editor_add_text", { __batchId: " b1 ", __parentJobId: "0b5f7a52-8d4e-4a8e-9c1b-2f3a4b5c6d7e" }), {
			pin_instance_id: null,
			pin_kind: null,
			ms: null,
			parent_job_id: "0b5f7a52-8d4e-4a8e-9c1b-2f3a4b5c6d7e",
			batch_id: "b1",
		});
		// The window is app.job_soft_pin_ms when it is set; off makes every pin hard.
		await pg.exec("set app.job_soft_pin_ms = '1500'");
		assert.equal((await pin("media_understand", { __instanceId: "box-1" })).ms, 1500);
		await pg.exec("set app.job_soft_pin_ms = 'off'");
		assert.equal((await pin("media_understand", { __instanceId: "box-1" })).pin_kind, "hard");
		await pg.exec("reset app.job_soft_pin_ms");

		// An args write refills the row; a status write leaves the lane columns alone.
		const [made] = await q("insert into public.mcp_jobs (user_id, tool, args) values ('u1', 'source_transcribe', '{}') returning id, lane, runner_kinds");
		assert.equal(made.lane, "transcribe");
		const [moved] = await q(`update public.mcp_jobs set args = '{"__tabOnly": true}' where id = $1 returning runner_kinds`, [made.id]);
		assert.deepEqual(moved.runner_kinds, ["tab"]);
		const [kept] = await q("update public.mcp_jobs set status = 'running', lane = 'render' where id = $1 returning lane", [made.id]);
		assert.equal(kept.lane, "render", "only an args or tool write runs the fill");

		// The backfill: live rows without a lane version, through the trigger; a finished row is left.
		await pg.exec("delete from public.mcp_jobs");
		await pg.exec("alter table public.mcp_jobs disable trigger mcp_jobs_fill_lane");
		await pg.exec(
			"insert into public.mcp_jobs (user_id, tool, status) values ('u1', 'source_transcribe', 'pending'), ('u1', 'generate_run', 'running'), ('u1', 'editor_add_text', 'paused'), ('u1', 'generate_run', 'done')",
		);
		await pg.exec("alter table public.mcp_jobs enable trigger mcp_jobs_fill_lane");
		assert.deepEqual(await q("select count(*)::int as n from public.mcp_jobs where lane is not null"), [{ n: 0 }]);
		const [first] = await q("select * from public.mcp_jobs_backfill_lanes(2)");
		assert.equal(first.filled, 2);
		const [second] = await q("select * from public.mcp_jobs_backfill_lanes(500, $1, $2)", [first.last_created_at, first.last_id]);
		assert.equal(second.filled, 1);
		assert.deepEqual(await q("select status, lane, lane_version from public.mcp_jobs order by status"), [
			{ status: "done", lane: null, lane_version: null },
			{ status: "paused", lane: "editor", lane_version: 1 },
			{ status: "pending", lane: "transcribe", lane_version: 1 },
			{ status: "running", lane: "render", lane_version: 1 },
		]);
		assert.equal((await q("select * from public.mcp_jobs_backfill_lanes()"))[0].filled, 0, "nothing left without a lane version");
		assert.equal((await q("select * from public.mcp_jobs_backfill_lanes(500, null, null, true)"))[0].filled, 3, "a refill takes every live row again");
		await pg.close();
	},
);
