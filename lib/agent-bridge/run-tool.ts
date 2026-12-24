/**
 * One tool call from an AI client outside the page, run in this tab.
 *
 * The call goes through the Director's own runner (lib/ai-director/run-mcp-tool.ts),
 * so what a guest's tab may run, the work gate and the "needs a free account"
 * answer are the chat's, not a second copy. A signed-in tab runs the call as
 * its chat does, as the account, and only when the call names a tool the tab
 * told the agent about (accountToolRefusal). What this adds is what an outside
 * caller needs: the whole result instead of a clipped line, one call at a time,
 * and the download question passed on so the AI can put it to the person.
 *
 * Browser only. For a guest nothing here makes a request to a server of ours;
 * a signed-in tab reads the static tool list the page already ships.
 */

import {
	answerDownloadAsk,
	currentDownloadAsk,
	type DownloadAsk,
	downloadAskLines,
	downloadConsentDeclined,
	forgetDownloadDeclines,
	subscribeDownloadAsks,
} from "@/lib/browser-ai/download-consent";
import type { McpToolRun } from "@/lib/ai-director/run-mcp-tool";
import { activePluginToolDescriptors, looksLikePluginTool } from "@/lib/desktop/plugin-tools";
import { guestBlockedCalls } from "@/components/action-editor-backdrop/guest-fetch-guard";
import { isSignupNeededText, signupReply, upgradeReply } from "@/lib/mcp/account-asks";
import { requestSignup } from "@/lib/plan/upgrade-offers";
import { getEditorHost } from "@/packages/editor-host";
import { AGENT_NETWORK_TOOLS, type AgentTool, type DownloadQuestion } from "./protocol";

export interface AgentToolSettings {
	/** Let an agent add feeds and websites, which makes the tab read addresses the agent names. */
	network: boolean;
	/** Let the AI client carry the person's answer to a download question. Off: only the dialog in the tab answers. */
	aiMayApprove: boolean;
}

export const DEFAULT_AGENT_TOOL_SETTINGS: AgentToolSettings = { network: false, aiMayApprove: true };

export type AgentToolOutcome =
	| { ok: true; result: unknown }
	| { ok: false; error: string; download?: DownloadQuestion & { declined: boolean } };

export interface AgentCallHooks {
	settings: AgentToolSettings;
	/** The model the person agreed to through the AI, by its key. */
	allowDownload?: string;
	signal?: AbortSignal;
	onProgress?: (p: { message?: string; progress?: number }) => void;
	/** A download question opened for this call and the AI may carry the answer. */
	onAsk?: (askId: number, question: DownloadQuestion) => void;
	/** The Director's runner (lib/ai-director/run-mcp-tool.ts), swappable in tests. */
	director?: typeof import("@/lib/ai-director/run-mcp-tool").runDirectorMcpTool;
	/** What this tab tells an agent it may call (agentToolCatalog), swappable in tests. */
	catalog?: (settings: AgentToolSettings) => Promise<AgentTool[]>;
}

export function downloadQuestion(ask: Pick<DownloadAsk, "key" | "label" | "purpose" | "downloadBytes" | "memoryBytes" | "lowSpace">): DownloadQuestion {
	const words = downloadAskLines(ask);
	return {
		key: ask.key,
		label: ask.label,
		purpose: ask.purpose,
		downloadBytes: ask.downloadBytes,
		memoryBytes: ask.memoryBytes,
		text: [words.title, ...words.lines, ...(words.warning ? [words.warning] : [])].join(" "),
	};
}

/** DIRECTOR_BROWSER_TOOLS_PATH (lib/ai-director/browser-tools-build.ts, which only a server may import). */
const BROWSER_TOOLS_FILE = "/generated/director-browser-tools.json";

let accountTools: Promise<AgentTool[]> | null = null;

/** For tests: forget the list a signed-in tab read earlier in this process. */
export function _resetAccountToolsForTests(): void {
	accountTools = null;
}

/**
 * A signed-in tab: the tools this page runs itself, from the static list the
 * build writes. A call runs as the editor's own AI chat runs it, as the
 * account. Tools that run only on our servers are not listed here; an API key
 * and /api/mcp give an AI client those.
 *
 * Read once a page, since every call is checked against it and the list
 * changes only with a new build. A read that failed rejects and is not kept:
 * the next call reads again.
 */
function accountToolCatalog(): Promise<AgentTool[]> {
	accountTools ??= readAccountToolCatalog().catch((err: unknown) => {
		accountTools = null;
		throw err;
	});
	return accountTools;
}

