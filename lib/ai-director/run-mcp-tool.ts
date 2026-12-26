/**
 * Run one MCP tool as the signed-in account. Browser tools use the open tab.
 * Server tools use the same registry as a remote MCP client.
 */

import {
	ensureDefaultMcpRelayHandlers,
	getMcpRelayHandler,
	type McpProgress,
} from "@/packages/actioneditor-editor/services/mcp-relay-client";

/** Shown to the model when the edit has to happen in this tab and the tool is not mounted. */
export function browserEditNeeded(tool: string): string {
	return `${tool} runs in this browser on the open video. Ask which video or pipeline to open, then call editor_open or editor_begin before editing.`;
}

import { type UpgradeRequest, upgradeFromBody } from "@/lib/plan/upgrade-offers";
import { getEditorHost } from "@/packages/editor-host";
import {
	directorRenderPlace,
	ON_SCREEN_RENDER_NOTE,
	ON_SCREEN_RENDER_TOOLS,
	TEMPLATE_LOADING_RENDER_TOOLS,
	visibleEditorOpen,
} from "@/lib/mcp/visible-editor";
import {
	SAVE_SKIP_REASONS,
	type SaveFirstVerdict,
	saveFirstConflictMessage,
	savedFirstFields,
} from "@/lib/mcp/save-first";
import { getDeviceId } from "@/lib/clip/claim";
import { activePluginToolDescriptors, isPluginToolActive, looksLikePluginTool } from "@/lib/desktop/plugin-tools";
import { schemaTextFor } from "./catalog-format";

export interface McpToolRun {
	ok: boolean;
	/** Short line safe to show in the chat. */
	summary: string;
	/** Clipped payload the model reads on the next turn. */
	detail: string;
	/** The server said a plan is needed (HTTP 402). */
	upgrade?: UpgradeRequest;
}

/**
 * The whole result behind a run this tab made, where the run itself carries
 * only a clipped line of it. An agent outside the page (lib/agent-bridge) reads
 * this; the chat reads `detail`. Nothing for a run that failed or that the
 * server answered.
 */

/** Tools a connected GPU machine runs from the tab (MACHINE_TOOL_KINDS in services/mcp-editor-ops/own-machine.ts). */
const MACHINE_TOOLS: ReadonlySet<string> = new Set(["editor_generate_image", "editor_compose_image", "editor_animate_image"]);
const rawResults = new WeakMap<McpToolRun, unknown>();

export function rawToolResult(run: McpToolRun): unknown {
	return rawResults.get(run);
}

function okRun(tool: string, result: unknown, detailLimit?: number): McpToolRun {
	const run: McpToolRun = {
		ok: true,
		summary: userSummary(tool, true, result),
		detail: `${tool}: ${clip(result, detailLimit)}`,
	};
	rawResults.set(run, result);
	return run;
}

/** `onProgress` and `signal` are for a caller that reports on the call and can stop it; the chat passes neither. */
export interface RunDirectorToolOptions {
	detailLimit?: number;
	onProgress?: McpProgress;
	signal?: AbortSignal;
}

let pendingUpgrade: UpgradeRequest | null = null;

/** The last plan refusal a tool hit this turn, once. The runtime puts it on the reply. */
export function takeUpgradeNotice(): UpgradeRequest | null {
	const out = pendingUpgrade;
	pendingUpgrade = null;
	return out;
}

