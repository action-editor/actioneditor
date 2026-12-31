/**
 * What the guest editor's tab and the agent bridge say to each other.
 *
 * A guest has no account, so nothing of ours carries an AI client's tool calls
 * to the tab. A small program on the person's own computer does (bridge/, and
 * the desktop app): it speaks MCP to the client and plain HTTP on 127.0.0.1 to
 * the tab. The tab reads calls from one event stream and posts what it has to
 * say back. No message here ever goes to a server of ours.
 *
 * This file imports only pure modules, so the tab, the bridge and the tests all read it.
 */

import { siteOriginFrom } from "../desktop/site-choice";
import { PROJECT_HOME_HOSTS } from "../site/project-home";

/** Where the bridge listens unless told otherwise. */
export const AGENT_BRIDGE_DEFAULT_PORT = 47631;

/** actioneditor.com/#agent=<port>.<token>: the bridge's pairing link. A fragment is never sent to a server. */
export const AGENT_HASH_PREFIX = "#agent=";

/** A dev server of this repository. */
const DEV_ORIGIN = "http://localhost:3000";

/** Pages the bridge answers. Anything else is refused before the token is looked at. */
export const AGENT_PAGE_ORIGINS: readonly string[] = [...PROJECT_HOME_HOSTS.map((host) => `https://${host}`).reverse(), DEV_ORIGIN];

/**
 * The pages a bridge answers for the site a person named with --origin: that site, whose address the
 * pairing link opens, and the same site with or without `www.`, where it may send its visitors on.
 * Null for an address that is neither a site over https nor the dev server.
 */
export function agentPageOrigins(site: string): readonly string[] | null {
	if (site === DEV_ORIGIN) return [DEV_ORIGIN];
	const origin = siteOriginFrom(site);
	if (!origin) return null;
	return [origin, origin.startsWith("https://www.") ? origin.replace("https://www.", "https://") : origin.replace("https://", "https://www.")];
}

/**
 * Tools that make the tab read an address the caller names. An agent that has
 * read a page or a feed can be told by it to fetch another, so these are left
 * out for an agent unless the person switches them on.
 */
export const AGENT_NETWORK_TOOLS: ReadonlySet<string> = new Set(["source_add_rss_feed", "source_add_website"]);

/** The argument an agent adds to a call after the person said yes to a download. Never passed to the tool. */
export const ALLOW_DOWNLOAD_ARG = "allowDownload";

export interface AgentTool {
	name: string;
	description: string;
	inputSchema: { type?: string; properties?: Record<string, unknown>; required?: string[] };
	/** In the short list an agent gets by default. */
	core: boolean;
}

/** A model that is not on this computer, as the person is asked about it. */
export interface DownloadQuestion {
	/** One per model and source: "wllama:qwen3.5-4b". */
	key: string;
	label: string;
	purpose: string | null;
	downloadBytes: number | null;
	memoryBytes: number | null;
	/** The whole question in words, for an AI to put to the person. */
	text: string;
}

export type BridgeToTab =
	| { type: "call"; id: string; tool: string; args: Record<string, unknown>; allowDownload?: string }
	/** The person's answer to a download question, given through the AI client. */
	| { type: "answer"; id: string; askId: number; yes: boolean }
	| { type: "cancel"; id: string }
	| { type: "bye"; reason: string };

export type TabToBridge =
	| { type: "hello"; tools: AgentTool[]; project: string | null }
	| { type: "tools"; tools: AgentTool[] }
	| { type: "progress"; id: string; message?: string; progress?: number }
	| { type: "ask"; id: string; askId: number; question: DownloadQuestion }
	| {
			type: "result";
			id: string;
			ok: boolean;
			result?: unknown;
			error?: string;
			/** Set when the call stopped because a model was not downloaded. */
			download?: DownloadQuestion & { declined: boolean };
	  };

export interface PairingCode {
	port: number;
	token: string;
}

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{16,128}$/;

export function formatPairingCode(code: PairingCode): string {
	return `${code.port}.${code.token}`;
}

