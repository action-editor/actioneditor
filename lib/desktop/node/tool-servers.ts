/**
 * What the desktop app knows about each tool server right now:
 * whether it is connected,
 * the tools it listed, and the last thing that went wrong. Also the one way
 * a tool of it is called.
 *
 * A tool server is a row in the app's plugin list like any other
 * (desktop/src/plugins.ts); everything here is decided from that list
 * (`deps.party`), never from what a page says:
 *
 * - its tools are listed when it is switched on, when the app starts, when
 *   its key is entered and when Reload is pressed (`refresh`);
 * - a tool is called only while the entry is on, was allowed to add tools
 *   for the AI, and listed that tool (`call`);
 * - every request goes through ./tool-server-client.ts, and so through the
 *   plugin fetch engine's rules.
 *
 * Nothing here waits without end: listing has `listMs`, a call has `callMs`,
 * and both end in a sentence a person can read.
 *
 * The tools are kept in memory only. A server that could not be asked (it
 * was down when the app started, or this computer was offline) is asked
 * again by itself: after 5 s, 15 s, 45 s, 2 min, then every 5 min for as
 * long as the entry stays on (`TOOL_SERVER_RETRY_MS`). The tab keeps saying
 * "Not connected" with the reason while that goes on, and a call made
 * meanwhile fails at once with the same sentence. Asking again was chosen
 * over remembering the last list on disk: a remembered list shows tools that
 * cannot be called, still needs the asking-again to come back, and can be
 * out of date; asking again needs no file and ends with the real list.
 *
 * Node only, no Electron. Tested in test/plugin-tool-server-client.test.ts.
 */
import type { RemoteTool } from "../../tool-servers/client";
import type { DesktopToolServerCall, DesktopToolServerState, DesktopToolServerTool } from "../bridge";
import type { PluginMcpServer } from "../plugin-manifest";
import { PLUGIN_TOOL_ARGS_MAX_BYTES } from "../plugin-tools";
import { callToolServerTool, listToolServerTools, TOOL_SERVER_CLIENT_LIMITS, type ToolServerFetch, toolServerFailureText } from "./tool-server-client";

/** Tools kept per entry for the Plugins tab. Eight at most are folded in; the rest are shown with the reason. */
export const TOOL_SERVER_MAX_LISTED = 24;
/** A schema longer than this (as JSON) is over the 2 KB a tool may have by any reading, and is not passed to the page. */
const SCHEMA_PASS_MAX_CHARS = 4096;
/** Calls to one server under way at once. */
const MAX_CALLS_AT_ONCE = 4;
const FAILURES_LOGGED_MAX = 50;
/** How long after each failed listing the server is asked again; the last wait repeats. */
export const TOOL_SERVER_RETRY_MS: readonly number[] = [5_000, 15_000, 45_000, 120_000, 300_000];

/** A tool server as the app's own list has it. */
export interface ToolServerParty {
	name: string;
	enabled: boolean;
	grants: readonly string[];
	servers: readonly PluginMcpServer[];
}

export interface ToolServerBookDeps {
	/** The app's own record, or null when `id` is not an installed tool server. */
	party(id: string): ToolServerParty | null;
	/** Whether a declared key has a value saved. Never the value. */
	hasSecret(id: string, name: string): boolean;
	/** The plugin fetch engine's `fetch`. */
	fetch: ToolServerFetch;
	/** Something a page shows changed. */
	changed(): void;
	/** One line for the app's log. No key, no arguments, no answer is ever passed here. */
	log(line: string): void;
	limits?: { listMs?: number; callMs?: number; retryMs?: readonly number[] };
}

interface Entry {
	state: "connecting" | "ready" | "failed";
	error: string | null;
	tools: DesktopToolServerTool[];
	/** For each tool in `tools`, which of the entry's servers listed it. */
	from: number[];
	total: number;
	serverName: string | null;
	rev: number;
}

const NOT_ALLOWED = "It is not allowed to add tools for the AI. Switch it off and on again to allow that.";
const NEEDS_KEY = "Its key has not been entered yet. Enter it under Keys.";

function listed(tool: RemoteTool): DesktopToolServerTool {
	let schema: unknown = tool.schemaTruncated ? null : tool.inputSchema;
	if (schema !== null) {
		try {
			if (JSON.stringify(schema).length > SCHEMA_PASS_MAX_CHARS) schema = null;
		} catch {
			schema = null;
		}
	}
	return { name: tool.name, description: tool.description, inputSchema: schema };
}