async function readAccountToolCatalog(): Promise<AgentTool[]> {
	const { BROWSER_TOOL_ALLOW_LIST } = await import("@/lib/ai-director/agent-loop");
	const core: ReadonlySet<string> = new Set(BROWSER_TOOL_ALLOW_LIST);
	const res = await fetch(BROWSER_TOOLS_FILE, { credentials: "omit" });
	if (!res.ok) throw new Error(`The editor's tool list answered ${res.status}.`);
	const data = (await res.json()) as { tools?: Array<Pick<AgentTool, "name" | "description" | "inputSchema">> };
	return (data.tools ?? []).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, core: core.has(t.name) }));
}

/**
 * The tools that plugins in the desktop app added and the person has switched
 * on (lib/desktop/plugin-tools.ts), as an agent is told them: in its short
 * list, since nothing else would lead it to one. They are told to a bridge on
 * this computer by this page; no server of ours lists them.
 */
function pluginAgentTools(): AgentTool[] {
	return activePluginToolDescriptors().map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, core: true }));
}

/**
 * One message to this tab's own AI Director, as if typed into its chat: it
 * plans and edits the open project with the model this tab's Director uses
 * (a browser model for a guest, which may ask to download first). Not in the
 * short list an AI client is shown, since a client is itself the planner; a
 * Space's control page lists every tool and offers it as a form.
 */
export const DIRECTOR_CHAT_TOOL = "director_chat";

export const DIRECTOR_CHAT_DESCRIPTOR: AgentTool = {
	name: DIRECTOR_CHAT_TOOL,
	description:
		"Ask this editor's own AI Director one message, as if the person typed it into its chat. It edits the open project with the model in this browser, which may ask to download first. Returns its reply, whether it waits for an answer, and transcript and slideDraft to send back with that answer.",
	inputSchema: {
		type: "object",
		properties: {
			message: { type: "string", description: "What to ask the Director." },
			history: {
				type: "array",
				description: "Earlier messages of this chat, oldest first.",
				items: { type: "object", properties: { role: { type: "string", enum: ["user", "assistant"] }, text: { type: "string" } }, required: ["role", "text"] },
			},
			transcript: { type: "string", description: "The last turn's transcript, when it was waiting for an answer." },
			slideDraft: { type: "object", description: "The last turn's slideDraft, when it drafted a deck." },
		},
		required: ["message"],
	},
	core: false,
};

/**
 * Reading a job: the one tool of our servers a signed-in tab lists. For an
 * account, tools in the page's own list hand long work to the server, which
 * decides where it runs, and answer `status: "running"` with a jobId (an
 * export, a generated picture, a generation run). The result is read with
 * this; without it an agent could start that work and never see it finish.
 * Listing, cancelling and deleting jobs stay with a key.
 */
export const JOB_STATUS_TOOL = "mcp_job_status";

export const JOB_STATUS_DESCRIPTOR: AgentTool = {
	name: JOB_STATUS_TOOL,
	description:
		"Read a job that a tool here left running: a result with status running and a jobId, such as an export or a generated picture. Returns status, done, progress and, once it is finished, the result. While it runs, call again with waitMs (up to 55000) and do not call the first tool again.",
	inputSchema: {
		type: "object",
		properties: {
			jobId: { type: "string", description: "The jobId from the result that said running." },
			waitMs: { type: "number", description: "How long to wait for the job to finish before answering, in ms (at most 55000). 0 answers at once." },
		},
		required: ["jobId"],
	},
	core: true,
};

/** The tools an agent may call in this tab, as the tab would tell a bridge. */
export async function agentToolCatalog(settings: AgentToolSettings): Promise<AgentTool[]> {
	// No tool of the server's is named like a plugin's (test/plugin-ai.test.ts), so the two lists cannot meet.
	if (getEditorHost().director.accountTools) return (await accountToolCatalog().catch(() => [])).filter((t) => settings.network || !AGENT_NETWORK_TOOLS.has(t.name)).concat(pluginAgentTools(), JOB_STATUS_DESCRIPTOR, DIRECTOR_CHAT_DESCRIPTOR, await projectPutLocalDescriptor());
	const [{ guestToolDescriptors }, { GUEST_TOOL_ALLOW_LIST }] = await Promise.all([
		import("@/lib/ai-director/guest-tools"),
		import("@/lib/ai-director/agent-loop"),
	]);
	// The short list an agent is shown is the one the guest's own Director picks from.
	const core: ReadonlySet<string> = new Set(GUEST_TOOL_ALLOW_LIST);
	const tools = await guestToolDescriptors();
	return tools
		.filter((t) => settings.network || !AGENT_NETWORK_TOOLS.has(t.name))
		.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, core: core.has(t.name) || looksLikePluginTool(t.name) }))
		.concat(DIRECTOR_CHAT_DESCRIPTOR, await projectPutLocalDescriptor());
}

