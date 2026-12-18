/**
 * Pipelines, the review queue, posting rules, RSS feeds and website sources no
 * longer read or scope by a Whop experience id. Rows are the owner's (user_id)
 * or reached through pipeline access (lib/pipeline/access.ts). The tables lost
 * their experience_id column on 2026-11-30, and no insert
 * writes it.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { readOwnerRules, savePostingRules } from "@/lib/social/posting-rules-save";
import { clipTools } from "@/lib/mcp/tools/clips";
import { generationTools } from "@/lib/mcp/tools/generation";
import { guidedTools } from "@/lib/mcp/tools/guided";
import { mediaUnderstandTools } from "@/lib/mcp/tools/media-understand";
import { pipelineTools } from "@/lib/mcp/tools/pipelines";
import { queueTools } from "@/lib/mcp/tools/queue";
import { rssSourceTools } from "@/lib/mcp/tools/rss-sources";
import { scheduleTools } from "@/lib/mcp/tools/schedule";
import { setTools } from "@/lib/mcp/tools/sets";
import { sourceTools } from "@/lib/mcp/tools/sources";
import { templateTools } from "@/lib/mcp/tools/templates";
import { websiteSourceTools } from "@/lib/mcp/tools/website-sources";

const read = (path: string) => readFileSync(path, "utf8");

function routeFiles(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) out.push(...routeFiles(path));
		else if (name === "route.ts") out.push(path);
	}
	return out;
}

// ── Routes: nothing read from the request, nothing filtered by the column ──
const routes = [
	"app/api/pipeline-configs",
	"app/api/pipeline-queue",
	"app/api/posting-rules",
	"app/api/pipeline-rss-feeds",
	"app/api/pipeline-websites",
].flatMap(routeFiles);
assert.ok(routes.length >= 8, "the pipeline route files are found");
for (const file of routes) {
	const src = read(file);
	assert.doesNotMatch(src, /searchParams\.get\("experienceId"\)/, `${file} reads experienceId from the query`);
	assert.doesNotMatch(src, /body\.experienceId|body\?\.experienceId/, `${file} reads experienceId from the body`);
	assert.doesNotMatch(src, /experience_id/, `${file} reads or writes experience_id itself`);
	assert.doesNotMatch(src, /getExperienceMode/, `${file} still asks for the per-install mode`);
}

// ── Server-side libraries ──
const libs = [
	"lib/pipeline/access.ts",
	"lib/pipeline/duplicate.ts",
	"lib/pipeline/ghl-sync.ts",
	"lib/pipeline/post.ts",
	"lib/social/posting-rules-save.ts",
	"lib/social/pipeline.ts",
	"lib/social/board-actions.ts",
	"lib/rss/feeds.ts",
	"lib/rss/types.ts",
	"lib/website/create.ts",
	"lib/website/move.ts",
	"lib/website/sources.ts",
	"lib/website/types.ts",
	"lib/pipeline/agent/dispatch.ts",
	"lib/pipeline/agent/continue-footage.ts",
	"lib/mcp/pipeline-list-summary.ts",
];
for (const file of libs) {
	const src = read(file);
	assert.doesNotMatch(src, /experience_id|withExperienceColumn/, `${file} reads or writes experience_id`);
}
assert.doesNotMatch(read("lib/pipeline/access.ts"), /experienceId/, "pipeline membership carries no experience id");

// The write helper for the dropped column is gone with it.
assert.ok(!existsSync("lib/pipeline/experience-column.ts"), "the experience_id write helper is back");

// Posting rules: one row per owner and pipeline, found by owner and pipeline.
const rulesSave = read("lib/social/posting-rules-save.ts");
assert.doesNotMatch(rulesSave, /onConflict|\.upsert\(/, "no conflict target that names experience_id");
assert.match(rulesSave, /\.eq\("user_id", row\.user_id\)/);
assert.match(rulesSave, /\.is\("pipeline_id", null\)/, "the owner's default row is pipeline_id null");

// The jobs the pipeline agent and the MCP tools queue for a tab or a box carry
// no id: no handler reads one, and the stamp for pages loaded before
// 2026-11-20 is gone (2026-11-30).
for (const file of [
	"lib/pipeline/agent/dispatch.ts",
	"lib/pipeline/agent/continue-footage.ts",
	"lib/mcp/tools/media-understand.ts",
	"lib/mcp/tools/queue.ts",
]) {
	assert.doesNotMatch(read(file), /experienceId|ExperienceId/, `${file} puts an id on a job`);
}

// ── MCP tools: no experienceId argument, browser runtime or not ──
const tools = [
	...pipelineTools,
	...queueTools,
	...scheduleTools,
	...rssSourceTools,
	...websiteSourceTools,
	...sourceTools,
	...clipTools,
	...generationTools,
	...setTools,
	...templateTools,
	...guidedTools,
	...mediaUnderstandTools,
];
assert.ok(tools.length > 50, "the tool arrays load");
for (const t of tools) {
	const schema = t.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
	assert.ok(!("experienceId" in (schema.properties ?? {})), `${t.name} still takes experienceId`);
	assert.ok(!(schema.required ?? []).includes("experienceId"), `${t.name} requires experienceId`);
	assert.doesNotMatch(t.description ?? "", /experienceId/, `${t.name} describes experienceId`);
	const out = (t as { outputSchema?: { properties?: Record<string, unknown> } }).outputSchema;
	assert.ok(!("experience_id" in (out?.properties ?? {})), `${t.name} returns experience_id`);
}
for (const name of ["pipeline_list", "pipeline_create", "queue_list", "queue_qc_render", "queue_auto_schedule", "schedule_get_rules", "schedule_set_rules", "media_search", "media_find_similar", "media_understand", "template_clone"]) {
	assert.ok(tools.some((t) => t.name === name), `${name} is one of these tools`);
}
for (const file of [
	"pipelines",
	"queue",
	"schedule",
	"rss-sources",
	"website-sources",
	"sources",
	"clips",
	"generation",
	"sets",
	"templates",
	"guided",
	"media-understand",
]) {
	const src = read(`lib/mcp/tools/${file}.ts`);
	assert.doesNotMatch(src, /args\.experienceId|args\["experienceId"\]|args,\s*"experienceId"\)/, `${file}.ts reads args.experienceId`);
	assert.doesNotMatch(src, /ctx\.experienceId/, `${file}.ts reads ctx.experienceId`);
	assert.doesNotMatch(src, /experience_id/, `${file}.ts reads or writes experience_id`);
	assert.doesNotMatch(src, /getExperienceMode/, `${file}.ts asks for the per-install mode`);
}

// ── Clients of these routes send no experience id ──
const clients = [
	"app/(workspace)/workspace/media/components/clip-ideas-panel.tsx",
	"app/(workspace)/workspace/media/components/pipeline-queue-hooks.tsx",
	"app/(workspace)/workspace/media/pipeline-invite/[token]/pipeline-invite-accept-client.tsx",
	"lib/clip/review-actions.ts",
	"lib/clip/claim.ts",
	"lib/clip/auto-pipeline.ts",
	"lib/video-template/generate-video-template.ts",
	"lib/clip/regenerate-from-transcript.ts",
	"packages/actioneditor-editor/editor/PipelineSidebar.tsx",
	"packages/actioneditor-editor/editor/PipelineDetailDrawer.tsx",
	"packages/actioneditor-editor/editor/ReviewQueueRail.tsx",
	"packages/actioneditor-editor/editor/GeneratedVideoReview.tsx",
	"packages/actioneditor-editor/editor/GeneratedVideosDropdown.tsx",
	"packages/actioneditor-editor/editor/useEditorPipelineScope.ts",
	"packages/actioneditor-editor/editor/merge-row-actions.ts",
	"packages/actioneditor-editor/editor/MergeRowPicker.tsx",
	"packages/actioneditor-editor/editor/assign-saved-template-pipeline.ts",
	"packages/actioneditor-editor/editor/generate/use-generate-run.ts",
	"packages/actioneditor-editor/editor/BulkGenerateSection.tsx",
	"packages/actioneditor-editor/editor/AspectRatioBar.tsx",
	"packages/actioneditor-editor/editor/ExportCompleteModal.tsx",
	"packages/actioneditor-editor/editor/LocalPipelineHandoff.tsx",
	"packages/actioneditor-editor/services/local-pipelines.ts",
];
const MY_ROUTE = /\/api\/(pipeline-configs|pipeline-queue|posting-rules|pipeline-rss-feeds|pipeline-websites)/g;
/**
 * Each call to one of these routes: from the route string to the end of its
 * statement (a fetch body is an object literal, with no semicolon inside), plus
 * the URLSearchParams that builds its query, when one comes just before.
 */