function jsonSize(value: unknown): number {
	try {
		return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
	} catch {
		return Number.POSITIVE_INFINITY;
	}
}

export class ToolServerBook {
	private readonly entries = new Map<string, Entry>();
	/** The newest `refresh` of each entry: an older one that finishes later is dropped. */
	private readonly runs = new Map<string, number>();
	private readonly calling = new Map<string, number>();
	/** Entries waiting to be asked again after a failed listing, and how many times each has failed in a row. */
	private readonly retries = new Map<string, { timer: ReturnType<typeof setTimeout> | null; failed: number }>();
	private revs = 0;
	private failuresLogged = 0;

	constructor(private readonly deps: ToolServerBookDeps) {}

	private missingKey(id: string, party: ToolServerParty): boolean {
		return party.servers.some((server) => server.secret !== undefined && !this.deps.hasSecret(id, server.secret));
	}

	private logFailure(line: string): void {
		if (this.failuresLogged >= FAILURES_LOGGED_MAX) return;
		this.failuresLogged++;
		this.deps.log(line);
	}

	/** What a page is told about this entry; undefined when `id` is not a tool server. */
	state(id: string): DesktopToolServerState | undefined {
		const party = this.deps.party(id);
		if (!party) return undefined;
		const none = { tools: [], total: 0, serverName: null, rev: 0 };
		if (!party.enabled) return { state: "off", error: null, ...none };
		if (!party.grants.includes("director.tools")) return { state: "failed", error: NOT_ALLOWED, ...none };
		if (this.missingKey(id, party)) return { state: "needs-key", error: NEEDS_KEY, ...none };
		const entry = this.entries.get(id);
		if (!entry) return { state: "connecting", error: null, ...none };
		return { state: entry.state, error: entry.error, tools: entry.tools, total: entry.total, serverName: entry.serverName, rev: entry.rev };
	}

	/** Forget what a server listed: it was switched off or removed. */
	forget(id: string): void {
		this.runs.set(id, (this.runs.get(id) ?? 0) + 1);
		this.entries.delete(id);
		this.stopRetry(id);
	}

	private stopRetry(id: string): void {
		const waiting = this.retries.get(id);
		if (waiting?.timer) clearTimeout(waiting.timer);
		this.retries.delete(id);
	}

	/** After a failed listing: ask again later, each wait longer than the last. */
	private retryLater(id: string): void {
		const waits = this.deps.limits?.retryMs ?? TOOL_SERVER_RETRY_MS;
		if (waits.length === 0) return;
		const before = this.retries.get(id);
		if (before?.timer) clearTimeout(before.timer);
		const failed = (before?.failed ?? 0) + 1;
		const timer = setTimeout(() => {
			const waiting = this.retries.get(id);
			if (waiting) waiting.timer = null;
			void this.refresh(id, { again: true });
		}, waits[Math.min(failed, waits.length) - 1]);
		// A wait must not keep the app (or a test) alive.
		(timer as { unref?: () => void }).unref?.();
		this.retries.set(id, { timer, failed });
	}

	/** Stop every wait: the app is closing. */
	stop(): void {
		for (const id of [...this.retries.keys()]) this.stopRetry(id);
	}