/** A project sent to this tab to keep and render (services/project-put-local.ts): what a person's own Space runs. */
async function projectPutLocalDescriptor(): Promise<AgentTool> {
	const { PROJECT_PUT_LOCAL_DESCRIPTOR } = await import("@/packages/actioneditor-editor/services/project-put-local");
	return PROJECT_PUT_LOCAL_DESCRIPTOR as AgentTool;
}

/** Why an agent may not call the tool here, or null. The runner still decides what a guest's tab can run. */
export function agentToolRefusal(tool: string, settings: AgentToolSettings): string | null {
	if (!settings.network && AGENT_NETWORK_TOOLS.has(tool)) {
		return `${tool} makes this browser read an address you name. The person has that switched off for AI agents; they can switch it on under "Connect an AI agent".`;
	}
	return null;
}

/**
 * Why a signed-in tab will not run this name for an agent, or null.
 *
 * The chat's runner sends what this page cannot run to our servers as the
 * account (POST /api/mcp/invoke). That is right for the chat, where the person
 * is the one typing. An agent outside the page gets the tools the tab told it
 * about (agentToolCatalog) and no others: before this check, a call that named
 * a server tool ran it, so one Allow gave an AI app the account's posting,
 * deleting and sharing with no key (seen live 2026-12-23). Those tools are
 * /api/mcp's, with a key the person makes on purpose. The list holds one tool
 * of the server's, for reading a job that a listed tool left running
 * (JOB_STATUS_DESCRIPTOR).
 *
 * A guest's tab keeps to no list here: its runner never asks a server, and
 * answers a server tool's name with the free-account question.
 *
 * `listed` is for tests; without it the tab's own list is read.
 */
export async function accountToolRefusal(
	tool: string,
	settings: AgentToolSettings,
	listed?: (settings: AgentToolSettings) => Promise<AgentTool[]>,
): Promise<string | null> {
	if (!getEditorHost().director.accountTools) return null;
	// A plugin's tool runs in this page or not at all, and the runner's own answer says which.
	if (looksLikePluginTool(tool)) return null;
	// Adding feeds and websites: the person switched those two on for agents by name, beside the connection.
	if (settings.network && AGENT_NETWORK_TOOLS.has(tool)) return null;
	// The page's own tools first: read once and kept, so the list below is made from the same read.
	const read = listed ? true : await accountToolCatalog().then(
		() => true,
		() => false,
	);
	const tools = await (listed ?? agentToolCatalog)(settings);
	if (tools.some((t) => t.name === tool)) return null;
	// The page's own list could not be read: nothing runs, and the answer says that and not "no such tool".
	if (!read) return `This editor could not read its list of tools just now, so it ran nothing. Call ${tool} again in a moment.`;
	return `${tool} is not a tool this editor runs for an AI app connected to it. It runs the tools it listed for you, the ones that work in this page. A tool that works on Action Editor's servers (pipelines, the review queue, posting, sharing) is reached at the account's own MCP address with an API key, which the person creates in the editor under API Keys & MCP Access.`;
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * The call's own outcome, or "stopped" as soon as its stop signal fires. A tool
 * that never settles (seen 2026-11-21: a picture import that hung) would
 * otherwise hold every later call behind it until the page was reloaded.
 */
function endsWhenStopped(work: Promise<AgentToolOutcome>, tool: string, signal?: AbortSignal): Promise<AgentToolOutcome> {
	if (!signal) return work;
	return new Promise<AgentToolOutcome>((resolve, reject) => {
		const onStop = () => resolve({ ok: false, error: `${tool} was stopped.` });
		if (signal.aborted) onStop();
		else signal.addEventListener("abort", onStop, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onStop));
	});
}

/**
 * Runs the call after every call before it has ended, so two calls a client
 * sends together cannot both write the project at once. Never throws.
 */
export function runGuestAgentTool(
	tool: string,
	args: Record<string, unknown>,
	hooks: AgentCallHooks,
	run: typeof runOne = runOne,
): Promise<AgentToolOutcome> {
	const guarded = () => endsWhenStopped(run(tool, args, hooks), tool, hooks.signal);
	const next = queue.then(guarded, guarded);
	queue = next.catch(() => undefined);
	return next.catch((err) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }));
}

