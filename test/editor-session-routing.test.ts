/**
 * Several agents, several templates, one account.
 *
 * The session registry says *which* template a call belongs to; these tests cover
 * the parts built on top of it: how sessions become tabs (one tab per video, a
 * button per aspect ratio, because each ratio is its own template and session),
 * how many realms may hold a template at once, which session is parked to make
 * room, and the routing rules that keep renders serial and keep a hidden realm
 * from stealing work it cannot do.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
	buildEditorTabs,
	pipelineIdForTemplate,
	tabForSession,
} from "../lib/editor/tab-groups";
import {
	pendingSessionJobShouldReleaseDevice,
	resolveEditorSession,
	unclaimedSessionStartNeedsWorker,
} from "../lib/mcp/editor-session";
import {
	DEFAULT_LIVE_SESSIONS,
	draftTemplateName,
	ownProjectName,
	EDITOR_SESSION_WINDOW_MS,
	ESTIMATED_REALM_HEAP_MB,
	IDLE_HIBERNATE_MS,
	MAX_LIVE_SESSIONS_CEILING,
	MIN_LIVE_SESSIONS,
	maxLiveSessions,
	maxSessionPagesPerUser,
	maxWorkerContexts,
	pickSessionToHibernate,
} from "../lib/mcp/editor-session-lifecycle";
import {
	isRenderLaneTool,
	jobQueueItemFromRow,
	renderLaneBlocker,
} from "../lib/mcp/job-queue";
import { saveBelongsToRecovery } from "../packages/actioneditor-editor/services/auto-save";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

// --- tabs: one per video, a button per ratio ------------------------------

const PIPELINE = {
	id: "pipe-1",
	name: "Launch",
	generation_settings: {
		bulkGenerate: {
			groups: [
				{
					id: "grp-1",
					name: "Hero cut",
					templatesByRatio: { "9:16": "tpl-vert", "16:9": "tpl-wide" },
				},
				{
					id: "grp-2",
					name: "Teaser",
					templatesByRatio: { "9:16": "tpl-teaser" },
				},
			],
		},
	},
};

const session = (
	over: Partial<Parameters<typeof buildEditorTabs>[0][number]>,
) => ({
	sessionId: "s1",
	templateId: "tpl-vert",
	name: "Hero cut 9:16",
	status: "live" as const,
	lastEditAt: "2026-01-01T00:00:00.000Z",
	...over,
});

test("two ratios of one video are one tab with a button each", () => {
	const tabs = buildEditorTabs(
		[
			session({ sessionId: "s-vert", templateId: "tpl-vert" }),
			session({
				sessionId: "s-wide",
				templateId: "tpl-wide",
				lastEditAt: "2026-01-01T00:05:00.000Z",
			}),
		],
		[PIPELINE],
	);
	assert.equal(tabs.length, 1, "one video, not one tab per resolution");
	const tab = tabs[0];
	assert.equal(tab?.label, "Hero cut");
	assert.deepEqual(
		tab?.ratios.map((r) => [r.ratio, r.templateId, r.sessionId]),
		[
			["9:16", "tpl-vert", "s-vert"],
			["16:9", "tpl-wide", "s-wide"],
		],
		"each ratio keeps its own template and its own session",
	);
	assert.deepEqual(tab?.sessionIds.sort(), ["s-vert", "s-wide"]);
	assert.equal(
		tab?.lastEditAt,
		"2026-01-01T00:05:00.000Z",
		"the tab sorts on the newest edit in any of its ratios",
	);
	assert.equal(tabForSession(tabs, "s-wide")?.key, tab?.key);
	assert.equal(tabForSession(tabs, "nope"), null);
});

test("a ratio nobody opened yet is still a button on the tab", () => {
	const tabs = buildEditorTabs([session({ sessionId: "s-vert" })], [PIPELINE]);
	const ratios = tabs[0]?.ratios ?? [];
	assert.equal(ratios.length, 2, "both sizes of the group are offered");
	const wide = ratios.find((r) => r.ratio === "16:9");
	assert.equal(wide?.templateId, "tpl-wide");
	assert.equal(
		wide?.sessionId,
		null,
		"with no session, clicking it opens that template rather than switching to a realm",
	);
});

test("separate videos stay separate tabs, newest first", () => {
	const tabs = buildEditorTabs(
		[
			session({ sessionId: "s-vert", lastEditAt: "2026-01-01T00:00:00.000Z" }),
			session({
				sessionId: "s-teaser",
				templateId: "tpl-teaser",
				lastEditAt: "2026-01-01T01:00:00.000Z",
			}),
		],
		[PIPELINE],
	);
	assert.deepEqual(
		tabs.map((t) => t.groupId),
		["grp-2", "grp-1"],
	);
});

test("the same group id in two pipelines is two tabs", () => {
	const other = {
		...PIPELINE,
		id: "pipe-2",
		generation_settings: {
			bulkGenerate: {
				groups: [
					{
						id: "grp-1",
						name: "Other hero",
						templatesByRatio: { "9:16": "tpl-other" },
					},
				],
			},
		},
	};
	const tabs = buildEditorTabs(
		[
			session({ sessionId: "s-a", templateId: "tpl-vert" }),
			session({ sessionId: "s-b", templateId: "tpl-other" }),
		],
		[PIPELINE, other],
	);
	assert.equal(tabs.length, 2, "group ids are only unique within a pipeline");
	assert.deepEqual(tabs.map((t) => t.pipelineId).sort(), ["pipe-1", "pipe-2"]);
});

test("an unsaved or ungrouped template gets its own tab", () => {
	const tabs = buildEditorTabs(
		[
			session({ sessionId: "s-new", templateId: null, name: "Untitled" }),
			session({
				sessionId: "s-loose",
				templateId: "tpl-loose",
				name: "One-off",
			}),
		],
		[PIPELINE],
	);
	assert.equal(tabs.length, 2);
	const unsaved = tabs.find((t) => t.sessionIds.includes("s-new"));
	assert.deepEqual(
		unsaved?.ratios,
		[],
		"nothing to switch to; it has no template",
	);
	const loose = tabs.find((t) => t.sessionIds.includes("s-loose"));
	assert.equal(loose?.ratios[0]?.ratio, null);
	assert.equal(loose?.ratios[0]?.templateId, "tpl-loose");
});

test("a session remembers the pipeline it was opened from", () => {
	assert.equal(pipelineIdForTemplate([PIPELINE], "tpl-vert"), "pipe-1");
	assert.equal(pipelineIdForTemplate([PIPELINE], "tpl-missing"), null);
	const tabs = buildEditorTabs(
		[
			session({
				sessionId: "s-loose",
				templateId: "tpl-loose",
				name: "One-off",
				pipelineId: "pipe-1",
			}),
		],
		[PIPELINE],
	);
	assert.equal(
		tabs[0]?.pipelineId,
		"pipe-1",
		"an ungrouped template still highlights the pipeline it was opened from",
	);
});

test("a tab shows which ratio an agent is working in, and which are parked", () => {
	const tabs = buildEditorTabs(
		[
			session({
				sessionId: "s-vert",
				activity: { tool: "editor_add_text" },
			}),
			session({
				sessionId: "s-wide",
				templateId: "tpl-wide",
				status: "hibernated",
			}),
		],
		[PIPELINE],
	);
	const ratios = tabs[0]?.ratios ?? [];
	assert.equal(
		ratios.find((r) => r.ratio === "9:16")?.activity?.tool,
		"editor_add_text",
	);
	assert.equal(ratios.find((r) => r.ratio === "16:9")?.hibernated, true);
});

test("a closed session is not a tab", () => {
	const tabs = buildEditorTabs(
		[session({ sessionId: "s-vert", status: "closed" })],
		[PIPELINE],
	);
	assert.deepEqual(tabs, []);
});

test("a row fork does not add a second button for a size the group already has", () => {
	const forked = {
		id: "pipe-1",
		generation_settings: {
			bulkGenerate: {
				groups: [
					{
						id: "grp-1",
						name: "Hero cut",
						templatesByRatio: { "9:16": "tpl-vert", "16:9": "tpl-wide" },
						mergeData: {
							rows: [
								{
									templatesByRatio: {
										"9:16": "tpl-row-vert",
										"16:9": "tpl-row-wide",
									},
								},
							],
						},
					},
				],
			},
		},
	};
	const tabs = buildEditorTabs(
		[
			session({ sessionId: "s-vert", templateId: "tpl-vert" }),
			session({
				sessionId: "s-row",
				templateId: "tpl-row-vert",
				status: "hibernated",
			}),
			session({
				sessionId: "s-row-wide",
				templateId: "tpl-row-wide",
				status: "hibernated",
			}),
		],
		[forked],
	);
	const ratios = tabs[0]?.ratios ?? [];
	assert.deepEqual(
		ratios.map((r) => r.ratio),
		["9:16", "16:9"],
		"Generate shows two templates, so the tab shows two buttons",
	);
	assert.equal(ratios.find((r) => r.ratio === "9:16")?.templateId, "tpl-vert");
	assert.equal(ratios.find((r) => r.ratio === "16:9")?.templateId, "tpl-wide");
	assert.ok(tabs[0]?.sessionIds.includes("s-row"));
});

// --- how many realms, and which one gets parked ---------------------------

test("the live-session cap is the smallest budget that could run out", () => {
	assert.equal(
		maxLiveSessions({ multiSessionEnabled: false }),
		MIN_LIVE_SESSIONS,
		"an explicit opt-out still keeps a single live session",
	);
	assert.equal(maxLiveSessions({}), DEFAULT_LIVE_SESSIONS);
	assert.equal(maxLiveSessions({ tier: "low" }), 2);
	assert.equal(
		maxLiveSessions({ tier: "high", cpuCores: 4 }),
		2,
		"a 4-core machine is not asked to hold six hydrated timelines",
	);
	assert.equal(
		maxLiveSessions({
			tier: "high",
			heapHeadroomMb: ESTIMATED_REALM_HEAP_MB * 3,
		}),
		3,
		"heap headroom divided by the per-realm cost",
	);
	// Every other signal can only *lower* the tier's figure: abundant hardware is
	// not a reason to crowd more realms into the one renderer they share.
	const best = maxLiveSessions({
		tier: "high",
		cpuCores: 32,
		heapHeadroomMb: 999_999,
	});
	assert.equal(best, 6);
	assert.ok(best <= MAX_LIVE_SESSIONS_CEILING);
	assert.equal(
		maxLiveSessions({ tier: "high", cpuCores: 16, heapFreeRatio: 0.1 }),
		2,
		"under heap pressure the cap shrinks instead of growing",
	);
	assert.equal(
		maxLiveSessions({ tier: "low", cpuCores: 1, heapHeadroomMb: 10 }),
		MIN_LIVE_SESSIONS,
		"never below one — there would be nowhere to edit",
	);
});

test("a worker box sizes users by RAM, except when Comfy owns the GPU", () => {
	assert.equal(
		maxWorkerContexts({ ramGb: 24, comfyEnabled: true }),
		1,
		"Chromium has to quit to hand the GPU back",
	);
	assert.equal(maxWorkerContexts({ ramGb: 24 }), 6);
	assert.equal(maxWorkerContexts({ ramGb: 8 }), 1);
	assert.equal(maxWorkerContexts({}), 1, "unknown RAM is the safe default");
	// A page inside an existing context is much cheaper than another profile, so
	// one user holding several templates scales further than several users do.
	assert.ok(
		maxSessionPagesPerUser({ ramGb: 24 }) > maxWorkerContexts({ ramGb: 24 }),
	);
	assert.equal(maxSessionPagesPerUser({ ramGb: 24, comfyEnabled: true }), 1);
});

test("the box's own pool defaults agree with the app's sizing", async () => {
	// The box cannot import the app's TypeScript, so config.mjs carries a copy of
	// these formulas. A copy that drifts would have the app sending more editor
	// sessions to a box than it will hold, so the two are pinned together here.
	const { ramDerivedCaps, hostRamGb } = await import(
		"../workers/ai-image-video/src/config.mjs"
	);
	for (const ramGb of [8, 12, 16, 24, 32, 64]) {
		const caps = ramDerivedCaps(ramGb, false);
		assert.equal(
			caps.maxContexts,
			maxWorkerContexts({ ramGb }),
			`${ramGb}GB users`,
		);
		assert.equal(
			caps.maxSessionPages,
			maxSessionPagesPerUser({ ramGb }),
			`${ramGb}GB pages`,
		);
	}
	assert.deepEqual(
		ramDerivedCaps(64, true),
		{ maxContexts: 1, maxSessionPages: 1 },
		"a Comfy box stays at one of each however much RAM it has",
	);
	assert.deepEqual(ramDerivedCaps(0, false), {
		maxContexts: 1,
		maxSessionPages: 1,
	});
	assert.ok(hostRamGb() > 0, "the box measures its own RAM");

	const heartbeat = read("lib/fleet/worker-heartbeat.ts");
	assert.ok(
		/row\.ram_gb = ramGb/.test(heartbeat),
		"and reports it, because nothing on the app side can measure it",
	);
	const config = read("workers/ai-image-video/src/config.mjs");
	assert.ok(
		/memory\.max|memory\.limit_in_bytes/.test(config),
		"RAM means the container's limit, not the host's — the host figure would size a pool that gets OOM-killed",
	);
});

test("every image sizes its pool from RAM, and an order must not pin it", () => {
	// An env value always wins over the box's own sizing, so leaving it set on the
	// editor image is the same as pinning that box to a single user.
	assert.ok(
		!/^\s*WORKER_MAX_CONTEXTS=/m.test(read("workers/browser-editor/Dockerfile")),
		"the editor image must not pin the pool",
	);
	// An order env value is fixed for the life of the rental and overrides the
	// box's own RAM sizing, which is how a 16GB editor box stayed at one user.
	const orderEnv = read("lib/fleet/env.ts");
	const orderFn = orderEnv.slice(
		orderEnv.indexOf("export function buildCreateOrderEnv"),
		orderEnv.indexOf("export function parseFleetEnv"),
	);
	assert.ok(
		!/WORKER_MAX_CONTEXTS\s*:/.test(orderFn),
		"a new order must not pin the pool; the box sizes it from its own RAM",
	);
	const pool = read("workers/ai-image-video/src/config.mjs");
	assert.match(
		pool,
		/const POOL_DEFAULTS = ramDerivedCaps\(HOST_RAM_GB, COMFY_ENABLED\)/,
		"Comfy stays at one user; every other image sizes from RAM",
	);
	assert.ok(
		!/BROWSER_EDITOR_IMAGE && !COMFY_ENABLED/.test(pool),
		"the user cap is not an image setting",
	);
	const replica = read("lib/fleet/browser-editor-replica.ts");
	assert.ok(
		/max_contexts: maxWorkerContexts\(\{ ramGb \}\)/.test(replica),
		"a box we meet for the first time is seeded from the RAM it reported, not from 1",
	);
	const pending = read("app/api/worker/pending/route.ts");
	assert.ok(
		/maxSessionPagesPerUser\(\{ ramGb: opts\.ramGb \}\)/.test(pending),
		"and is never offered more session pages than that RAM holds",
	);
	assert.ok(
		/\.order\("last_edit_at", \{ ascending: false \}\)/.test(pending),
		"so the sessions that make the cut are the ones being edited",
	);
	const contexts = read("workers/ai-image-video/src/context-pool.mjs");
	assert.match(contexts, /_assertAuthorizeUser\(userId, authorizeUrl\)/);
	assert.match(contexts, /chmod\(dir, 0o700\)/);
});

test("a Chrome profile refuses another user's authorize URL", async () => {
	const { userIdFromAuthorizeUrl } = await import(
		"../workers/ai-image-video/src/authorize-user.mjs"
	);
	const token = (userId: string) =>
		`${Buffer.from(JSON.stringify({ userId, exp: 1 })).toString("base64url")}.sig`;
	assert.equal(
		userIdFromAuthorizeUrl(`https://app.example/worker/authorize?token=${token("user-a")}`),
		"user-a",
	);
	assert.equal(
		userIdFromAuthorizeUrl(`https://app.example/worker/authorize?token=${token("user-b")}`),
		"user-b",
	);
	assert.equal(userIdFromAuthorizeUrl("https://app.example/worker/authorize"), null);
	assert.notEqual(
		userIdFromAuthorizeUrl(`https://app.example/worker/authorize?token=${token("user-b")}`),
		"user-a",
	);
});

test("the parked session is the least recently edited, and never a busy one", () => {
	const live = [
		{ id: "a", lastEditAt: "2026-01-01T03:00:00.000Z" },
		{ id: "b", lastEditAt: "2026-01-01T01:00:00.000Z" },
		{ id: "c", lastEditAt: "2026-01-01T02:00:00.000Z" },
	];
	assert.equal(pickSessionToHibernate(live, {})?.id, "b");
	assert.equal(
		pickSessionToHibernate(live, { busySessionIds: new Set(["b"]) })?.id,
		"c",
		"a session mid-job keeps the project its job is about to use",
	);
	assert.equal(
		pickSessionToHibernate(live, { keepSessionId: "b" })?.id,
		"c",
		"never the session being woken — that would make the wake pointless",
	);
	assert.equal(
		pickSessionToHibernate(live, {
			busySessionIds: new Set(["a", "b", "c"]),
		}),
		null,
		"everything busy means wait, not evict",
	);
	assert.ok(
		IDLE_HIBERNATE_MS >= 30_000,
		"the idle window is long enough to be quiet",
	);
});

// --- routing --------------------------------------------------------------

const openSession = (over: Record<string, unknown> = {}) => ({
	id: "sess-1",
	userId: "user-1",
	templateId: "tpl-vert",
	surface: "tab" as const,
	deviceId: "dev-1",
	instanceId: null,
	ghlLocationId: null,
	pipelineId: null,
	title: "Hero 9:16",
	status: "live" as const,
	mcpClientId: null,
	lastEditAt: "2026-01-01T00:00:00.000Z",
	lastSeenAt: "2026-01-01T00:00:00.000Z",
	realmOnline: true,
	...over,
});

test("a call with no session hint resolves to its own agent's template", async () => {
	const sessions = [
		openSession({ id: "s-a", templateId: "tpl-a", mcpClientId: "agent-a" }),
		openSession({ id: "s-b", templateId: "tpl-b", mcpClientId: "agent-b" }),
	];
	const base = { supabase: {} as never, userId: "user-1", sessions };

	const a = await resolveEditorSession({ ...base, mcpClientId: "agent-a" });
	assert.equal(a.session?.id, "s-a", "each agent keeps its own session");
	const byTemplate = await resolveEditorSession({
		...base,
		templateId: "tpl-b",
	});
	assert.equal(byTemplate.session?.id, "s-b", "naming the template is enough");
	const explicit = await resolveEditorSession({ ...base, sessionId: "s-b" });
	assert.equal(explicit.session?.id, "s-b");

	// Two sessions, no hint at all: guessing is the bug this exists to remove.
	await assert.rejects(
		() => resolveEditorSession({ ...base, mcpClientId: "agent-c" }),
		/editor sessions open[\s\S]*templateId/,
	);
	// One session is never ambiguous, so single-agent flows are unchanged.
	const only = await resolveEditorSession({
		...base,
		sessions: [sessions[0] as never],
	});
	assert.equal(only.session?.id, "s-a");
});

test("renders queue one at a time per user while editing continues", () => {
	const row = (
		id: string,
		tool: string,
		status: "pending" | "running",
		position: number,
	) =>
		jobQueueItemFromRow({
			id,
			tool,
			status,
			args: {},
			queue_position: position,
			created_at: "2026-01-01T00:00:00.000Z",
		});

	assert.equal(isRenderLaneTool("template_render_video"), true);
	assert.equal(isRenderLaneTool("editor_add_text"), false);

	const mine = row("j2", "template_render_video", "pending", 2);
	const running = row("j1", "template_render_video", "running", 1);
	assert.equal(
		renderLaneBlocker(mine, [running])?.id,
		"j1",
		"a second render waits for the one in flight",
	);
	assert.equal(
		renderLaneBlocker(mine, [row("j3", "template_render_video", "pending", 3)]),
		null,
		"a render behind it in the queue is not a blocker",
	);
	assert.equal(
		renderLaneBlocker(row("j4", "editor_add_text", "pending", 4), [running]),
		null,
		"editing is never blocked by a render — that is the point of the lane",
	);
});

// --- source shape: the rules that live in code paths, not pure functions ---

test("Chrome users always see tabs they can close, and opening a template is a tab", () => {
	const bar = read("packages/actioneditor-editor/editor/EditorTabBar.tsx");
	assert.ok(
		!/multiSessionEnabled\(\)/.test(bar),
		"the tab bar is not hidden behind the live-session flag — that flag only sizes hidden realms",
	);
	assert.ok(
		/aria-label=\{t\("closeTab", \{ label: tab\.label \}\)\}/.test(bar),
		"every tab has a close button",
	);
	assert.ok(
		/onSelectPipeline\?\.?\(pipelineId\)/.test(bar),
		"selecting a tab puts the rail on that video's pipeline",
	);
	const host = read("packages/actioneditor-editor/editor/host-open-template.ts");
	assert.ok(
		/openEditorTab\(/.test(host),
		"loading a template from Generate (or anywhere that uses openTemplateInEditor) opens a tab",
	);
});

test("a hidden realm claims only its own session, and never a render", () => {
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.ok(
		/isSessionOnlyRealm\(\)[\s\S]{0,200}pinnedSession[\s\S]{0,60}return false/.test(
			client,
		),
		"a session realm refuses unpinned work, which belongs to the visible tab",
	);
	assert.ok(
		/isSessionOnlyRealm\(\)[\s\S]{0,300}toolDemand\(job\.tool\) === "render"[\s\S]{0,60}return false/.test(
			client,
		),
		"and refuses renders: same-origin realms share one renderer with the editor",
	);

	const relay = read("lib/mcp/relay.ts");
	assert.ok(
		/surface === "iframe" &&\s*isRenderLaneTool\(opts\.tool\)[\s\S]{0,700}enqueueForWorker\(/.test(
			relay,
		),
		"so the server sends a background session's render to the worker instead of stranding it",
	);
	assert.ok(
		/editor_save_template first/.test(relay),
		"unless it has never been saved, in which case the agent is told to save",
	);
});

test("waking a session is a registry change the hosts act on", () => {
	const sessions = read("lib/mcp/editor-session.ts");
	assert.ok(
		/export async function requestEditorSessionWake[\s\S]{0,500}status: "live"/.test(
			sessions,
		),
		"the wake puts the row back in the live set the hosts poll",
	);
	assert.ok(
		/requestEditorSessionWake[\s\S]{0,400}last_seen_at: stamp/.test(sessions),
		"and refreshes presence so the stale sweep does not undo it",
	);
	const relay = read("lib/mcp/relay.ts");
	assert.ok(
		/requireSessionWake[\s\S]{0,900}requestEditorSessionWake\(supabase, session\.id\)/.test(
			relay,
		),
		"dispatch requests the wake before deciding the session is unreachable",
	);
});

test("a realm saves its edits before it gives up its slot", () => {
	const idle = read("packages/actioneditor-editor/services/editor-session-idle.ts");
	assert.ok(
		/saveHeldSession\([\s\S]{0,1000}await hibernate\(/.test(idle),
		"save first, then park: a parked session has to be reloadable",
	);
	assert.ok(
		/resolveSelectedPipelineId\(\)/.test(idle),
		"an unsaved session is filed onto the pipeline selected in the editor",
	);
	assert.ok(
		/UNFILED_PIPELINE_NAME = "Unfiled"/.test(idle) &&
			/unfiledPipelineId\(\)/.test(idle),
		"with nothing selected, drafts share one Unfiled pipeline",
	);
	assert.ok(
		/pipelineId \}/.test(idle) && /saved\.pipelineId/.test(idle),
		"the draft is not parked unless that save added it to the pipeline",
	);
	assert.equal(draftTemplateName("Launch", []), "Launch");
	assert.equal(draftTemplateName("Launch", ["Launch"]), "Launch 2");
	assert.equal(draftTemplateName("Launch", ["Launch", "Launch 2"]), "Launch 3");
	assert.equal(draftTemplateName("  ", ["Untitled"]), "Untitled 2");
	// The name the edit was given wins over its pipeline's, and what the pipeline renders stays.
	assert.deepEqual(["Summer ad", " Summer ad ", "Untitled Template", "Untitled", "", null].map(ownProjectName), ["Summer ad", "Summer ad", "", "", "", ""]);
	assert.match(idle, /let base = ownProjectName\(useProjectStore\.getState\(\)\.project\.name\);\s*if \(!base && pipelineId\)/);
	assert.match(idle, /\{ name, pipelineId, asNew: true \},\s*\{ keepSelection: true \}/);

	const frames = read("packages/actioneditor-editor/editor/EditorSessionFrames.tsx");
	assert.ok(
		/requestSessionPark\(sessionId\)/.test(frames),
		"the host asks a realm to park rather than unmounting it",
	);
	assert.ok(
		/subscribeSessionParked[\s\S]{0,300}setMounted/.test(frames),
		"and drops the frame only once that realm reports back",
	);

	const pool = read("workers/ai-image-video/src/context-pool.mjs");
	assert.ok(
		/__parkSession[\s\S]{0,300}victim = sid/.test(pool),
		"the worker pool parks a session page before reclaiming it",
	);
});

test("the tab bar closes tabs, opens new templates, and follows the pipeline", () => {
	const bar = read("packages/actioneditor-editor/editor/EditorTabBar.tsx");
	assert.ok(
		/closeTab[\s\S]{0,400}for \(const sessionId of tab\.sessionIds\) await closeEditorTab/.test(
			bar,
		),
		"the X closes every ratio's session, because the tab stands for all of them",
	);
	assert.ok(
		/wasActive[\s\S]{0,400}tabs\.find\(\(t\) => t\.key !== tab\.key\)[\s\S]{0,200}openRatio/.test(
			bar,
		),
		"closing the tab you are on lands you on the next video, not on a closed template",
	);
	assert.ok(
		/followedTab\.current === activeTabKey\) return/.test(bar),
		"the rail follows a tab change, so opening another pipeline by hand does not snap back",
	);
	assert.ok(
		/onSelectPipeline\(tabPipelineId\)/.test(bar),
		"and selecting a tab puts the user on that video's pipeline",
	);

	const tabs = read("packages/actioneditor-editor/services/editor-tabs.ts");
	assert.ok(
		/held\.templateId === opts\.templateId/.test(tabs),
		"a host-side template load (clone, blank, generated video, direct link) is adopted as its own tab",
	);
	assert.ok(
		/if \(held\) releaseEditorSession\(\)/.test(tabs),
		"and when that template has no session, the realm holds nothing rather than the previous one",
	);
	assert.ok(
		/open\(opts\.templateId\);\s*(\/\/[^\n]*\n\s*)*(\/\/[^\n]*\n\s*)*adoptEditorSession/.test(
			tabs,
		),
		"switching tabs re-adopts after the swap, so jobs follow the template on screen",
	);
});

test("a session on the box is reopened there, not waited on in a browser", () => {
	const pending = read("app/api/worker/pending/route.ts");
	assert.ok(
		/\.eq\("surface", "worker"\)/.test(pending),
		"only sessions the box holds are offered back to the box",
	);
	assert.ok(
		/editorSessions/.test(pending),
		"the pending payload names them so the drain can open a page per session",
	);
	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.ok(
		/ensureSessionPage\(\{[\s\S]{0,200}sessionId/.test(controller),
		"the drain opens one page per session inside that user's context",
	);
	const session = read("lib/mcp/editor-session.ts");
	assert.ok(
		/instanceId\) \{[\s\S]{0,500}patch\.surface = "worker"/.test(session),
		"the surface is recorded by whichever realm claimed the work",
	);
});

test("a session is reopened on the surface whose files it edits", () => {
	// A GHL session rehydrated on the Whop endpoints browses a library that does
	// not hold its media, so the surface has to survive hibernation.
	const frames = read("packages/actioneditor-editor/editor/EditorSessionFrames.tsx");
	assert.ok(
		/\/ext\/media\/editor-session/.test(frames),
		"a GHL host mounts the GHL realm route",
	);
	assert.ok(
		/location_id|locationId/.test(frames),
		"and carries the GHL scope the realm needs to rebuild its context",
	);
	const tabs = read("packages/actioneditor-editor/services/editor-tabs.ts");
	assert.ok(
		/ghlLocationId: ghlLocationId\(\)/.test(tabs),
		"the registered session records which surface opened it",
	);
	const pending = read("app/api/worker/pending/route.ts");
	assert.ok(
		/if \(row\.ghl_location_id\) continue;/.test(pending),
		"the box, which only has the Whop surface, leaves GHL sessions alone",
	);
});

test("a session keeps the scope its edits resolve in", () => {
	const session = read("lib/mcp/editor-session.ts");
	// The app has one experience: a session row neither stores nor fills one.
	assert.ok(!/experience_id/.test(session), "editor_sessions.experience_id is neither read nor written");
	assert.ok(
		/update\(\{ pipeline_id: pipelineId \}\)[\s\S]{0,120}\.is\("pipeline_id", null\)/.test(
			session,
		),
		"the saved template names the pipeline a wake should mount",
	);
	const relay = read("lib/mcp/relay.ts");
	assert.ok(
		/session\?\.pipelineId \?\?/.test(relay),
		"the pinned session's pipeline is what a woken worker mounts",
	);
	assert.ok(!/session\?\.experienceId/.test(relay), "a session carries no experience to wake in");
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.ok(
		!/experienceId: relayExperienceId/.test(client),
		"the claim reports no experience: the server records none on the session",
	);
});

test("autosave recovery stays on this session and still sees pre-session snapshots", () => {
	assert.equal(
		saveBelongsToRecovery(
			{ projectId: "p1", scopeKey: "session:other" },
			{ scopeKey: "session:mine" },
		),
		false,
		"another session's snapshot is not offered here",
	);
	assert.equal(
		saveBelongsToRecovery({ projectId: "p1" }, { scopeKey: "session:mine" }),
		true,
		"a snapshot from before sessions were namespaced is still recoverable",
	);
	assert.equal(
		saveBelongsToRecovery(
			{ projectId: "p1", scopeKey: "session:mine" },
			{ projectId: "p1", scopeKey: "session:mine" },
		),
		true,
	);
	const save = read("packages/actioneditor-editor/services/auto-save.ts");
	assert.ok(
		save.includes("`${scopeKey}:${project.id}-slot-${this.currentSlot}`"),
		"a scoped write cannot overwrite another realm's slot id",
	);
});

test("session realms hear of new jobs from the primary realm's poll", () => {
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.ok(
		/const listensOnly = !boxSessionPage && isSessionOnlyRealm\(\);[\s\S]{0,200}if \(listensOnly\) \{\s*nudgeUnsub = subscribeMcpJobNudges/.test(
			client,
		),
		"a hidden realm listens for the nudge instead of polling often",
	);
	assert.ok(
		/if \(!fresh \|\| !relayUserId\) return;\s*publishMcpJobNudge\(relayUserId\);/.test(client),
		"the primary realm tells the others when its poll shows a job it has not seen",
	);
	assert.ok(!/realtime|\.channel\(/i.test(client), "the relay opens no socket");
	assert.ok(
		/SESSION_REALM_POLL_MS/.test(client),
		"a session realm polls rarely, as a safety net for a missed nudge",
	);
	assert.ok(
		/EDITOR_SESSION_WINDOW_MS/.test(client),
		"the browser claim window is the legacy constant, not a second 30-minute literal",
	);
	assert.equal(EDITOR_SESSION_WINDOW_MS, 30 * 60_000);
});

test("editor tools accept sessionId and begin/open return it", () => {
	const editor = readSource("lib/mcp/tools/editor.ts");
	assert.ok(
		/sessionId: sessionIdProp/.test(editor),
		"every editor_* input schema gains an optional sessionId",
	);
	const begin = editor.slice(
		editor.indexOf('name: "editor_begin"'),
		editor.indexOf('name: "editor_open"'),
	);
	assert.ok(
		begin.includes("sessionId"),
		"editor_begin's result names the session",
	);
	const authoring = read("docs/mcp/template-authoring.md");
	assert.ok(
		/One session per template/.test(authoring),
		"the authoring skill tells an agent that each template is a session",
	);
	const reference = read("docs/mcp/tool-reference.md");
	assert.ok(
		/returns `sessionId`/.test(reference),
		"the tool reference tells an agent the id comes back from begin and open",
	);
});

test("a hidden realm claims its start job before anything is saved", () => {
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.ok(
		/realmHoldsJob[\s\S]{0,400}setMcpRelayPipelineId\(pipelineId\)/.test(
			client,
		),
		"the realm that holds the session claims it without a Generate-rail switch, and remembers the pipeline for the later save",
	);
	const idle = read("packages/actioneditor-editor/services/editor-session-idle.ts");
	assert.ok(
		/if \(!isSessionProjectReady\(\)\) return false/.test(idle),
		"an unmaterialized session is not parked — that save is the blank default canvas",
	);
	const begin = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.ok(
		/adoptEditorSession\(activeJobSessionId\(\)\)[\s\S]{0,120}noteSessionProjectReady\(/.test(
			begin,
		),
		"editor_begin marks the project real only after it has created the canvas",
	);
	const route = read("app/api/editor/sessions/route.ts");
	assert.ok(
		/sessionStartInFlight\(userId, body\.sessionId\)[\s\S]{0,200}status: 409/.test(
			route,
		),
		"the server refuses to park a session whose start job has not finished",
	);
	assert.equal(
		unclaimedSessionStartNeedsWorker({
			status: "pending",
			tool: "editor_begin",
			alreadyHandedOff: false,
		}),
		true,
	);
	assert.equal(
		unclaimedSessionStartNeedsWorker({
			status: "running",
			tool: "editor_begin",
			alreadyHandedOff: false,
		}),
		false,
	);
	assert.equal(
		unclaimedSessionStartNeedsWorker({
			status: "pending",
			tool: "editor_add_text",
			alreadyHandedOff: false,
		}),
		false,
	);
	const relay = read("lib/mcp/relay.ts");
	assert.ok(
		/unclaimedSessionStartNeedsWorker\([\s\S]{0,800}__workerOnly: true/.test(
			relay,
		),
		"an unclaimed editor_begin is handed to the worker instead of failing as a stalled browser",
	);
	const pending = read("app/api/worker/pending/route.ts");
	assert.ok(
		/workerStartSessionIds/.test(pending) &&
			/if \(!templateId && !isStart\) continue/.test(pending),
		"an unsaved start handed to the box still gets a page, which is what claims editor_begin",
	);
	assert.ok(
		/sessionProjectTitle\(\)/.test(idle),
		"parking a saved video writes the name editor_begin gave it, not Untitled",
	);
	const bar = read("packages/actioneditor-editor/editor/EditorTabBar.tsx");
	assert.ok(
		/ratio\.sessionId === activeSessionId/.test(bar),
		"the ratio button treats the session on screen as current, so a 9:16 canvas does not say Video",
	);
	assert.equal(
		pendingSessionJobShouldReleaseDevice({
			status: "pending",
			sessionId: "sess",
			alreadyReleased: false,
		}),
		true,
	);
	assert.equal(
		pendingSessionJobShouldReleaseDevice({
			status: "running",
			sessionId: "sess",
			alreadyReleased: false,
		}),
		false,
	);
	const relaySrc = read("lib/mcp/relay.ts");
	assert.ok(
		/pendingSessionJobShouldReleaseDevice\([\s\S]{0,1500}requestEditorSessionWake/.test(
			relaySrc,
		),
		"a session edit nobody has claimed drops its device pin and wakes the session instead of failing immediately",
	);
	const claim = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.ok(
		/isSessionOnlyRealm\(\) \? \{ surface: "iframe"/.test(claim),
		"a hidden realm records itself as an iframe so the next render goes to the worker",
	);
	assert.ok(
		/sessionJobWaiting\(held\.sessionId\)/.test(idle),
		"a realm does not park while an edit for its session is already queued",
	);
});