	/**
	 * Connect and list the entry's tools again. Never rejects: what went wrong
	 * is the entry's `error`. The tools it had stay listed while it is asked.
	 */
	async refresh(id: string, options: { again?: boolean } = {}): Promise<void> {
		const run = (this.runs.get(id) ?? 0) + 1;
		this.runs.set(id, run);
		// Asked for by a person or a change (Reload, a key, switching on): the waits start over.
		if (!options.again) this.stopRetry(id);
		const party = this.deps.party(id);
		if (!party || !party.enabled || !party.grants.includes("director.tools") || this.missingKey(id, party)) {
			this.entries.delete(id);
			this.stopRetry(id);
			this.deps.changed();
			return;
		}
		const before = this.entries.get(id);
		// Asking again by itself is quiet: the entry keeps saying why it is not connected until the answer is in.
		if (!options.again || !before) {
			this.entries.set(id, { state: "connecting", error: null, tools: before?.tools ?? [], from: before?.from ?? [], total: before?.total ?? 0, serverName: before?.serverName ?? null, rev: before?.rev ?? 0 });
			this.deps.changed();
		}

		const tools: DesktopToolServerTool[] = [];
		const from: number[] = [];
		let total = 0;
		let serverName: string | null = null;
		let error: string | null = null;
		for (const [index, server] of party.servers.entries()) {
			try {
				const answer = await listToolServerTools(this.deps.fetch, id, server, this.deps.limits?.listMs ?? TOOL_SERVER_CLIENT_LIMITS.listMs);
				total += answer.total;
				serverName ??= answer.server.name;
				for (const tool of answer.tools) {
					if (tools.length >= TOOL_SERVER_MAX_LISTED) break;
					tools.push(listed(tool));
					from.push(index);
				}
			} catch (err) {
				error = toolServerFailureText(err, server.secret !== undefined);
				break;
			}
		}
		// Switched off, removed or asked again meanwhile: this answer is no longer the one wanted.
		if (this.runs.get(id) !== run) return;
		this.revs++;
		if (error !== null) {
			this.entries.set(id, { state: "failed", error, tools: [], from: [], total: 0, serverName: null, rev: this.revs });
			if (!options.again) this.logFailure(`${id}: the tool server could not be asked for its tools: ${error}`);
			this.retryLater(id);
		} else {
			if (options.again) this.deps.log(`${id}: the tool server answers again`);
			this.stopRetry(id);
			this.entries.set(id, { state: "ready", error: null, tools, from, total, serverName, rev: this.revs });
			this.deps.log(`${id}: the tool server listed ${total} tool(s)`);
		}
		this.deps.changed();
	}

	/** Call one tool the entry listed. Never rejects. */
	async call(id: string, tool: unknown, args: unknown): Promise<DesktopToolServerCall> {
		const party = this.deps.party(id);
		if (!party) return { ok: false, error: "That tool server is not installed." };
		if (!party.enabled) return { ok: false, error: "That tool server is switched off." };
		if (!party.grants.includes("director.tools")) return { ok: false, error: NOT_ALLOWED };
		if (this.missingKey(id, party)) return { ok: false, error: NEEDS_KEY };
		const entry = this.entries.get(id);
		if (!entry || entry.state !== "ready") {
			return { ok: false, error: entry?.error ?? "The tool server is not connected. Press Reload in Settings → Plugins." };
		}
		const at = typeof tool === "string" ? entry.tools.findIndex((listedTool) => listedTool.name === tool) : -1;
		if (at < 0) return { ok: false, error: "The tool server did not list a tool of that name." };
		const given = args === undefined || args === null ? {} : args;
		if (typeof given !== "object" || Array.isArray(given)) return { ok: false, error: "A tool's arguments are an object of named values." };
		if (jsonSize(given) > PLUGIN_TOOL_ARGS_MAX_BYTES) return { ok: false, error: "The arguments are too large." };
		if ((this.calling.get(id) ?? 0) >= MAX_CALLS_AT_ONCE) return { ok: false, error: "The tool server is still answering earlier calls. Try again in a moment." };
		const server = party.servers[entry.from[at]];
		this.calling.set(id, (this.calling.get(id) ?? 0) + 1);
		try {
			const { result } = await callToolServerTool(
				this.deps.fetch,
				id,
				server,
				{ name: entry.tools[at].name, arguments: given as Record<string, unknown> },
				this.deps.limits?.callMs ?? TOOL_SERVER_CLIENT_LIMITS.callMs,
			);
			this.note(id, null);
			const omitted = [...result.omitted];
			// A picture or a sound in an answer is not kept here: a model is told there was one.
			if (result.embedded.length) omitted.push(`${result.embedded.length} embedded file(s)`);
			return {
				ok: true,
				result: {
					isError: result.isError,
					text: result.text,
					...(result.structured !== undefined ? { structured: result.structured } : {}),
					links: result.links.map((link) => ({ uri: link.uri, ...(link.name ? { name: link.name } : {}) })),
					truncated: result.truncated || result.embedded.length > 0,
					omitted,
				},
			};
		} catch (err) {
			const error = toolServerFailureText(err, server.secret !== undefined);
			this.note(id, error);
			this.logFailure(`${id}: a call to the tool server failed: ${error}`);
			return { ok: false, error };
		} finally {
			const left = (this.calling.get(id) ?? 1) - 1;
			if (left > 0) this.calling.set(id, left);
			else this.calling.delete(id);
		}
	}

	/** What the last call ran into, shown beside the entry until a call works or the tools are listed again. */
	private note(id: string, error: string | null): void {
		const entry = this.entries.get(id);
		if (!entry || entry.state !== "ready" || entry.error === error) return;
		entry.error = error;
		this.deps.changed();
	}
}