async function runOne(tool: string, args: Record<string, unknown>, hooks: AgentCallHooks): Promise<AgentToolOutcome> {
	if (hooks.signal?.aborted) return { ok: false, error: `${tool} was stopped before it started.` };
	const refusal = agentToolRefusal(tool, hooks.settings) ?? (await accountToolRefusal(tool, hooks.settings, hooks.catalog));
	if (refusal) return { ok: false, error: refusal };

	// A call from the agent is a new request, as a click is: a no from a
	// moment ago does not answer it.
	forgetDownloadDeclines();
	let lastQuestion: DownloadQuestion | null = null;
	const seen = new Set<number>();
	const onAsks = () => {
		const ask = currentDownloadAsk();
		if (!ask || seen.has(ask.id)) return;
		seen.add(ask.id);
		const question = downloadQuestion(ask);
		lastQuestion = question;
		if (!hooks.settings.aiMayApprove) {
			hooks.onProgress?.({ message: `Waiting for the person to answer in the editor: ${question.text}` });
			return;
		}
		// The person already said yes to this model through the AI.
		if (hooks.allowDownload && hooks.allowDownload === ask.key) {
			answerDownloadAsk(ask.id, true);
			return;
		}
		hooks.onAsk?.(ask.id, question);
	};
	const unsubscribe = subscribeDownloadAsks(onAsks);
	const blockedBefore = guestBlockedCalls();
	try {
		if (tool === DIRECTOR_CHAT_TOOL) {
			try {
				return await runDirectorChat(args, hooks);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				const declined = downloadConsentDeclined(err instanceof Error ? err : new Error(message));
				const question: DownloadQuestion | null = lastQuestion;
				if (declined !== null && question) return { ok: false, error: message, download: { ...(question as DownloadQuestion), declined } };
				return { ok: false, error: message };
			}
		}
		if (tool === "project_put_local") {
			const { projectPutLocal } = await import("@/packages/actioneditor-editor/services/project-put-local");
			try {
				return { ok: true, result: await projectPutLocal(args, hooks.onProgress) };
			} catch (err) {
				return { ok: false, error: err instanceof Error ? err.message : String(err) };
			}
		}
		const runner = await import("@/lib/ai-director/run-mcp-tool");
		const { rawToolResult } = runner;
		const runDirectorMcpTool = hooks.director ?? runner.runDirectorMcpTool;
		const run = await runDirectorMcpTool(tool, args, {
			...(hooks.onProgress ? { onProgress: hooks.onProgress } : {}),
			...(hooks.signal ? { signal: hooks.signal } : {}),
		});
		if (run.ok) {
			const raw = rawToolResult(run);
			return { ok: true, result: raw === undefined ? { note: run.summary } : await inlineBlobImages(raw) };
		}
		const ask = await accountAsk(tool, run, guestBlockedCalls() > blockedBefore);
		if (ask) return { ok: true, result: ask };
		const declined = downloadConsentDeclined(new Error(stripRunPrefix(run.summary, tool)));
		const question: DownloadQuestion | null = lastQuestion;
		if (declined !== null && question) return { ok: false, error: run.summary, download: { ...(question as DownloadQuestion), declined } };
		return { ok: false, error: run.detail || run.summary };
	} finally {
		unsubscribe();
	}
}

type ChatLine = { role: string; text: string };

function chatHistory(value: unknown): ChatLine[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const lines = value.filter(
		(h): h is ChatLine => Boolean(h) && typeof (h as ChatLine).role === "string" && typeof (h as ChatLine).text === "string",
	);
	return lines.length ? lines.slice(-20) : undefined;
}