/** A pairing code as pasted, or the whole pairing link, or a location hash. */
export function parsePairingCode(text: string | null | undefined): PairingCode | null {
	if (!text) return null;
	let code = text.trim();
	const at = code.indexOf(AGENT_HASH_PREFIX);
	if (at !== -1) code = code.slice(at + AGENT_HASH_PREFIX.length);
	const dot = code.indexOf(".");
	if (dot <= 0) return null;
	const portText = code.slice(0, dot);
	const token = code.slice(dot + 1);
	if (!/^\d{2,5}$/.test(portText)) return null;
	const port = Number(portText);
	if (port < 1024 || port > 65535) return null;
	if (!TOKEN_SHAPE.test(token)) return null;
	return { port, token };
}

/** The pairing link for a page origin. Localhost needs the query that opens the guest editor outside production. */
export function pairingUrl(origin: string, code: PairingCode): string {
	const path = origin.startsWith("http://localhost") ? "/guest?site=action-editor" : "/";
	return `${origin}${path}${AGENT_HASH_PREFIX}${formatPairingCode(code)}`;
}

/**
 * Runs in the HTML of a homepage without the live editor: a pairing link opens
 * `/#agent=…` (published bridges and editor machines do), and the part after #
 * never reaches the server, so the page itself sends it on to the editor.
 */
export const AGENT_LINK_FORWARD_SCRIPT = `(function(){function f(){if(location.pathname==="/"&&location.hash.indexOf("${AGENT_HASH_PREFIX}")===0)location.replace("/guest"+location.search+location.hash)}f();addEventListener("hashchange",f)})()`;

export function bridgeBaseUrl(port: number): string {
	return `http://127.0.0.1:${port}`;
}

export type RequestRefusal = "origin" | "host" | "token";

/**
 * Whether the bridge answers a request from a page. `Origin` stops other
 * sites, `Host` stops a name an attacker points at 127.0.0.1, and the token
 * stops every other program on the computer, which can forge both headers.
 */
export function refuseBridgeRequest(
	req: { origin: string | undefined; host: string | undefined; token: string | null },
	expect: { port: number; token: string; origins: readonly string[] },
): RequestRefusal | null {
	if (!req.origin || !expect.origins.includes(req.origin)) return "origin";
	if (req.host !== `127.0.0.1:${expect.port}`) return "host";
	if (!req.token || !sameText(req.token, expect.token)) return "token";
	return null;
}

/** Compares every character whatever the first difference, so the time taken says nothing of the token. */
export function sameText(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

export function bearerToken(header: string | undefined): string | null {
	if (!header) return null;
	const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
	return match ? match[1] : null;
}

/** One `data:` event of the stream the tab reads. */
export function encodeEvent(message: BridgeToTab): string {
	return `data: ${JSON.stringify(message)}\n\n`;
}

/**
 * Reads events out of the stream as it arrives. Feed it each chunk of text; it
 * gives back the whole messages and keeps a part-read one for the next chunk.
 * Comment lines (the bridge's keep-alive) are dropped.
 */
export function createEventReader(): (chunk: string) => BridgeToTab[] {
	let buffer = "";
	return (chunk) => {
		buffer += chunk.replace(/\r\n/g, "\n");
		const out: BridgeToTab[] = [];
		for (;;) {
			const end = buffer.indexOf("\n\n");
			if (end === -1) break;
			const block = buffer.slice(0, end);
			buffer = buffer.slice(end + 2);
			const data = block
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).trimStart())
				.join("\n");
			if (!data) continue;
			try {
				const message = JSON.parse(data) as BridgeToTab;
				if (message && typeof message === "object" && typeof message.type === "string") out.push(message);
			} catch {
				// Not ours.
			}
		}
		return out;
	};
}

/** What the AI client is told when a call stopped at a download nobody has agreed to. */
export function needsDownloadResult(
	tool: string,
	args: Record<string, unknown>,
	question: DownloadQuestion,
): { status: "needs_permission"; askUser: string; retry: { tool: string; args: Record<string, unknown> }; note: string } {
	return {
		status: "needs_permission",
		askUser: question.text,
		retry: { tool, args: { ...args, [ALLOW_DOWNLOAD_ARG]: question.key } },
		note: "Nothing was downloaded. Put askUser to the person. On a yes, call retry.tool with retry.args. On a no, do not retry.",
	};
}
