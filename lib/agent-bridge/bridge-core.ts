/**
 * The middle of an agent bridge: an AI client's tool calls on one side, the
 * guest editor's tab on the other. It keeps the one paired tab and its tool
 * list, matches each call to its result, and turns a download question into
 * something the AI can put to the person.
 *
 * How the two sides are reached is not decided here. bridge/ gives it stdio to
 * the client and a 127.0.0.1 server to the tab (node/http-link.ts); the desktop
 * app gives it the same client side and its own window.
 *
 * No imports from Node or the browser, so it is tested as it is.
 */

import {
	type AgentTool,
	ALLOW_DOWNLOAD_ARG,
	type BridgeToTab,
	type DownloadQuestion,
	needsDownloadResult,
	type TabToBridge,
} from "./protocol";

export const CONNECT_TOOL = "editor_connect";
export const CALL_TOOL = "editor_call";

/** How long editor_connect waits for the person to open the link and say yes. */
export const CONNECT_WAIT_MS = 120_000;

export interface BridgeToolDef {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export interface ToolResult {
	content: ToolContent[];
	structuredContent?: Record<string, unknown>;
	isError?: boolean;
}

export interface CallContext {
	signal?: AbortSignal;
	onProgress?: (p: { message?: string; progress?: number }) => void;
	/**
	 * Put the download question to the person in the AI client's own window.
	 * True or false is their answer; null when the client could not ask.
	 * Absent when the client cannot ask at all.
	 */
	elicit?: (question: DownloadQuestion) => Promise<boolean | null>;
}

export interface TabLine {
	send: (message: BridgeToTab) => void;
	close: () => void;
}

export interface BridgeCoreOptions {
	/** List every tool the tab offers, not the short list. */
	all?: boolean;
	/** The link the person opens to pair the editor. */
	pairingLink: () => string;
	/** Open the link in the person's browser. Absent: the link is only shown. */
	openLink?: (url: string) => void | Promise<void>;
	connectWaitMs?: number;
	now?: () => number;
	/**
	 * A host with no link to open (the desktop app, whose own window is the
	 * editor): what to tell the person when the editor is not attached.
	 */
	notAttached?: () => string;
}

interface Pending {
	tool: string;
	args: Record<string, unknown>;
	ctx: CallContext;
	resolve: (r: ToolResult) => void;
	/** The question this bridge answered no to because the client could not ask: the AI asks instead. */
	handedToAi: DownloadQuestion | null;
	/** The person said no in the AI client's own window. */
	saidNo: DownloadQuestion | null;
}

function text(value: string): ToolContent {
	return { type: "text", text: value };
}

function errorResult(message: string): ToolResult {
	return { content: [text(message)], isError: true };
}

const TOOL_NAME = /^[a-z][a-z0-9_]{1,63}$/;

const IMAGE_DATA = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i;

/**
 * A tool's result as an AI client reads it: the fields as JSON, and a picture
 * that came back as a data: address attached as a picture, with its place in
 * the JSON taken by a short note so the text stays small.
 */
export function toToolResult(result: unknown): ToolResult {
	if (result === null || typeof result !== "object" || Array.isArray(result)) {
		return { content: [text(typeof result === "string" ? result : JSON.stringify(result ?? null))] };
	}
	const images: ToolContent[] = [];
	const fields: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(result as Record<string, unknown>)) {
		const match = typeof value === "string" && value.length > 64 ? IMAGE_DATA.exec(value) : null;
		if (match && images.length < 4) {
			images.push({ type: "image", mimeType: match[1].toLowerCase(), data: match[2] });
			fields[key] = "(attached as an image)";
		} else {
			fields[key] = value;
		}
	}
	return { content: [text(JSON.stringify(fields)), ...images], structuredContent: fields };
}

export class AgentBridgeCore {
	private tab: TabLine | null = null;
	private paired = false;
	private tools: AgentTool[] = [];
	private project: string | null = null;
	private pending = new Map<string, Pending>();
	private nextId = 1;
	private pairWaiters = new Set<(ok: boolean) => void>();
	private toolsListeners = new Set<() => void>();
	private linkOpened = false;

