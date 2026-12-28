/**
 * The Action Editor agent bridge: lets an AI client on this computer (Claude
 * Desktop, Claude Code, Cursor) drive the editor open in the person's browser,
 * with no account and without any server of ours.
 *
 *   AI client  <- MCP over stdio ->  this program  <- 127.0.0.1 ->  the editor tab
 *
 * Options:
 *   --all             list every tool the tab offers (default: the short list;
 *                     the rest stay reachable through editor_call)
 *   --port <n>        listen for the tab on this port
 *   --origin <url>    the editor's address (default https://www.actioneditor.com;
 *                     http://localhost:3000 for a dev server)
 *   --no-open         do not open the pairing link; only show it
 *   --app <url>       pass everything to the Action Editor desktop app at this
 *                     address (shown in the app under Settings → Connect AI apps),
 *                     for an AI client that can only start a command
 *
 * stdout carries the MCP messages, so everything said to a person goes to stderr.
 */

import { PROJECT_HOME } from "../../lib/site/project-home";
import { spawn } from "node:child_process";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AgentBridgeCore } from "../../lib/agent-bridge/bridge-core";
import { startHttpLink } from "../../lib/agent-bridge/node/http-link";
import { createBridgeMcpServer } from "../../lib/agent-bridge/node/mcp-server";
import { AGENT_PAGE_ORIGINS, pairingUrl } from "../../lib/agent-bridge/protocol";

const VERSION = "0.1.3";

interface Options {
	/** The desktop app's own MCP address; everything is passed to it. */
	app: string | null;
	all: boolean;
	port: number | undefined;
	origin: string;
	open: boolean;
}

function parseArgs(argv: readonly string[]): Options {
	const opts: Options = { app: null, all: false, port: undefined, origin: PROJECT_HOME, open: true };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--all") opts.all = true;
		else if (arg === "--no-open") opts.open = false;
		else if (arg === "--app") opts.app = String(argv[++i] ?? "");
		else if (arg === "--port") opts.port = Number(argv[++i]);
		else if (arg === "--origin") opts.origin = String(argv[++i] ?? "").replace(/\/+$/, "");
	}
	if (opts.port !== undefined && (!Number.isInteger(opts.port) || opts.port < 1024 || opts.port > 65535)) {
		throw new Error("--port must be a number from 1024 to 65535.");
	}
	if (!AGENT_PAGE_ORIGINS.includes(opts.origin)) {
		throw new Error(`--origin must be one of: ${AGENT_PAGE_ORIGINS.join(", ")}`);
	}
	return opts;
}

/** The pages the tab line answers: the chosen origin, and the same site under its other name (actioneditor.com and www). */
function bridgeOrigins(origin: string): string[] {
	const local = origin.startsWith("http://localhost");
	return AGENT_PAGE_ORIGINS.filter((o) => o === origin || (!local && !o.startsWith("http://localhost")));
}

/** Hands the link to the system's browser. The link is an argument, never part of a shell line. */
function openInBrowser(url: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const [cmd, args] =
			process.platform === "darwin"
				? ["open", [url]]
				: process.platform === "win32"
					? ["rundll32", ["url.dll,FileProtocolHandler", url]]
					: ["xdg-open", [url]];
		const child = spawn(cmd, args as string[], { stdio: "ignore", detached: true });
		child.once("error", reject);
		child.once("spawn", () => {
			child.unref();
			resolve();
		});
	});
}

/** The app's address: this computer only, or a tunnel the app itself opened. */
function appAddress(raw: string): URL {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new Error("--app needs the address the Action Editor app shows under Settings → Connect AI apps.");
	}
	const local = url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
	const shared = url.protocol === "https:" && url.hostname.endsWith(".trycloudflare.com");
	if (!local && !shared) throw new Error("--app takes the Action Editor app's own address (http://127.0.0.1:…) or the address it shares.");
	return url;
}

/**
 * Stdio on one side, the desktop app's HTTP endpoint on the other: every
 * request is handed over as it is and the app's answer handed back.
 */
async function passToApp(address: URL, log: (line: string) => void): Promise<void> {
	const stdio = new StdioServerTransport();
	const app = new StreamableHTTPClientTransport(address);
	let closing = false;
	const close = async () => {
		if (closing) return;
		closing = true;
		await app.close().catch(() => undefined);
		await stdio.close().catch(() => undefined);
		process.exit(0);
	};
	stdio.onmessage = (message) => {
		void app.send(message).catch((err) => {
			log(`the app did not answer: ${err instanceof Error ? err.message : String(err)}`);
			const id = (message as { id?: unknown }).id;
			if (id === undefined) return;
			void stdio.send({
				jsonrpc: "2.0",
				id: id as string | number,
				error: { code: -32000, message: "The Action Editor app is not answering. Open the app and check that AI apps are switched on under Settings → Connect AI apps." },
			});
		});
	};
	app.onmessage = (message) => void stdio.send(message).catch(() => undefined);
	stdio.onclose = () => void close();
	process.stdin.on("end", () => void close());
	process.on("SIGINT", () => void close());
	process.on("SIGTERM", () => void close());
	await app.start();
	await stdio.start();
	log(`passing to the Action Editor app at ${address.origin}`);
}

async function main(): Promise<void> {
	const opts = parseArgs(process.argv.slice(2));
	const log = (line: string) => process.stderr.write(`[action-editor-bridge] ${line}\n`);
	if (opts.app !== null) {
		await passToApp(appAddress(opts.app), log);
		return;
	}

	let link = "";
	const core = new AgentBridgeCore({
		all: opts.all,
		pairingLink: () => link,
		...(opts.open ? { openLink: openInBrowser } : {}),
	});
	const http = await startHttpLink(core, {
		...(opts.port === undefined ? {} : { port: opts.port, strictPort: true }),
		// The site the link opens and nothing else: a dev server's page on localhost is let in only with --origin naming it.
		origins: bridgeOrigins(opts.origin),
		log,
	});
	link = pairingUrl(opts.origin, http.code);
	log(`pairing link: ${link}`);

	const server = createBridgeMcpServer(core, VERSION);
	const transport = new StdioServerTransport();

	let closing = false;
	const close = async () => {
		if (closing) return;
		closing = true;
		core.shutdown();
		await http.close().catch(() => undefined);
		await server.close().catch(() => undefined);
		process.exit(0);
	};
	transport.onclose = () => void close();
	process.stdin.on("end", () => void close());
	process.on("SIGINT", () => void close());
	process.on("SIGTERM", () => void close());

	await server.connect(transport);
}

main().catch((err) => {
	process.stderr.write(`[action-editor-bridge] ${err instanceof Error ? err.message : String(err)}\n`);
	process.exit(1);
});