function clip(value: unknown, limit = 1200): string {
	const text = typeof value === "string" ? value : JSON.stringify(value);
	if (!text) return "";
	return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** A server tool's raw result, for code that reads fields instead of showing a summary. */
export async function invokeDirectorServerTool(
	tool: string,
	args: Record<string, unknown>,
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
	// A desktop plugin's tool is not a server tool, and its name is never sent to one.
	if (looksLikePluginTool(tool)) return { ok: false, error: pluginToolUnavailable(tool) };
	if (!getEditorHost().director.accountTools) {
		// A guest has no server: the local tool of that name, or nothing.
		const { guestLocalTool, guestToolUnavailable } = await import("./guest-tools");
		const local = guestLocalTool(tool);
		if (!local) return { ok: false, error: guestToolUnavailable(tool) };
		try {
			// Under the work gate like the agent loop's calls: one heavy job at a
			// time in this tab, and in the guest's work list while it runs.
			const { runExclusive, toolWorkClass } = await import("../browser-ai/work-gate");
			const workClass = toolWorkClass(tool, args);
			const result = workClass
				? await runExclusive(workClass, { priority: "interactive", label: tool }, (signal) => local.run(args, signal))
				: await local.run(args);
			return { ok: true, result };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	}
	try {
		const res = await fetch("/api/mcp/invoke", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify({ tool, args }),
		});
		const data = (await res.json().catch(() => null)) as
			| { error?: string; result?: unknown }
			| null;
		if (!res.ok) return { ok: false, error: data?.error || `${tool} failed (${res.status}).` };
		return { ok: true, result: data?.result };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

function userSummary(tool: string, ok: boolean, data: unknown, error?: string): string {
	if (!ok) return error || `${tool} failed.`;
	if (data && typeof data === "object") {
		const record = data as Record<string, unknown>;
		if (typeof record.note === "string" && record.note.trim()) return record.note.slice(0, 400);
		if (typeof record.message === "string" && record.message.trim()) {
			return record.message.slice(0, 400);
		}
		if (typeof record.error === "string" && record.error.trim()) return record.error.slice(0, 400);
	}
	return `Ran ${tool}.`;
}

/** What the model reads when it names a plugin's tool that is not there to run. Never a request. */
export function pluginToolUnavailable(tool: string): string {
	return `${tool} is a plugin's tool and is not available now: its plugin is off or stopped, or the tool is switched off in Settings → Plugins. It runs only on this computer.`;
}

async function readSchema(tool: string): Promise<McpToolRun> {
	// A desktop plugin's tool is known to this page alone: its fields come from here, and its name goes to no server.
	if (looksLikePluginTool(tool)) {
		const found = activePluginToolDescriptors().find((t) => t.name === tool.trim());
		const text = found ? schemaTextFor(found) : pluginToolUnavailable(tool);
		return { ok: Boolean(found), summary: text, detail: text };
	}
	if (!getEditorHost().director.accountTools) {
		const { guestToolSchemaText, guestToolUnavailable } = await import("./guest-tools");
		const schema = await guestToolSchemaText(tool);
		const text = schema ?? guestToolUnavailable(tool);
		return { ok: Boolean(schema), summary: text, detail: text };
	}
	try {
		const res = await fetch(
			`/api/ai-director/tools?name=${encodeURIComponent(tool)}`,
			{ credentials: "include" },
		);
		const data = (await res.json().catch(() => null)) as { schema?: string; error?: string } | null;
		const schema = data?.schema?.trim() || data?.error || `No tool named ${tool}.`;
		return { ok: res.ok, summary: schema, detail: schema };
	} catch (err) {
		const summary = err instanceof Error ? err.message : String(err);
		return { ok: false, summary, detail: summary };
	}
}

/**
 * These keep running after the tool returns a job id. The chat must not sit
 * inside the browser handler, or it cannot answer the next question.
 */
const YIELD_TO_JOB = new Set([
	"editor_generate_image",
	"editor_animate_image",
	"editor_ai_scene",
	"pipeline_generate_ai_content",
	"queue_qc_render",
	"generate_run",
	"generate_videos_from_clips",
	"generate_videos_from_csv",
	"template_render_video",
	"editor_export_video",
	// The tab handler answers a relay job's shape (an embedding, a frame
	// result for the server to finish or route); the server decides where
	// these run, so the Director always goes through it.
	"source_search_vision",
	"media_understand",
]);

/** Long renders return a job id. The chat keeps answering while they run. */
export function directorYieldsTool(tool: string): boolean {
	return YIELD_TO_JOB.has(tool);
}

const LIBRARY_SEARCH_TOOLS = new Set(["media_search", "media_find_similar"]);

/** The call names a file on This computer: its own provider, or one in a file list. */
function argsNameLocalFile(args: Record<string, unknown>): boolean {
	if (args.provider === "Local") return true;
	const file = args.file as { provider?: unknown } | undefined;
	if (file && typeof file === "object" && file.provider === "Local") return true;
	const files = args.files;
	return Array.isArray(files) && files.length > 0 && files.every((f) => (f as { provider?: unknown })?.provider === "Local");
}

/** The server's answer for a library search, skipping the local branch. */
function runServerTool(tool: string, args: Record<string, unknown>, opts: { detailLimit?: number }): Promise<McpToolRun> {
	return runDirectorMcpTool(tool, { ...args, __serverOnly: true }, opts);
}

/**
 * Add this computer's search hits to the server's. Both answers carry
 * `{ results, moments }`; the merge keeps every result once and sorts the
 * moments by score. A failure on either side leaves the other's answer.
 */
async function mergeLocalLibraryHits(
	tool: string,
	args: Record<string, unknown>,
	server: McpToolRun,
	runLocal: (args: Record<string, unknown>) => Promise<unknown>,
): Promise<McpToolRun> {
	const { mediaSearchOutputOf, mergeFoundMoments } = await import("./look");
	const localRaw = await runLocal(args).catch(() => null);
	if (!localRaw) return server;
	const local = mediaSearchOutputOf(localRaw);
	if (!local.results.length && !local.moments.length) return server;
	if (!server.ok) {
		return { ok: true, summary: userSummary(tool, true, local), detail: `${tool}: ${clip(local)}` };
	}
	const parsed = server.detail ? parseDetail(server.detail, tool) : null;
	const base = mediaSearchOutputOf(parsed);
	const merged = mergeFoundMoments(base, local.moments);
	const seen = new Set(merged.results.map((r) => `${r.provider}::${r.fileId}`));
	for (const r of local.results) {
		const key = `${r.provider}::${r.fileId}`;
		if (seen.has(key)) continue;
		seen.add(key);
		merged.results.push(r);
	}
	return { ...server, summary: userSummary(tool, true, merged), detail: `${tool}: ${clip(merged)}` };
}

/**
 * Add the account's cards that mean what was searched for
 * (packages/actioneditor-editor/services/account-meaning-search.ts). The
 * server's media_search matches words, labels and looks; the cards' meaning
 * is asked with a vector only a browser makes, so the Director's search
 * gets it here, as the Sources search box does. Nothing is added when the
 * search asked for other matchers only, for files only, or failed.
 */
async function mergeAccountMeaningHits(tool: string, args: Record<string, unknown>, run: McpToolRun, signal?: AbortSignal): Promise<McpToolRun> {
	if (tool !== "media_search" || !run.ok || args.moments === false) return run;
	const q = typeof args.q === "string" ? args.q.trim() : "";
	if (!q) return run;
	if (Array.isArray(args.sources) && args.sources.length > 0 && !args.sources.includes("meaning")) return run;
	const { searchAccountCardsByMeaning } = await import("@/packages/actioneditor-editor/services/account-meaning-search");
	// The Director reads each line before it uses it, so it is also given possible matches when nothing sure was found.
	const found = await searchAccountCardsByMeaning(q, signal, { possible: true });
	const only = Array.isArray(args.fileIds) && args.fileIds.length > 0 ? new Set(args.fileIds.map(String)) : null;
	const from = typeof args.fromSec === "number" && Number.isFinite(args.fromSec) ? args.fromSec : null;
	const to = typeof args.toSec === "number" && Number.isFinite(args.toSec) ? args.toSec : null;
	const moments = found.moments.filter((m) => (!only || only.has(m.fileId)) && (from === null || m.t1 >= from) && (to === null || m.t0 <= to));
	if (!moments.length) return run;
	const { mediaSearchOutputOf, mergeFoundMoments } = await import("./look");
	const merged = mergeFoundMoments(mediaSearchOutputOf(run.detail ? parseDetail(run.detail, tool) : null), moments);
	return { ...run, summary: userSummary(tool, true, merged), detail: `${tool}: ${clip(merged)}` };
}

/**
 * Where a saved-template render from the chat runs (directorRenderPlace): the
 * template open in the editor on screen renders here as it stands; one this tab
 * must not load (another template over the editor on screen, or one the editor
 * session this page holds would lose work to) goes to the server.
 */
async function renderPlaceHere(args: Record<string, unknown>): Promise<"screen" | "server" | "tab"> {
	const editorOpen = visibleEditorOpen();
	let openTemplateId: string | null = null;
	if (editorOpen) {
		const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
		const { boundTemplateFor } = await import("@/packages/actioneditor-editor/services/project-template-binding");
		const state = useProjectStore.getState();
		// A generation run holds the store: what it holds is not what is on screen.
		openTemplateId = state.generationInProgress ? null : (boundTemplateFor(state.project?.id) ?? null);
	}
	const { heldEditorSession } = await import("@/packages/actioneditor-editor/services/editor-session-realm");
	const { autoSaveManager } = await import("@/packages/actioneditor-editor/services/auto-save");
	return directorRenderPlace({
		templateId: args.templateId,
		editorOpen,
		openTemplateId,
		held: heldEditorSession(),
		unsaved: () => autoSaveManager.hasUnsavedProjectChanges(),
	});
}

/**
 * A render of the template on screen saves it first (lib/mcp/save-first.ts),
 * through the editor's own save (the Save button's path). A save refused
 * because the template was saved elsewhere since renders nothing: the banner
 * asks which copy to keep. Any other failure still renders the screen, which
 * has every edit, and says the saved template does not have them yet.
 */
async function saveOnScreenFirst(
	tool: string,
	args: Record<string, unknown>,
): Promise<{ refused: string } | { fields: Record<string, unknown> }> {
	const { saveHeldTemplateForRender } = await import("@/packages/actioneditor-editor/services/save-for-render");
	const answer = await saveHeldTemplateForRender(args, { onScreen: true });
	if (answer.outcome === "conflict") {
		const reason = answer.reason ?? "the template was saved elsewhere after this editor loaded it";
		return { refused: saveFirstConflictMessage(tool, answer.templateId, { sessionId: null, onScreen: true, reason }) };
	}
	if (answer.outcome === "saved") {
		const version = answer.savedVersion ? ` (version ${answer.savedVersion})` : "";
		return {
			fields: {
				savedFirst: true,
				savedFirstNote: `Saved the template on screen first${version}, so this render is the saved template; that save is undone like any other, through the edit history it wrote.`,
			},
		};
	}
	if (answer.outcome === "unchanged") {
		return {
			fields: {
				savedFirst: false,
				savedFirstNote: "Nothing on screen was unsaved, so this render is the saved template as it stands; nothing was saved.",
			},
		};
	}
	const why = (answer.code ? SAVE_SKIP_REASONS[answer.code] : answer.reason) ?? "the editor did not save";
	const after =
		answer.code === "read-only"
			? "The render has every edit on screen, which this template cannot hold."
			: "The render has every edit on screen; the saved template does not have them yet.";
	return {
		fields: {
			savedFirst: false,
			savedFirstReason: `The template on screen was not saved first: ${why.replace(/[.\s]+$/, "")}. ${after}`,
		},
	};
}

/**
 * A saved-template render in this tab (no editor on screen) saves the
 * template's sessions in the user's other pages first, as a render the relay
 * places does (app/api/mcp/save-first). This page's own session is not asked:
 * the render runs here only when it has nothing unsaved (directorRenderPlace).
 * A failed ask renders as before, the saved template.
 */
async function saveOtherPagesFirst(
	tool: string,
	args: Record<string, unknown>,
): Promise<{ refused: string } | { fields: Record<string, unknown> }> {
	if (typeof args.templateId !== "string" || !args.templateId.trim()) return { fields: {} };
	try {
		const res = await fetch("/api/mcp/save-first", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify({ tool, templateId: args.templateId, deviceId: getDeviceId() }),
		});
		const verdict = (await res.json().catch(() => null)) as SaveFirstVerdict | null;
		if (res.ok && verdict?.kind === "refused") return { refused: verdict.message };
		if (res.ok && verdict?.kind === "stamped") return { fields: savedFirstFields(verdict.stamp) ?? {} };
	} catch {
		// As before: the saved template.
	}
	return { fields: {} };
}

/**
 * A saved-template render of the template open on screen, as the editor's own
 * export renders it (the Export button's engine): the project as it stands,
 * just saved (saveOnScreenFirst), with nothing loaded over it, so the project
 * on screen and its undo history stay as they are. A video is filed in the
 * review queue as template_render_video files it. Unlike the YIELD_TO_JOB
 * renders, the chat waits for it, as the page waits for the Export button: a
 * job would run somewhere else (or, on Free, not at all).
 */
async function renderOnScreen(tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
	const editorTool = ON_SCREEN_RENDER_TOOLS[tool];
	const run = async (): Promise<Record<string, unknown>> => {
		if (tool === "template_render_video") {
			const { renderOpenTemplateVideo } = await import("@/packages/actioneditor-editor/services/mcp-relay-handlers");
			return renderOpenTemplateVideo(args, () => {});
		}
		const handler = getMcpRelayHandler(editorTool);
		if (!handler) throw new Error(`${editorTool} is not available in this tab.`);
		return (await handler(args, () => {})) as Record<string, unknown>;
	};
	// The user is waiting on this: it goes ahead of relay and idle work.
	const { runExclusive, toolWorkClass } = await import("../browser-ai/work-gate");
	const workClass = toolWorkClass(editorTool, args);
	const result = workClass ? await runExclusive(workClass, { priority: "interactive", label: tool }, run) : await run();
	const own = typeof result.note === "string" && result.note.trim() ? ` ${result.note.trim()}` : "";
	return {
		...result,
		templateId: args.templateId,
		renderedOnScreen: true,
		note: `${ON_SCREEN_RENDER_NOTE}${own}`,
	};
}

/** The JSON a run's detail line carries after `tool: `. */
function parseDetail(detail: string, tool: string): unknown {
	const prefix = `${tool}: `;
	const text = detail.startsWith(prefix) ? detail.slice(prefix.length) : detail;
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/** Never throws. */
export async function runDirectorMcpTool(
	tool: string,
	args: Record<string, unknown> = {},
	opts: RunDirectorToolOptions = {},
): Promise<McpToolRun> {
	if (args.__schema === true) return readSchema(tool);
	try {
		// A desktop plugin's tool (services/plugins/handlers-ai.ts) runs in this
		// page through its plugin, or not at all. It is answered here, ahead of
		// every path below that can end in a request: the server has no such
		// tool and is never asked for one.
		if (looksLikePluginTool(tool)) {
			const handler = isPluginToolActive(tool) ? getMcpRelayHandler(tool) : undefined;
			if (!handler) {
				const detail = pluginToolUnavailable(tool);
				return { ok: false, summary: detail, detail };
			}
			const ran = await handler(args, opts.onProgress ?? (() => {}), opts.signal);
			return okRun(tool, ran, opts.detailLimit);
		}
		await ensureDefaultMcpRelayHandlers();
		const serverOnly = args.__serverOnly === true;
		if (serverOnly) {
			const { __serverOnly: _drop, ...rest } = args;
			args = rest;
		}
		// A file on This computer by its id (editor_add_media with provider
		// "Local" and the sourceFileId source_list_files gives, no src) goes on
		// the timeline here, as the Sources previewer's Add to timeline puts it
		// (services/local-source-timeline.ts): the tool's own handler needs a
		// URL, and such a file has none a save could keep. A guest's file and an
		// account's alike; an account's is uploaded as a file dropped on the
		// timeline is.
		if (tool === "editor_add_media" && !serverOnly) {
			const { editorAddLocalMedia, isLocalFileAdd } = await import(
				"@/packages/actioneditor-editor/services/local-source-timeline"
			);
			if (isLocalFileAdd(args)) {
				const result = await editorAddLocalMedia(args);
				return okRun(tool, result, opts.detailLimit);
			}
		}
		// The person's own GPU machine (Settings → My GPU), when this browser has
		// one connected for AI images and video: those tools go there from this
		// tab, whatever the plan, a guest's too, and never to our servers.
		if (!serverOnly && tool === "editor_interview") {
			// Local AI's street interview (desktop app, stage 7, once D19 is met). No relay handler:
			// a cloud interview must never be claimed by this tab.
			const ops = await import("@/packages/actioneditor-editor/services/mcp-editor-ops");
			if (await ops.machineTakesTool(tool, args, opts.signal)) {
				const { buildImageRenderContext } = await import("@/packages/actioneditor-editor/services/mcp-relay-handlers");
				const ran = await ops.runToolOnMachine(buildImageRenderContext(), tool, args, opts.onProgress ?? (() => {}), opts.signal);
				return okRun(tool, ran, opts.detailLimit);
			}
		}
		// A set room, an object bake or a product's 3D model: on the person's own Hugging Face from this
		// tab when "Where work runs" (Set rooms in 3D, Product 3D) puts it first and it is connected
		// (services/hf-studio-3d-tools.ts).
		if (
			!serverOnly &&
			(tool === "set_generate_room" ||
				tool === "object_bake_blender" ||
				tool === "object_edit_mesh" ||
				tool === "object_generate_mesh" ||
				tool === "editor_generate_product_mesh")
		) {
			const { runStudio3dToolInTab } = await import("@/packages/actioneditor-editor/services/hf-studio-3d-tools");
			const ran = await runStudio3dToolInTab(tool, args, { signal: opts.signal, onProgress: opts.onProgress });
			if (ran) return okRun(tool, ran, opts.detailLimit);
		}
		if (!serverOnly && MACHINE_TOOLS.has(tool)) {
			const { machineTakesTool } = await import("@/packages/actioneditor-editor/services/mcp-editor-ops");
			const handler = getMcpRelayHandler(tool);
			if (handler && (await machineTakesTool(tool, args, opts.signal))) {
				// No job row is made for this run, so its prompt is saved from here.
				void import("@/packages/actioneditor-editor/services/machine-prompt-history").then(({ recordMachineToolPrompt }) =>
					recordMachineToolPrompt(tool, args),
				);
				// The work is on the machine, not this device: no work gate.
				const ran = await handler(args, opts.onProgress ?? (() => {}), opts.signal);
				return okRun(tool, ran, opts.detailLimit);
			}
		}
		if (getEditorHost().director.accountTools && !serverOnly) {
			// A file on This computer never reaches the server, so a tool over a
			// Local file runs here for an account too, and a library search adds
			// this computer's hits to the server's.
			const { guestLocalTool } = await import("./guest-tools");
			const local = guestLocalTool(tool);
			// …and a set or object kept on this computer (services/local-library.ts) is read and changed here.
			if (local && (argsNameLocalFile(args) || /^(lset_|lobject_)/.test(String(args.setId ?? args.objectId ?? "")))) {
				const result = await local.run(args);
				return { ok: true, summary: userSummary(tool, true, result), detail: `${tool}: ${clip(result, opts.detailLimit)}` };
			}
			if (local && LIBRARY_SEARCH_TOOLS.has(tool)) {
				const server = await runServerTool(tool, args, opts);
				const merged = await mergeLocalLibraryHits(tool, args, server, local.run).catch(() => server);
				return mergeAccountMeaningHits(tool, args, merged, opts.signal).catch(() => merged);
			}
		}
		if (!getEditorHost().director.accountTools) {
			// A tool over what this browser holds runs here; a tool that needs the
			// server is answered with why, never with a request.
			const { guestLocalTool, guestCanRunTool, guestOwnComputeNeeded, guestOwnComputeTool, guestToolUnavailable } = await import("./guest-tools");
			const local = guestLocalTool(tool);
			if (local) {
				// The guest's heavy tools (the picture model, the face compare) take
				// the work gate like an account's: one at a time, and in the work list.
				const { runExclusive, toolWorkClass } = await import("../browser-ai/work-gate");
				const workClass = toolWorkClass(tool, args);
				// A caller that can stop the call (an agent outside the page) hands
				// the gate its own signal as well; the chat's call is as it was.
				const stop = opts.signal;
				const result = !workClass
					? await local.run(args, stop)
					: stop
						? await runExclusive(workClass, { priority: "interactive", label: tool, signal: stop }, (gate) => local.run(args, gate))
						: await runExclusive(workClass, { priority: "interactive", label: tool }, (signal) => local.run(args, signal));
				return okRun(tool, result, opts.detailLimit);
			}
			// Generate: the pipeline's Generate tab renders it in this browser, opened
			// on the pipeline and in step with what the pipeline tools stored
			// (guest-review-tools.ts). The tab takes the render slot itself
			// (work-gate.ts SELF_GATED_TOOLS), so no gate here.
			const { GUEST_GENERATE_TOOLS, runGuestGenerate } = await import("./guest-review-tools");
			if (GUEST_GENERATE_TOOLS.has(tool)) {
				const result = await runGuestGenerate(tool, args, opts.signal, opts.onProgress);
				return okRun(tool, result, opts.detailLimit);
			}
			// A tool that runs only on compute the person connected themselves: there,
			// or answered with what to connect. Its page handler goes on to our cloud
			// when no machine takes the call, so a guest's call never reaches it.
			if (guestOwnComputeTool(tool)) {
				const ops = await import("@/packages/actioneditor-editor/services/mcp-editor-ops");
				if (!(await ops.machineTakesTool(tool, args, opts.signal))) {
					const detail = guestOwnComputeNeeded(tool);
					return { ok: false, summary: detail, detail };
				}
				const { buildImageRenderContext } = await import("@/packages/actioneditor-editor/services/mcp-relay-handlers");
				const ran = await ops.runToolOnMachine(buildImageRenderContext(), tool, args, opts.onProgress ?? (() => {}), opts.signal);
				return okRun(tool, ran, opts.detailLimit);
			}
			if (!(await guestCanRunTool(tool)) || !getMcpRelayHandler(tool)) {
				const detail = guestToolUnavailable(tool);
				return { ok: false, summary: detail, detail };
			}
		}
		// A saved-template render never loads over the project on screen, nor over
		// an editor session this page holds that would lose work to it. It saves
		// the template first: the one on screen here, a session held in a page
		// through the relay (lib/mcp/save-first.ts), which "server" goes through.
		const place = TEMPLATE_LOADING_RENDER_TOOLS.has(tool) ? await renderPlaceHere(args) : "tab";
		if (place === "screen") {
			const saved = await saveOnScreenFirst(tool, args);
			if ("refused" in saved) return { ok: false, summary: saved.refused, detail: saved.refused };
			const result = { ...(await renderOnScreen(tool, args)), ...saved.fields };
			return okRun(tool, result, opts.detailLimit);
		}
		// A guest has no server job to yield to: a tool it may run runs here,
		// its renders too (the open project, through the tab's export paths).
		const yieldsToJob = YIELD_TO_JOB.has(tool) && getEditorHost().director.accountTools;
		const handler = yieldsToJob || place === "server" ? undefined : getMcpRelayHandler(tool);
		if (handler) {
			// A saved-template render here: the template's sessions in other pages save first.
			const others = TEMPLATE_LOADING_RENDER_TOOLS.has(tool) ? await saveOtherPagesFirst(tool, args) : { fields: {} };
			if ("refused" in others) return { ok: false, summary: others.refused, detail: others.refused };
			// The user is waiting on this: it goes ahead of relay and idle work.
			const { runExclusive, toolWorkClass } = await import("../browser-ai/work-gate");
			const workClass = toolWorkClass(tool, args);
			const progress: McpProgress = opts.onProgress ?? (() => {});
			const ran = workClass
				? await runExclusive(
						workClass,
						{ priority: "interactive", label: tool, ...(opts.signal ? { signal: opts.signal } : {}) },
						(signal) => handler(args, progress, opts.signal ? signal : undefined),
					)
				: await handler(args, progress, opts.signal);
			const result = ran && typeof ran === "object" ? { ...(ran as Record<string, unknown>), ...others.fields } : ran;
			return okRun(tool, result, opts.detailLimit);
		}
		if (!getEditorHost().director.accountTools) {
			// Never a request for a guest: the server has no account to run it for.
			const { guestToolUnavailable } = await import("./guest-tools");
			const detail = guestToolUnavailable(tool);
			return { ok: false, summary: detail, detail };
		}
		const res = await fetch("/api/mcp/invoke", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify({ tool, args }),
		});
		const data = (await res.json().catch(() => null)) as
			| { error?: string; result?: unknown }
			| null;
		if (!res.ok) {
			const summary = data?.error || `${tool} failed (${res.status}).`;
			const upgrade = res.status === 402 ? upgradeFromBody(data) : null;
			if (upgrade) {
				pendingUpgrade = upgrade;
				return { ok: false, summary, detail: `${summary} The account needs a plan with ${upgrade.feature}.`, upgrade };
			}
			if (/browser tool/i.test(summary)) {
				const detail = browserEditNeeded(tool);
				return { ok: false, summary: detail, detail };
			}
			const detail = /required/i.test(summary)
				? `${summary} Ask the user for that, then retry.`
				: summary;
			return { ok: false, summary, detail };
		}
		const run: McpToolRun = {
			ok: true,
			summary: userSummary(tool, true, data?.result),
			detail: `${tool}: ${clip(data?.result ?? { ok: true }, opts.detailLimit)}`,
		};
		// The whole answer, for code that reads it (a plugin's account.call): the detail is clipped.
		if (data?.result !== undefined) rawResults.set(run, data.result);
		return run;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		// A plugin's own error already names the plugin; the AI-facing tool name means nothing to a person.
		const summary = looksLikePluginTool(tool) ? message : `Couldn't run ${tool}: ${message}`;
		const detail = /required/i.test(summary)
			? `${summary} Ask the user for that, then retry.`
			: summary;
		return { ok: false, summary, detail };
	}
}