	constructor(private readonly opts: BridgeCoreOptions) {}

	// ── The tab's side ─────────────────────────────────────────────────────────

	/** A tab opened the line. It takes over from a tab that had it. */
	attachTab(line: TabLine): void {
		const old = this.tab;
		if (old && old !== line) {
			try {
				old.send({ type: "bye", reason: "Another tab of the editor connected to this AI client." });
			} catch {
				// Already gone.
			}
			old.close();
			this.failPending("The editor tab that was running this was replaced by another tab.");
		}
		this.tab = line;
		this.paired = false;
	}

	/** The tab's line closed. */
	detachTab(line: TabLine): void {
		if (this.tab !== line) return;
		this.tab = null;
		this.paired = false;
		this.tools = [];
		this.failPending("The editor tab closed or was disconnected before this finished.");
		this.emitTools();
	}

	tabMessage(line: TabLine, message: TabToBridge): void {
		if (this.tab !== line) return;
		if (message.type === "hello" || message.type === "tools") {
			this.tools = Array.isArray(message.tools) ? message.tools.filter((t) => t && typeof t.name === "string") : [];
			if (message.type === "hello") {
				this.project = message.project ?? null;
				this.paired = true;
				for (const fn of [...this.pairWaiters]) fn(true);
				this.pairWaiters.clear();
			}
			this.emitTools();
			return;
		}
		const p = this.pending.get(message.id);
		if (!p) return;
		if (message.type === "progress") {
			p.ctx.onProgress?.({
				...(message.message ? { message: message.message } : {}),
				...(typeof message.progress === "number" ? { progress: message.progress } : {}),
			});
			return;
		}
		if (message.type === "ask") {
			void this.handleAsk(line, message.id, p, message.askId, message.question);
			return;
		}
		if (message.type === "result") {
			this.pending.delete(message.id);
			p.resolve(this.finish(p, message));
		}
	}

	private async handleAsk(line: TabLine, id: string, p: Pending, askId: number, question: DownloadQuestion): Promise<void> {
		const answer = (yes: boolean) => {
			if (this.tab === line && this.pending.get(id) === p) line.send({ type: "answer", id, askId, yes });
		};
		if (p.ctx.elicit) {
			p.ctx.onProgress?.({ message: `Asking about a download: ${question.label}` });
			const yes = await p.ctx.elicit(question).catch(() => null);
			if (yes === true) return answer(true);
			if (yes === false) {
				p.saidNo = question;
				return answer(false);
			}
		}
		// The client cannot ask in its own window: end this call without the
		// download and hand the question to the AI, which asks and calls again.
		p.handedToAi = question;
		answer(false);
	}

	private finish(p: Pending, message: Extract<TabToBridge, { type: "result" }>): ToolResult {
		if (message.ok) return toToolResult(message.result);
		if (p.saidNo) {
			return errorResult(`${p.saidNo.label} was not downloaded: the person chose not to. ${p.tool} did not run. Do not ask again unless they bring it up.`);
		}
		const question = p.handedToAi ?? (message.download && !message.download.declined ? message.download : null);
		if (question) {
			const body = needsDownloadResult(p.tool, p.args, question);
			return { content: [text(JSON.stringify(body))], structuredContent: body };
		}
		if (message.download?.declined) {
			return errorResult(`${message.download.label} was not downloaded: the person chose not to, in the editor. ${p.tool} did not run. Do not ask again unless they bring it up.`);
		}
		return errorResult(message.error || `${p.tool} failed.`);
	}

	private failPending(reason: string): void {
		const all = [...this.pending.values()];
		this.pending.clear();
		for (const p of all) p.resolve(errorResult(reason));
	}

	// ── The AI client's side ───────────────────────────────────────────────────

	onToolsChanged(fn: () => void): () => void {
		this.toolsListeners.add(fn);
		return () => {
			this.toolsListeners.delete(fn);
		};
	}

	private emitTools(): void {
		for (const fn of [...this.toolsListeners]) {
			try {
				fn();
			} catch {
				// A listener's problem.
			}
		}
	}