function callsToMyRoutes(src: string): string[] {
	const calls: string[] = [];
	for (const m of src.matchAll(MY_ROUTE)) {
		const at = m.index ?? 0;
		const end = src.indexOf(";\n", at);
		const call = src.slice(at, end > at ? end : at + 200);
		const before = src.slice(Math.max(0, at - 400), at);
		const paramsAt = before.lastIndexOf("new URLSearchParams(");
		calls.push((paramsAt >= 0 ? before.slice(paramsAt) : "") + call);
	}
	return calls;
}
let checkedCalls = 0;
for (const file of clients) {
	const src = read(file);
	for (const call of callsToMyRoutes(src)) {
		checkedCalls++;
		assert.doesNotMatch(call, /experienceId/, `${file} sends experienceId to a pipeline route:\n${call}`);
	}
	assert.doesNotMatch(src, /experienceId: params\.experienceId|experienceId: opts\.experienceId,/, `${file} forwards an experience id`);
}
assert.ok(checkedCalls > 40, `the calls to the pipeline routes are found (${checkedCalls})`);
const hooks = read("app/(workspace)/workspace/media/components/pipeline-queue-hooks.tsx");
assert.match(hooks, /export function usePipelineQueue\(enabled: boolean/, "the queue hook takes a signed-in flag, not an id");
assert.match(hooks, /export function usePostedItems\(enabled: boolean/);

// ── Server actions: no install argument, and the page revalidated by its route ──
const following = read("app/(workspace)/workspace/following/following-actions.ts");
assert.doesNotMatch(following, /export async function \w+\(experienceId/, "a following action still takes an id first");
assert.doesNotMatch(following, /export async function experience(Create|Update|Delete)Following/, "renamed, so an old page's call cannot reach the new signature");
assert.match(following, /revalidatePath\("\/workspace\/following", "page"\)/);
const actions = read("app/(workspace)/workspace/experience-actions.ts");
const templateActions = actions.slice(0, actions.indexOf("// Uploads page"));
assert.ok(templateActions.length > 1000, "the template actions are found");
assert.doesNotMatch(templateActions, /formData\.get\("experienceId"\)/, "a template action reads experienceId");
assert.doesNotMatch(read("app/(workspace)/workspace/media/components/render-form.tsx"), /name="experienceId"/);

// ── Posting rules: without the install in the filter, two installs' rows can
// match one owner and pipeline. Every single-row read goes through
// readOwnerRules (newest wins); a bare maybeSingle would error on two rows.
// The readers go through readPostingSchedule (lib/social/posting-schedule.ts), which
// reads the legacy rows with readOwnerRules. ──
assert.match(read("lib/social/posting-schedule.ts"), /readOwnerRules\(/);
assert.doesNotMatch(read("lib/social/posting-schedule.ts"), /\.from\("posting_rules"\)/);
for (const file of [
	"app/api/posting-rules/route.ts",
	"app/api/pipeline-queue/route.ts",
	"app/api/pipeline-queue/reorder/route.ts",
	"lib/mcp/tools/schedule.ts",
	"lib/mcp/tools/queue.ts",
]) {
	const src = read(file);
	assert.match(src, /readPostingSchedule\(/, file);
	assert.doesNotMatch(src, /\.from\("posting_rules"\)/, `${file} reads posting_rules around readPostingSchedule`);
}
assert.match(read("lib/pipeline/duplicate.ts"), /newestRulesFirst\(/);

type FakeRow = Record<string, unknown>;

/** posting_rules in memory, with the real client's maybeSingle: two rows is an error. */
function rulesDb(rows: FakeRow[]): SupabaseClient {
	let seq = 0;
	const from = (table: string) => {
		assert.equal(table, "posting_rules");
		const filters: Array<(row: FakeRow) => boolean> = [];
		const orders: Array<{ column: string; ascending: boolean; nullsFirst: boolean }> = [];
		let limit = Number.POSITIVE_INFINITY;
		let op: "select" | "update" | "insert" = "select";
		let patch: FakeRow = {};
		let inserted: FakeRow = {};
		const run = (): FakeRow[] => {
			if (op === "insert") {
				const made = { id: `pr-new-${++seq}`, ...inserted };
				rows.push(made);
				return [made];
			}
			const hit = rows.filter((row) => filters.every((f) => f(row)));
			if (op === "update") {
				for (const row of hit) Object.assign(row, patch);
				return hit;
			}
			const sorted = [...hit].sort((a, b) => {
				for (const o of orders) {
					const x = a[o.column];
					const y = b[o.column];
					if (x == null || y == null) {
						if (x == null && y == null) continue;
						return (x == null) === o.nullsFirst ? -1 : 1;
					}
					const d = String(x).localeCompare(String(y));
					if (d !== 0) return o.ascending ? d : -d;
				}
				return 0;
			});
			return sorted.slice(0, limit);
		};
		const q = {
			select: () => q,
			insert: (row: FakeRow) => {
				op = "insert";
				inserted = row;
				return q;
			},
			update: (next: FakeRow) => {
				op = "update";
				patch = next;
				return q;
			},
			eq: (column: string, value: unknown) => {
				filters.push((row) => row[column] === value);
				return q;
			},
			is: (column: string, value: unknown) => {
				filters.push((row) => (row[column] ?? null) === value);
				return q;
			},
			order: (column: string, o: { ascending?: boolean; nullsFirst?: boolean } = {}) => {
				const ascending = o.ascending ?? true;
				orders.push({ column, ascending, nullsFirst: o.nullsFirst ?? !ascending });
				return q;
			},
			limit: (n: number) => {
				limit = n;
				return q;
			},
			maybeSingle: async () => {
				const out = run();
				if (out.length > 1) {
					return { data: null, error: { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned" } };
				}
				return { data: out[0] ?? null, error: null };
			},
		};
		return q;
	};
	return { from } as unknown as SupabaseClient;
}

async function rulesFromTwoInstalls() {
	const rule = (id: string, fields: FakeRow): FakeRow => ({
		id,
		time_slots: ["10:00"],
		timezone: "UTC",
		active_days: [1],
		created_at: "2026-09-01T00:00:00.000Z",
		...fields,
	});
	const rows: FakeRow[] = [
		rule("old", { experience_id: "exp_a", user_id: "u1", pipeline_id: null, posts_per_day: 1, updated_at: "2026-09-01T00:00:00.000Z" }),
		rule("new", { experience_id: "exp_b", user_id: "u1", pipeline_id: null, posts_per_day: 2, updated_at: "2026-10-01T00:00:00.000Z" }),
		rule("pipe", { experience_id: "exp_a", user_id: "u1", pipeline_id: "p1", posts_per_day: 4, updated_at: "2026-08-01T00:00:00.000Z" }),
		rule("other", { experience_id: "exp_b", user_id: "u2", pipeline_id: null, posts_per_day: 7, updated_at: "2026-11-01T00:00:00.000Z" }),
	];
	const db = rulesDb(rows);

	const defaults = await readOwnerRules(db, "u1", null, "*");
	assert.equal(defaults.error, null);
	assert.equal(defaults.data?.id, "new", "the newest of the owner's two defaults");
	assert.equal((await readOwnerRules(db, "u1", "p1", "*")).data?.id, "pipe");
	assert.equal((await readOwnerRules(db, "u3", null, "*")).data, null);

	const write = {
		posts_per_day: 5,
		time_slots: ["09:00"],
		timezone: "UTC",
		active_days: [1, 2],
	};
	const saved = await savePostingRules(db, { user_id: "u1", pipeline_id: null, ...write });
	assert.equal(saved.error, null);
	assert.equal(saved.data?.id, "new");
	assert.deepEqual(
		rows.map((r) => [r.id, r.posts_per_day]),
		[["old", 1], ["new", 5], ["pipe", 4], ["other", 7]],
		"only the newest default changes; no row is added",
	);

	const created = await savePostingRules(db, { user_id: "u3", pipeline_id: "p9", ...write });
	assert.equal(created.error, null);
	assert.equal(rows.length, 5);
	assert.deepEqual(
		[created.data?.user_id, created.data?.pipeline_id, "experience_id" in (created.data ?? {})],
		["u3", "p9", false],
	);
}

rulesFromTwoInstalls().then(
	() => console.log("no-experience-id-pipelines: ok"),
	(err) => {
		console.error(err);
		process.exitCode = 1;
	},
);