/** One Director turn in this tab, answered as the chat would answer it. */
async function runDirectorChat(args: Record<string, unknown>, hooks: AgentCallHooks): Promise<AgentToolOutcome> {
	const message = typeof args.message === "string" ? args.message.trim() : "";
	if (!message) return { ok: false, error: `${DIRECTOR_CHAT_TOOL} needs a message.` };
	const slideDraft =
		args.slideDraft && typeof args.slideDraft === "object" && !Array.isArray(args.slideDraft) ? (args.slideDraft as Record<string, unknown>) : null;
	const [{ runDirectorAgent }, { resolveDirectorModelChoice, directorModelLabel }] = await Promise.all([
		import("@/lib/ai-director/director-runtime"),
		import("@/lib/ai-director/model-choice"),
	]);
	const model = directorModelLabel(await resolveDirectorModelChoice());
	hooks.onProgress?.({ message: `Asking the Director (${model})` });
	const turn = await runDirectorAgent({
		message,
		request: message,
		history: chatHistory(args.history),
		transcript: typeof args.transcript === "string" ? args.transcript : "",
		slideDraft,
		...(hooks.signal ? { signal: hooks.signal } : {}),
		onStatus: (text) => hooks.onProgress?.({ message: text }),
	});
	return {
		ok: true,
		result: {
			reply: turn.reply,
			model,
			waiting: turn.waiting,
			transcript: turn.waiting ? turn.transcript : "",
			slideDraft: turn.slideDraft ?? null,
			...(turn.ask ? { ask: turn.ask } : {}),
			...(turn.storyboard ? { storyboard: { title: turn.storyboard.title, slides: turn.storyboard.slides.length } } : {}),
			...(turn.backgroundJobs?.length ? { backgroundJobs: turn.backgroundJobs.length } : {}),
			...(turn.upgrade ? { upgrade: turn.upgrade } : {}),
		},
	};
}

/** A still larger than this stays an address in the tab; the result says so. */
export const MAX_INLINE_IMAGE_BYTES = 6 * 1024 * 1024;

/**
 * A tool that renders a still answers with a blob: address, which only this
 * tab can open. An agent outside the page gets the picture itself instead, as
 * a data: address the bridge attaches as an image. Anything else in a blob
 * (an exported video) stays where it is, and the result says the person has it
 * in the editor.
 */
export async function inlineBlobImages(
	result: unknown,
	read: (url: string) => Promise<Blob> = async (url) => (await fetch(url)).blob(),
): Promise<unknown> {
	if (result === null || typeof result !== "object" || Array.isArray(result)) return result;
	const out: Record<string, unknown> = { ...(result as Record<string, unknown>) };
	let kept = false;
	for (const [key, value] of Object.entries(out)) {
		if (typeof value !== "string" || !value.startsWith("blob:")) continue;
		try {
			const blob = await read(value);
			if (blob.type.startsWith("image/") && blob.size <= MAX_INLINE_IMAGE_BYTES) {
				out[key] = `data:${blob.type};base64,${toBase64(new Uint8Array(await blob.arrayBuffer()))}`;
				continue;
			}
		} catch {
			// Left as the address it was.
		}
		kept = true;
	}
	if (kept && out.inTheEditor === undefined) {
		out.inTheEditor = "A blob: address here is a file held in the person's browser tab. You cannot open it; they can see or download it in the editor.";
	}
	return out;
}

function toBase64(bytes: Uint8Array): string {
	let binary = "";
	const step = 0x8000;
	for (let i = 0; i < bytes.length; i += step) binary += String.fromCharCode(...bytes.subarray(i, i + step));
	return btoa(binary);
}

/**
 * A call that failed because of who the person is, as the question for the AI
 * to put to them: a guest is asked to create a free account (and the sign-up
 * prompt opens in this tab), an account that hit its plan or free credits is
 * asked whether to upgrade. Null for any other failure.
 */
async function accountAsk(
	tool: string,
	run: McpToolRun,
	guardBlocked: boolean,
): Promise<Record<string, unknown> | null> {
	const words = stripRunPrefix(run.detail || run.summary, tool);
	if (getEditorHost().identity.promptForAccount) {
		if (!guardBlocked && !isSignupNeededText(`${run.summary} ${run.detail}`)) return null;
		requestSignup("cloud_compute", "cloud");
		return signupReply(tool, words, "cloud", { promptOpened: typeof window !== "undefined" });
	}
	if (!run.upgrade || run.upgrade.signup) return null;
	return upgradeReply(tool, {
		feature: run.upgrade.feature,
		message: stripRunPrefix(run.summary, tool),
		...(run.upgrade.trial ? { trial: run.upgrade.trial } : {}),
	});
}

/** The runner puts "Couldn't run <tool>: " before an error's own words. */
function stripRunPrefix(summary: string, tool: string): string {
	const prefix = `Couldn't run ${tool}: `;
	return summary.startsWith(prefix) ? summary.slice(prefix.length) : summary;
}

/** Answer the question an agent call is waiting on: the person's yes or no, carried by the AI client. */
export function answerAgentDownload(askId: number, yes: boolean): void {
	answerDownloadAsk(askId, yes);
}