	isPaired(): boolean {
		return this.paired && this.tab !== null;
	}

	private offered(): AgentTool[] {
		return this.opts.all ? this.tools : this.tools.filter((t) => t.core);
	}

	listTools(): BridgeToolDef[] {
		const fixed: BridgeToolDef[] = [
			{
				name: CONNECT_TOOL,
				description:
					"Connect to the Action Editor video editor open in the person's browser, or check the connection. Call this first. It opens a link in their browser; they press Allow there once. Answers with the names of the editor tools you can then call. Everything runs in their browser tab on their own computer, with no account.",
				inputSchema: { type: "object", properties: {} },
			},
			{
				name: CALL_TOOL,
				description:
					"Call any editor tool by name. Use it for a tool editor_connect names that is not in your tool list, or when your tool list did not refresh after connecting. Pass schema: true to read the tool's arguments instead of running it.",
				inputSchema: {
					type: "object",
					properties: {
						tool: { type: "string", description: "The tool's name, as editor_connect lists it." },
						args: { type: "object", description: "The tool's arguments." },
						schema: { type: "boolean", description: "True to get the tool's description and argument schema instead of running it." },
					},
					required: ["tool"],
				},
			},
		];
		const fromTab = this.isPaired()
			? this.offered().map((t) => ({
					name: t.name,
					description: t.description,
					inputSchema: { type: "object", ...(t.inputSchema as Record<string, unknown>) },
				}))
			: [];
		return [...fixed, ...fromTab.filter((t) => t.name !== CONNECT_TOOL && t.name !== CALL_TOOL)];
	}

	private connectedSummary(): Record<string, unknown> {
		const listed = new Set(this.offered().map((t) => t.name));
		return {
			connected: true,
			project: this.project,
			tools: this.tools.map((t) => t.name),
			onlyThroughEditorCall: this.tools.filter((t) => !listed.has(t.name)).map((t) => t.name),
			note: "Start with editor_state to see the open project. A tool that needs an account answers that it does. If a tool needs an AI model that is not on the computer, the answer has askUser: put that question to the person before calling again.",
		};
	}

	private async connect(ctx: CallContext): Promise<ToolResult> {
		if (this.isPaired()) return toToolResult(this.connectedSummary());
		if (this.opts.notAttached) {
			const ok = await this.waitForPairing(Math.min(this.opts.connectWaitMs ?? CONNECT_WAIT_MS, 5000), ctx.signal);
			if (ok) return toToolResult(this.connectedSummary());
			const body = { connected: false, askUser: this.opts.notAttached(), note: "Call editor_connect again once they have." };
			return { content: [text(JSON.stringify(body))], structuredContent: body };
		}
		const link = this.opts.pairingLink();
		let opened = false;
		if (this.opts.openLink && !this.linkOpened) {
			this.linkOpened = true;
			try {
				await this.opts.openLink(link);
				opened = true;
			} catch {
				// Shown to the person instead.
			}
		}
		ctx.onProgress?.({ message: "Waiting for the person to press Allow in the editor." });
		const ok = await this.waitForPairing(this.opts.connectWaitMs ?? CONNECT_WAIT_MS, ctx.signal);
		if (ok) return toToolResult(this.connectedSummary());
		// The next try opens the link again.
		this.linkOpened = false;
		const body = {
			connected: false,
			link,
			askUser: `${opened ? "I opened the editor in your browser" : "Open this link in the browser you use for the editor"} and press Allow when it asks to let an AI agent edit: ${link}  If the browser asks whether the site may connect to devices on your local network, allow that too. Tell me when it is done.`,
			note: "Call editor_connect again once they have. If the browser is signed in to an Action Editor account, the link opens their account instead: an account connects through the app's own MCP address, not this bridge.",
		};
		return { content: [text(JSON.stringify(body))], structuredContent: body };
	}

	private waitForPairing(ms: number, signal?: AbortSignal): Promise<boolean> {
		if (this.isPaired()) return Promise.resolve(true);
		return new Promise((resolve) => {
			const done = (ok: boolean) => {
				clearTimeout(timer);
				this.pairWaiters.delete(done);
				signal?.removeEventListener("abort", onAbort);
				resolve(ok);
			};
			const onAbort = () => done(false);
			const timer = setTimeout(() => done(false), ms);
			this.pairWaiters.add(done);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	/** Never throws. */
	async callTool(name: string, rawArgs: Record<string, unknown> | undefined, ctx: CallContext = {}): Promise<ToolResult> {
		let tool = name;
		let args: Record<string, unknown> = { ...(rawArgs ?? {}) };
		if (tool === CONNECT_TOOL) return this.connect(ctx);
		if (tool === CALL_TOOL) {
			const inner = typeof args.tool === "string" ? args.tool.trim() : "";
			if (!inner) return errorResult("editor_call needs tool: the name of the editor tool to run.");
			if (args.schema === true) return this.describe(inner);
			const innerArgs = args.args && typeof args.args === "object" && !Array.isArray(args.args) ? (args.args as Record<string, unknown>) : {};
			// A retry after a download question carries the yes beside args or inside them.
			const allow = args[ALLOW_DOWNLOAD_ARG] ?? innerArgs[ALLOW_DOWNLOAD_ARG];
			tool = inner;
			args = { ...innerArgs, ...(allow === undefined ? {} : { [ALLOW_DOWNLOAD_ARG]: allow }) };
			if (tool === CONNECT_TOOL) return this.connect(ctx);
		}
		const line = this.tab;
		if (!line || !this.isPaired()) {
			return errorResult(`The editor is not connected. Call ${CONNECT_TOOL} first, then call ${tool} again.`);
		}
		// A name the tab did not list still goes to the tab when it is shaped
		// like a tool's: the tab refuses it itself, and says why (it needs an
		// account, or the person has it switched off), which is more use to
		// the AI than "no such tool".
		if (!this.tools.some((t) => t.name === tool) && !TOOL_NAME.test(tool)) {
			return errorResult(`The editor has no tool named ${tool}. ${CONNECT_TOOL} lists the ones it has.`);
		}
		const allowRaw = args[ALLOW_DOWNLOAD_ARG];
		const { [ALLOW_DOWNLOAD_ARG]: _drop, ...toolArgs } = args;
		const allowDownload = typeof allowRaw === "string" && allowRaw.trim() ? allowRaw.trim() : undefined;
		if (ctx.signal?.aborted) return errorResult(`${tool} was stopped before it started.`);

		const id = `c${this.nextId++}`;
		return new Promise<ToolResult>((resolve) => {
			const onAbort = () => {
				if (this.tab === line) line.send({ type: "cancel", id });
			};
			const p: Pending = {
				tool,
				args: toolArgs,
				ctx,
				handedToAi: null,
				saidNo: null,
				resolve: (r) => {
					ctx.signal?.removeEventListener("abort", onAbort);
					resolve(r);
				},
			};
			this.pending.set(id, p);
			ctx.signal?.addEventListener("abort", onAbort, { once: true });
			try {
				line.send({ type: "call", id, tool, args: toolArgs, ...(allowDownload ? { allowDownload } : {}) });
			} catch {
				this.pending.delete(id);
				p.resolve(errorResult("The editor tab stopped answering. Call editor_connect again."));
			}
		});
	}

	private describe(tool: string): ToolResult {
		if (!this.isPaired()) return errorResult(`The editor is not connected. Call ${CONNECT_TOOL} first.`);
		const found = this.tools.find((t) => t.name === tool);
		if (!found) return errorResult(`The editor has no tool named ${tool} for an AI agent. ${CONNECT_TOOL} lists the ones it has.`);
		return toToolResult({ name: found.name, description: found.description, inputSchema: found.inputSchema });
	}

	/** The program is closing: tell the tab and end every waiting call. */
	shutdown(reason = "The AI client closed."): void {
		const line = this.tab;
		this.tab = null;
		this.paired = false;
		if (line) {
			try {
				line.send({ type: "bye", reason });
			} catch {
				// Already gone.
			}
			line.close();
		}
		this.failPending(reason);
		for (const fn of [...this.pairWaiters]) fn(false);
		this.pairWaiters.clear();
	}
}
