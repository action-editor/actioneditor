/**
 * The agent bridge for a guest's tab (lib/agent-bridge): the pairing code, who
 * the bridge answers, the call and its result, one call at a time, the download
 * question passed to the AI, and that nothing here talks to a server of ours.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { AgentBridgeCore, CALL_TOOL, CONNECT_TOOL, type TabLine, toToolResult } from "../lib/agent-bridge/bridge-core";
import { _resetAgentLinkForTests, agentLinkState, connectAgentBridge, disconnectAgentBridge } from "../lib/agent-bridge/local-link";
import { startHttpLink } from "../lib/agent-bridge/node/http-link";
import {
	AGENT_NETWORK_TOOLS,
	AGENT_PAGE_ORIGINS,
	agentPageOrigins,
	type AgentTool,
	type BridgeToTab,
	createEventReader,
	type DownloadQuestion,
	encodeEvent,
	formatPairingCode,
	pairingUrl,
	parsePairingCode,
	refuseBridgeRequest,
} from "../lib/agent-bridge/protocol";
import { type ModelContextLike, modelContextOf, registerWebMcpTools } from "../lib/agent-bridge/web-mcp";
import { agentToolRefusal, type AgentToolOutcome, DEFAULT_AGENT_TOOL_SETTINGS, DIRECTOR_CHAT_DESCRIPTOR, DIRECTOR_CHAT_TOOL, inlineBlobImages, MAX_INLINE_IMAGE_BYTES, runGuestAgentTool } from "../lib/agent-bridge/run-tool";

const ROOT = path.resolve(import.meta.dirname, "..");
const src = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const TOKEN = "t".repeat(32);
const ORIGIN = "https://www.actioneditor.com";

const TOOLS: AgentTool[] = [
	{ name: "editor_state", description: "The open project.", inputSchema: { type: "object", properties: {} }, core: true },
	{ name: "editor_add_text", description: "Add a title.", inputSchema: { type: "object", properties: { text: { type: "string" } } }, core: true },
	{ name: "editor_set_mask", description: "Mask a clip.", inputSchema: { type: "object", properties: {} }, core: false },
];

const QUESTION: DownloadQuestion = {
	key: "wllama:qwen3.5-4b",
	label: "Qwen 3.5 4B",
	purpose: "It writes clip ideas.",
	downloadBytes: 2_700_000_000,
	memoryBytes: 3_700_000_000,
	text: "Download Qwen 3.5 4B? It writes clip ideas. It is about 2.5 GB to download.",
};

function fakeTab(core: AgentBridgeCore, tools: AgentTool[] = TOOLS): { line: TabLine; sent: BridgeToTab[]; closed: () => boolean } {
	const sent: BridgeToTab[] = [];
	let closed = false;
	const line: TabLine = {
		send: (m) => void sent.push(m),
		close: () => {
			closed = true;
		},
	};
	core.attachTab(line);
	core.tabMessage(line, { type: "hello", tools, project: "My video" });
	return { line, sent, closed: () => closed };
}

const body = (r: { content: Array<{ type: string; text?: string }> }) => JSON.parse(r.content[0].text ?? "null");

test("a pairing code survives the link and is refused when it is not one", () => {
	const code = { port: 47631, token: TOKEN };
	assert.deepEqual(parsePairingCode(formatPairingCode(code)), code);
	assert.deepEqual(parsePairingCode(pairingUrl(ORIGIN, code)), code);
	assert.equal(pairingUrl(ORIGIN, code), `${ORIGIN}/#agent=47631.${TOKEN}`);
	// Outside production the guest editor opens only with this query.
	assert.equal(pairingUrl("http://localhost:3000", code), `http://localhost:3000/guest?site=action-editor#agent=47631.${TOKEN}`);
	for (const bad of ["", "#about", "47631", `80.${TOKEN}`, `99999.${TOKEN}`, "47631.short", `47631.${TOKEN}/../x`, `abc.${TOKEN}`]) {
		assert.equal(parsePairingCode(bad), null, bad);
	}
});

test("the bridge answers only an Action Editor page that names 127.0.0.1 and carries this run's token", () => {
	const expect = { port: 47631, token: TOKEN, origins: AGENT_PAGE_ORIGINS };
	const good = { origin: ORIGIN, host: "127.0.0.1:47631", token: TOKEN };
	assert.equal(refuseBridgeRequest(good, expect), null);
	assert.equal(refuseBridgeRequest({ ...good, origin: "https://evil.example" }, expect), "origin");
	assert.equal(refuseBridgeRequest({ ...good, origin: undefined }, expect), "origin");
	// A name an attacker points at 127.0.0.1.
	assert.equal(refuseBridgeRequest({ ...good, host: "rebind.evil.example:47631" }, expect), "host");
	assert.equal(refuseBridgeRequest({ ...good, host: "localhost:47631" }, expect), "host");
	assert.equal(refuseBridgeRequest({ ...good, token: "x".repeat(32) }, expect), "token");
	assert.equal(refuseBridgeRequest({ ...good, token: null }, expect), "token");
});

test("--origin names any site over https, with and without www, or the dev server, and nothing else", () => {
	assert.deepEqual(agentPageOrigins(ORIGIN), [ORIGIN, "https://actioneditor.com"]);
	assert.deepEqual(agentPageOrigins("https://actioneditor.com"), ["https://actioneditor.com", ORIGIN]);
	assert.deepEqual(agentPageOrigins("https://video.example.com"), ["https://video.example.com", "https://www.video.example.com"]);
	// As a person may type it.
	assert.deepEqual(agentPageOrigins("Video.Example.com/guest"), ["https://video.example.com", "https://www.video.example.com"]);
	assert.deepEqual(agentPageOrigins("https://video.example.com:8443"), ["https://video.example.com:8443", "https://www.video.example.com:8443"]);
	assert.deepEqual(agentPageOrigins("http://localhost:3000"), ["http://localhost:3000"]);
	for (const bad of ["", "http://video.example.com", "http://localhost:4000", "http://localhost:3000.evil.example", "https://localhost", "https://me:pw@video.example.com", "file:///etc", "video example"]) {
		assert.equal(agentPageOrigins(bad), null, bad);
	}
});

test("the program started for a site of its own opens that site and answers no page of another", async () => {
	const { spawn } = await import("node:child_process");
	const start = (...args: string[]) => spawn(path.join(ROOT, "node_modules/.bin/tsx"), [path.join(ROOT, "bridge/src/main.ts"), "--no-open", ...args], { stdio: ["pipe", "ignore", "pipe"] });
	const said = (child: ReturnType<typeof start>, what: RegExp) =>
		new Promise<RegExpExecArray>((resolve, reject) => {
			let text = "";
			child.stderr?.on("data", (chunk: Buffer) => {
				text += chunk;
				const found = what.exec(text);
				if (found) resolve(found);
			});
			child.once("exit", (code) => reject(new Error(`ended with ${code}: ${text}`)));
		});
	const bridge = start("--origin", "https://video.example.com");
	try {
		const [, site, port, token] = await said(bridge, /pairing link: (.+)\/#agent=(\d+)\.(\S+)\n/);
		assert.equal(site, "https://video.example.com");
		const ask = async (origin: string) => {
			const stop = new AbortController();
			const res = await fetch(`http://127.0.0.1:${port}/events`, { headers: { authorization: `Bearer ${token}`, origin }, signal: stop.signal });
			stop.abort();
			return res.status;
		};
		assert.deepEqual(await Promise.all(["https://video.example.com", "https://www.video.example.com"].map(ask)), [200, 200]);
		assert.deepEqual(await Promise.all([ORIGIN, "http://localhost:3000", "https://evil.example"].map(ask)), [403, 403, 403]);
	} finally {
		bridge.removeAllListeners("exit");
		bridge.kill();
	}
	const refused = start("--origin", "http://video.example.com");
	await said(refused, /--origin must be the https address of an Action Editor site/);
});

test("the event reader gives whole messages from a stream cut anywhere", () => {
	const read = createEventReader();
	const a: BridgeToTab = { type: "call", id: "c1", tool: "editor_state", args: {} };
	const b: BridgeToTab = { type: "cancel", id: "c1" };
	const stream = `: connected\n\n${encodeEvent(a)}: ping\n\n${encodeEvent(b)}`;
	const out: BridgeToTab[] = [];
	for (let i = 0; i < stream.length; i += 7) out.push(...read(stream.slice(i, i + 7)));
	assert.deepEqual(out, [a, b]);
});

test("before a tab is paired only connect and call are listed, and a tool call says to connect", async () => {
	const core = new AgentBridgeCore({ pairingLink: () => "https://www.actioneditor.com/#agent=1.x" });
	assert.deepEqual(core.listTools().map((t) => t.name), [CONNECT_TOOL, CALL_TOOL]);
	const r = await core.callTool("editor_state", {});
	assert.equal(r.isError, true);
	assert.match(r.content[0].type === "text" ? r.content[0].text : "", /Call editor_connect first/);
});

test("editor_connect opens the link once, waits for the tab, and names the tools", async () => {
	const opened: string[] = [];
	let changes = 0;
	const core = new AgentBridgeCore({ pairingLink: () => "LINK", openLink: (url) => void opened.push(url), connectWaitMs: 2000 });
	core.onToolsChanged(() => changes++);
	const waiting = core.callTool(CONNECT_TOOL, {});
	await new Promise((r) => setTimeout(r, 10));
	fakeTab(core);
	const r = body(await waiting);
	assert.deepEqual(opened, ["LINK"]);
	assert.equal(r.connected, true);
	assert.equal(r.project, "My video");
	assert.deepEqual(r.tools, ["editor_state", "editor_add_text", "editor_set_mask"]);
	// The short list is what the client is shown; the rest go through editor_call.
	assert.deepEqual(r.onlyThroughEditorCall, ["editor_set_mask"]);
	assert.deepEqual(core.listTools().map((t) => t.name), [CONNECT_TOOL, CALL_TOOL, "editor_state", "editor_add_text"]);
	assert.ok(changes >= 1, "the client is told its tool list changed");
});

test("editor_connect that nobody answers hands the link to the person", async () => {
	const core = new AgentBridgeCore({ pairingLink: () => "LINK", connectWaitMs: 20 });
	const r = body(await core.callTool(CONNECT_TOOL, {}));
	assert.equal(r.connected, false);
	assert.equal(r.link, "LINK");
	assert.match(r.askUser, /press Allow/);
});

test("--all lists every tool the tab offers", () => {
	const core = new AgentBridgeCore({ all: true, pairingLink: () => "LINK" });
	fakeTab(core);
	assert.deepEqual(core.listTools().map((t) => t.name), [CONNECT_TOOL, CALL_TOOL, "editor_state", "editor_add_text", "editor_set_mask"]);
});

test("a call reaches the tab and its result comes back; editor_call reaches a tool that is not listed", async () => {
	const core = new AgentBridgeCore({ pairingLink: () => "LINK" });
	const tab = fakeTab(core);
	const progress: string[] = [];
	const call = core.callTool("editor_add_text", { text: "Hello" }, { onProgress: (p) => void progress.push(p.message ?? "") });
	const sent = tab.sent.at(-1);
	assert.deepEqual(sent, { type: "call", id: "c1", tool: "editor_add_text", args: { text: "Hello" } });
	core.tabMessage(tab.line, { type: "progress", id: "c1", message: "Adding" });
	core.tabMessage(tab.line, { type: "result", id: "c1", ok: true, result: { clipId: "clip_1" } });
	const r = await call;
	assert.deepEqual(body(r), { clipId: "clip_1" });
	assert.deepEqual(r.structuredContent, { clipId: "clip_1" });
	assert.deepEqual(progress, ["Adding"]);

	const through = core.callTool(CALL_TOOL, { tool: "editor_set_mask", args: { clipId: "clip_1" } });
	assert.deepEqual(tab.sent.at(-1), { type: "call", id: "c2", tool: "editor_set_mask", args: { clipId: "clip_1" } });
	core.tabMessage(tab.line, { type: "result", id: "c2", ok: true, result: { ok: true } });
	assert.deepEqual(body(await through), { ok: true });

	const schema = body(await core.callTool(CALL_TOOL, { tool: "editor_set_mask", schema: true }));
	assert.equal(schema.name, "editor_set_mask");

	// A name that is not a tool's shape is refused here; one that is goes to
	// the tab, which refuses it itself and says why (an account, a switch).
	const unknown = await core.callTool("Delete Everything!", {});
	assert.equal(unknown.isError, true);
	assert.equal(tab.sent.length, 2);
	const account = core.callTool("source_transcribe", {});
	assert.deepEqual(tab.sent.at(-1), { type: "call", id: "c3", tool: "source_transcribe", args: {} });
	core.tabMessage(tab.line, { type: "result", id: "c3", ok: false, error: "source_transcribe needs a free account: it runs on our servers." });
	assert.match(JSON.stringify(await account), /needs a free account/);
});

test("a failed call is an error, and a tab that closes ends the calls it was running", async () => {
	const core = new AgentBridgeCore({ pairingLink: () => "LINK" });
	const tab = fakeTab(core);
	const failed = core.callTool("editor_state", {});
	core.tabMessage(tab.line, { type: "result", id: "c1", ok: false, error: "source_transcribe needs a free account: it runs on our servers." });
	const r = await failed;
	assert.equal(r.isError, true);
	assert.match(r.content[0].type === "text" ? r.content[0].text : "", /needs a free account/);

	const hanging = core.callTool("editor_state", {});
	core.detachTab(tab.line);
	assert.match(JSON.stringify(await hanging), /tab closed or was disconnected/);
	assert.equal(core.isPaired(), false);
	assert.deepEqual(core.listTools().map((t) => t.name), [CONNECT_TOOL, CALL_TOOL]);
});

test("a second tab takes over and the first is told", () => {
	const core = new AgentBridgeCore({ pairingLink: () => "LINK" });
	const first = fakeTab(core);
	const second = fakeTab(core);
	assert.equal(first.sent.at(-1)?.type, "bye");
	assert.equal(first.closed(), true);
	// A late message from the old tab is ignored.
	core.tabMessage(first.line, { type: "tools", tools: [] });
	assert.equal(core.isPaired(), true);
	assert.equal(second.closed(), false);
});

test("cancelling a call tells the tab", async () => {
	const core = new AgentBridgeCore({ pairingLink: () => "LINK" });
	const tab = fakeTab(core);
	const stop = new AbortController();
	const call = core.callTool("editor_state", {}, { signal: stop.signal });
	stop.abort();
	assert.deepEqual(tab.sent.at(-1), { type: "cancel", id: "c1" });
	core.tabMessage(tab.line, { type: "result", id: "c1", ok: false, error: "editor_state was stopped." });
	assert.equal((await call).isError, true);
});

test("a download question goes to the AI when the client cannot ask: nothing downloads, and the retry carries the yes", async () => {
	const core = new AgentBridgeCore({ pairingLink: () => "LINK" });
	const tab = fakeTab(core);
	const call = core.callTool("editor_add_text", { text: "Hi" });
	core.tabMessage(tab.line, { type: "ask", id: "c1", askId: 7, question: QUESTION });
	await new Promise((r) => setTimeout(r, 0));
	// The question in the tab is closed with a no; the AI asks instead.
	assert.deepEqual(tab.sent.at(-1), { type: "answer", id: "c1", askId: 7, yes: false });
	core.tabMessage(tab.line, { type: "result", id: "c1", ok: false, error: "x", download: { ...QUESTION, declined: true } });
	const r = await call;
	assert.notEqual(r.isError, true);
	const b = body(r);
	assert.equal(b.status, "needs_permission");
	assert.equal(b.askUser, QUESTION.text);
	assert.deepEqual(b.retry, { tool: "editor_add_text", args: { text: "Hi", allowDownload: QUESTION.key } });

	// The retry: the yes travels beside the arguments, never inside them.
	void core.callTool(b.retry.tool, b.retry.args);
	assert.deepEqual(tab.sent.at(-1), { type: "call", id: "c2", tool: "editor_add_text", args: { text: "Hi" }, allowDownload: QUESTION.key });
	// And through editor_call.
	void core.callTool(CALL_TOOL, { tool: "editor_add_text", args: b.retry.args });
	assert.deepEqual(tab.sent.at(-1), { type: "call", id: "c3", tool: "editor_add_text", args: { text: "Hi" }, allowDownload: QUESTION.key });
});

test("a client that can ask shows the question itself: yes downloads, no ends the call for good", async () => {
	const core = new AgentBridgeCore({ pairingLink: () => "LINK" });
	const tab = fakeTab(core);
	const asked: string[] = [];
	const yes = core.callTool("editor_state", {}, {
		elicit: async (q) => {
			asked.push(q.label);
			return true;
		},
	});
	core.tabMessage(tab.line, { type: "ask", id: "c1", askId: 3, question: QUESTION });
	await new Promise((r) => setTimeout(r, 0));
	assert.deepEqual(asked, ["Qwen 3.5 4B"]);
	assert.deepEqual(tab.sent.at(-1), { type: "answer", id: "c1", askId: 3, yes: true });
	core.tabMessage(tab.line, { type: "result", id: "c1", ok: true, result: { ok: true } });
	assert.deepEqual(body(await yes), { ok: true });

	const no = core.callTool("editor_state", {}, { elicit: async () => false });
	core.tabMessage(tab.line, { type: "ask", id: "c2", askId: 4, question: QUESTION });
	await new Promise((r) => setTimeout(r, 0));
	assert.deepEqual(tab.sent.at(-1), { type: "answer", id: "c2", askId: 4, yes: false });
	core.tabMessage(tab.line, { type: "result", id: "c2", ok: false, error: "x", download: { ...QUESTION, declined: true } });
	const r = await no;
	assert.equal(r.isError, true);
	assert.match(JSON.stringify(r), /the person chose not to/);
	assert.doesNotMatch(JSON.stringify(r), /needs_permission/, "a no is not offered again");

	// A client whose question failed falls back to the AI asking.
	const fell = core.callTool("editor_state", {}, { elicit: async () => null });
	core.tabMessage(tab.line, { type: "ask", id: "c3", askId: 5, question: QUESTION });
	await new Promise((r) => setTimeout(r, 0));
	core.tabMessage(tab.line, { type: "result", id: "c3", ok: false, error: "x", download: { ...QUESTION, declined: true } });
	assert.equal(body(await fell).status, "needs_permission");
});

test("a no given in the editor itself is final too", async () => {
	const core = new AgentBridgeCore({ pairingLink: () => "LINK" });
	const tab = fakeTab(core);
	const call = core.callTool("editor_state", {});
	core.tabMessage(tab.line, { type: "result", id: "c1", ok: false, error: "x", download: { ...QUESTION, declined: true } });
	const r = await call;
	assert.equal(r.isError, true);
	assert.match(JSON.stringify(r), /chose not to, in the editor/);
});

test("a picture in a result is attached as a picture and leaves the text small", () => {
	const png = `data:image/png;base64,${"A".repeat(200)}`;
	const r = toToolResult({ width: 1080, image: png, note: "frame at 2 s" });
	assert.equal(r.content.length, 2);
	assert.deepEqual(r.content[1], { type: "image", mimeType: "image/png", data: "A".repeat(200) });
	assert.deepEqual(body(r), { width: 1080, image: "(attached as an image)", note: "frame at 2 s" });
	assert.deepEqual(toToolResult("plain").content, [{ type: "text", text: "plain" }]);
});

test("a still the tab rendered leaves the tab as the picture; a video stays in the tab and the result says so", async () => {
	const blobs: Record<string, Blob> = {
		"blob:still": new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/jpeg" }),
		"blob:video": new Blob([new Uint8Array(8)], { type: "video/mp4" }),
		"blob:huge": new Blob([new Uint8Array(MAX_INLINE_IMAGE_BYTES + 1)], { type: "image/png" }),
	};
	const read = async (url: string) => blobs[url];
	const still = (await inlineBlobImages({ ok: true, imageUrl: "blob:still", time: 1 }, read)) as Record<string, unknown>;
	assert.equal(still.imageUrl, "data:image/jpeg;base64,AQIDBA==");
	assert.equal(still.inTheEditor, undefined);
	// The bridge then attaches it as an image.
	assert.equal(toToolResult({ ...still, imageUrl: `data:image/jpeg;base64,${"A".repeat(80)}` }).content[1]?.type, "image");
	const video = (await inlineBlobImages({ url: "blob:video" }, read)) as Record<string, unknown>;
	assert.equal(video.url, "blob:video");
	assert.match(String(video.inTheEditor), /held in the person's browser tab/);
	assert.equal(((await inlineBlobImages({ imageUrl: "blob:huge" }, read)) as Record<string, unknown>).imageUrl, "blob:huge");
	assert.equal(await inlineBlobImages("text", read), "text");
});

test("agent calls in a tab run one at a time, in order, and one that throws does not stop the next", async () => {
	const log: string[] = [];
	const run = async (tool: string): Promise<AgentToolOutcome> => {
		log.push(`start ${tool}`);
		await new Promise((r) => setTimeout(r, tool === "a" ? 30 : 1));
		if (tool === "b") throw new Error("boom");
		log.push(`end ${tool}`);
		return { ok: true, result: tool };
	};
	const hooks = { settings: DEFAULT_AGENT_TOOL_SETTINGS };
	const [a, b, c] = await Promise.all([
		runGuestAgentTool("a", {}, hooks, run),
		runGuestAgentTool("b", {}, hooks, run),
		runGuestAgentTool("c", {}, hooks, run),
	]);
	assert.deepEqual(log, ["start a", "end a", "start b", "start c", "end c"]);
	assert.deepEqual(a, { ok: true, result: "a" });
	assert.deepEqual(b, { ok: false, error: "boom" });
	assert.deepEqual(c, { ok: true, result: "c" });
});

test("tools that read an address the agent names are off until the person switches them on", () => {
	assert.deepEqual([...AGENT_NETWORK_TOOLS].sort(), ["source_add_rss_feed", "source_add_website"]);
	assert.match(agentToolRefusal("source_add_rss_feed", DEFAULT_AGENT_TOOL_SETTINGS) ?? "", /switched off for AI agents/);
	assert.equal(agentToolRefusal("source_add_rss_feed", { ...DEFAULT_AGENT_TOOL_SETTINGS, network: true }), null);
	assert.equal(agentToolRefusal("editor_state", DEFAULT_AGENT_TOOL_SETTINGS), null);
});

test("the tab and the bridge talk over 127.0.0.1: pairing, a call, its result, and every wrong caller refused", async () => {
	const core = new AgentBridgeCore({ pairingLink: () => "LINK" });
	const refused: string[] = [];
	const link = await startHttpLink(core, { port: 0, log: (l) => void (l.startsWith("refused") && refused.push(l)) });
	const base = `http://127.0.0.1:${link.code.port}`;
	// Node sends no Origin of its own; the page's is put on as a browser would.
	const asPage = (origin: string): typeof fetch =>
		((url: string, init: RequestInit = {}) => fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), origin } })) as typeof fetch;
	try {
		const auth = { authorization: `Bearer ${link.code.token}`, origin: ORIGIN };
		assert.equal((await fetch(`${base}/events`, { headers: { ...auth, origin: "https://evil.example" } })).status, 403);
		assert.equal((await fetch(`${base}/events`, { headers: { ...auth, authorization: `Bearer ${"x".repeat(32)}` } })).status, 403);
		assert.equal((await fetch(`${base}/events`, { headers: { origin: ORIGIN } })).status, 403);
		assert.equal((await fetch(`http://localhost:${link.code.port}/events`, { headers: auth })).status, 403, "a Host that is not 127.0.0.1");
		assert.equal((await fetch(`${base}/message`, { method: "POST", headers: auth, body: "{}" })).status, 409, "no tab yet");
		assert.equal(refused.length, 4);
		const preflight = await fetch(`${base}/events`, { method: "OPTIONS", headers: { origin: ORIGIN } });
		assert.equal(preflight.status, 204);
		assert.equal(preflight.headers.get("access-control-allow-origin"), ORIGIN);
		assert.equal(preflight.headers.get("access-control-allow-private-network"), "true");
		assert.equal((await fetch(`${base}/events`, { method: "OPTIONS", headers: { origin: "https://evil.example" } })).status, 403);

		_resetAgentLinkForTests();
		const ran: Array<{ tool: string; args: unknown; allow?: string }> = [];
		const done = connectAgentBridge(link.code, {
			fetch: asPage(ORIGIN),
			catalog: async () => TOOLS,
			projectName: () => "My video",
			answer: () => {},
			runTool: async (tool, args, hooks) => {
				ran.push({ tool, args, ...(hooks.allowDownload ? { allow: hooks.allowDownload } : {}) });
				hooks.onProgress?.({ message: "Working" });
				return tool === "editor_set_mask" ? { ok: false, error: "No such clip." } : { ok: true, result: { text: (args as { text?: string }).text ?? null } };
			},
		});
		const connected = body(await core.callTool(CONNECT_TOOL, {}));
		assert.equal(connected.connected, true);
		// The bridge has the tab's hello a moment before the tab hears that it arrived.
		for (let i = 0; i < 50 && agentLinkState().status !== "connected"; i++) await new Promise((r) => setTimeout(r, 5));
		assert.equal(agentLinkState().status, "connected");

		const progress: string[] = [];
		const ok = await core.callTool("editor_add_text", { text: "Hello", allowDownload: "wllama:x" }, { onProgress: (p) => void progress.push(p.message ?? "") });
		assert.deepEqual(body(ok), { text: "Hello" });
		assert.deepEqual(ran[0], { tool: "editor_add_text", args: { text: "Hello" }, allow: "wllama:x" });
		assert.deepEqual(progress, ["Working"]);
		const bad = await core.callTool(CALL_TOOL, { tool: "editor_set_mask" });
		assert.equal(bad.isError, true);
		assert.match(JSON.stringify(bad), /No such clip/);
		assert.equal(agentLinkState().callsDone, 2);

		disconnectAgentBridge();
		await done;
		await new Promise((r) => setTimeout(r, 50));
		assert.equal(core.isPaired(), false, "the bridge sees the tab leave");
		assert.equal(agentLinkState().status, "ended");
	} finally {
		_resetAgentLinkForTests();
		await link.close();
	}
});

test("a browser with its own tool registry is offered the short list; one without gets nothing", async () => {
	assert.equal(modelContextOf({ document: {}, navigator: {} }), null);
	const onDocument = { registerTool: () => {} };
	assert.equal(modelContextOf({ document: { modelContext: onDocument }, navigator: {} }), onDocument);
	assert.equal(modelContextOf({ document: {}, navigator: { modelContext: onDocument } }), onDocument, "the older place");
	// The form Chrome means to give every site. The trial's is taken where both are there.
	const given: unknown[] = [];
	const toolManager = { registerTool: (tool: unknown) => given.push(tool) };
	assert.equal(modelContextOf({ document: { modelContext: onDocument }, toolManager }), onDocument);
	const execute = async () => "done";
	const { signal } = new AbortController();
	modelContextOf({ document: {}, toolManager })?.registerTool({ name: "editor_state", description: "What is open.", inputSchema: { type: "object" }, execute }, { signal });
	assert.deepEqual(given, [
		{ name: "editor_state", execute, signal, naturalLanguageProperties: { description: "What is open.", inputSchema: { type: "object" }, outputSchema: { type: "string" } } },
	]);
	const here = new AbortController();
	assert.equal(await registerWebMcpTools(() => DEFAULT_AGENT_TOOL_SETTINGS, here.signal, { context: null, catalog: async () => TOOLS }), 0);

	type Registered = Parameters<ModelContextLike["registerTool"]>[0];
	const registered: Array<{ tool: Registered; signal?: AbortSignal }> = [];
	const context: ModelContextLike = {
		registerTool: (tool, options) => {
			if (tool.name === "editor_add_text") throw new Error("the browser will not take this one");
			registered.push({ tool, ...(options?.signal ? { signal: options.signal } : {}) });
		},
	};
	const ran: Array<{ tool: string; aiMayApprove: boolean }> = [];
	const count = await registerWebMcpTools(() => DEFAULT_AGENT_TOOL_SETTINGS, here.signal, {
		context,
		catalog: async () => TOOLS,
		runTool: async (tool, _args, hooks) => {
			ran.push({ tool, aiMayApprove: hooks.settings.aiMayApprove });
			return tool === "editor_state" ? { ok: true, result: { name: "My video", frame: "data:image/png;base64,AAAA" } } : { ok: false, error: "No." };
		},
	});
	// Only the short list, and one the browser refused does not stop the rest.
	assert.equal(count, 1);
	assert.deepEqual(registered.map((r) => r.tool.name), ["editor_state"]);
	assert.equal(registered[0].tool.inputSchema.type, "object");
	assert.equal(await registered[0].tool.execute({}), '{"name":"My video","frame":"(a picture; it is on screen in the editor)"}');
	// The download question stays in the tab for an agent that shares the person's screen.
	assert.deepEqual(ran, [{ tool: "editor_state", aiMayApprove: false }]);
	assert.equal(registered[0].signal?.aborted, false);
	here.abort();
	assert.equal(registered[0].signal?.aborted, true, "switching it off takes the tools away");
	assert.doesNotMatch(src("lib/agent-bridge/web-mcp.ts"), /fetch\(|["'`]\/api\//);
});

test("the browser's tool registry: a list that comes right after the last one is whole, an answer says why, and a description is short", async () => {
	type Registered = Parameters<ModelContextLike["registerTool"]>[0];
	// As Chrome 159 has it: a name is there once, and goes with its signal.
	const there = new Map<string, Registered>();
	let late = 0;
	const context: ModelContextLike = {
		registerTool: async (tool, options) => {
			if (options?.signal?.aborted) late += 1;
			options?.signal?.throwIfAborted();
			if (there.has(tool.name)) throw new DOMException("Duplicate tool name", "InvalidStateError");
			there.set(tool.name, tool);
			options?.signal?.addEventListener("abort", () => there.delete(tool.name));
			await new Promise((r) => setTimeout(r, 1));
		},
	};
	const names = ["editor_state", "editor_add_text", "editor_set_text", "editor_begin"];
	const long = `Say what it does. ${"Then a rule that is about one hundred characters long, so that only the first few of these fit in it. ".repeat(9)}`.trim();
	const catalog = async () => names.map((name) => ({ name, description: long, inputSchema: { type: "object" }, core: true }));
	const start = (until: AbortSignal) => registerWebMcpTools(() => DEFAULT_AGENT_TOOL_SETTINGS, until, { context, catalog, runTool: async () => ({ ok: false, error: "No clip has that id." }) });
	const [first, second] = [new AbortController(), new AbortController()];
	const before = start(first.signal);
	while (there.size < 2) await new Promise((r) => setTimeout(r, 1));
	first.abort();
	assert.equal(await start(second.signal), names.length);
	await before;
	assert.deepEqual([...there.keys()], names);
	assert.equal(late, 0, "nothing more of a list is offered once it is over");

	const tool = there.get("editor_set_text");
	// Chrome tells an agent no more of an error that is thrown than that there was one.
	assert.equal(await tool?.execute({}), '{"ok":false,"error":"No clip has that id."}');
	assert.ok(tool && tool.description.length <= 500 && tool.description.length > 400, String(tool?.description.length));
	assert.match(tool.description, /^Say what it does\. Then a rule .*fit in it\.$/);
});

test("a connect whose first request fails is tried once more, as after the browser's permission question", async () => {
	const core = new AgentBridgeCore({ pairingLink: () => "LINK" });
	const link = await startHttpLink(core, { port: 0 });
	let events = 0;
	const flaky = ((url: string, init: RequestInit = {}) => {
		if (String(url).endsWith("/events") && ++events === 1) return Promise.reject(new TypeError("Failed to fetch"));
		return fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), origin: ORIGIN } });
	}) as typeof fetch;
	try {
		_resetAgentLinkForTests();
		const done = connectAgentBridge(link.code, { fetch: flaky, catalog: async () => TOOLS, projectName: () => null });
		for (let i = 0; i < 300 && agentLinkState().status !== "connected"; i++) await new Promise((r) => setTimeout(r, 10));
		assert.equal(agentLinkState().status, "connected");
		assert.equal(events, 2);
		disconnectAgentBridge();
		await done;

		// Twice in a row is believed, and the person is told where to look.
		_resetAgentLinkForTests();
		await connectAgentBridge(link.code, { fetch: (() => Promise.reject(new TypeError("Failed to fetch"))) as typeof fetch, catalog: async () => TOOLS });
		assert.equal(agentLinkState().status, "ended");
		assert.match(agentLinkState().message ?? "", /devices on your local network/);
	} finally {
		_resetAgentLinkForTests();
		await link.close();
	}
});

test("the set-up text gives a local command for a config file, never an address", async () => {
	const { bridgeConfigJson, bridgeClaudeCodeCommand, BRIDGE_SETUP_STEPS } = await import("../lib/agent-bridge/setup-text");
	assert.deepEqual(JSON.parse(bridgeConfigJson("action-editor-mcp", ORIGIN)), {
		mcpServers: { "action-editor": { command: "npx", args: ["-y", "action-editor-mcp"] } },
	});
	assert.equal(bridgeClaudeCodeCommand("action-editor-mcp", ORIGIN), "claude mcp add action-editor -- npx -y action-editor-mcp");
	// On anyone else's site it opens that site, never the project's.
	const own = "https://video.example.com";
	assert.deepEqual(JSON.parse(bridgeConfigJson("action-editor-mcp", own)).mcpServers["action-editor"].args, ["-y", "action-editor-mcp", "--origin", own]);
	assert.equal(bridgeClaudeCodeCommand("action-editor-mcp", own), `claude mcp add action-editor -- npx -y action-editor-mcp --origin ${own}`);
	for (const page of ["components/guest-editor/agent-connect.tsx", "packages/actioneditor-editor/editor/LocalAgentSection.tsx"]) {
		assert.equal(src(page).match(/bridge(ConfigJson|ClaudeCodeCommand)\(BRIDGE_PACKAGE, window\.location\.origin\)/g)?.length, 2, page);
	}
	assert.match(BRIDGE_SETUP_STEPS.claudeDesktop, /claude_desktop_config\.json/);
	assert.match(BRIDGE_SETUP_STEPS.claudeDesktop, /Do not use Add custom connector/);
});

test("a file on This computer is transcribed in the browser, for a guest and for an agent", async () => {
	const { guestLocalTool, guestCanRunTool, GUEST_UNAVAILABLE_TOOLS } = await import("../lib/ai-director/guest-tools");
	const { GUEST_TOOL_ALLOW_LIST } = await import("../lib/ai-director/agent-loop");
	const tool = guestLocalTool("source_transcribe");
	assert.ok(tool, "a local tool");
	assert.deepEqual(tool.inputSchema.required, ["fileId"]);
	assert.equal(await guestCanRunTool("source_transcribe"), true);
	assert.ok((GUEST_TOOL_ALLOW_LIST as readonly string[]).includes("source_transcribe"));
	// The account tool of the name (provider and address) stays out of a guest's list.
	assert.ok(GUEST_UNAVAILABLE_TOOLS.has("source_transcribe"));
	await assert.rejects(() => tool.run({}), /fileId is required/);
	const text = src("lib/ai-director/guest-tools.ts");
	const body = text.slice(text.indexOf('name: "source_transcribe"'), text.indexOf('name: "clip_list_ideas"'));
	assert.match(body, /transcribeMediaUrl\(\{ url, mediaType: kind, name: row\.name, signal: stop\.signal, onCancel: onStop \}\)/);
	assert.match(body, /await setLocalSourceTranscript\(fileId,/);
	assert.doesNotMatch(body, /fetch\(|\/api\//);
});

test("the tab's side makes no request to a server of ours, and everyone is offered the connection behind its switch", () => {
	for (const file of ["lib/agent-bridge/protocol.ts", "lib/agent-bridge/run-tool.ts", "lib/agent-bridge/local-link.ts", "lib/agent-bridge/bridge-core.ts", "lib/agent-bridge/page-tools.ts", "lib/agent-bridge/web-mcp.ts"]) {
		const text = src(file);
		assert.doesNotMatch(text, /["'`]\/api\//, `${file} names no API route`);
		assert.doesNotMatch(text, /supabase|realtime/i, `${file} uses no Supabase`);
	}
	// Every fetch in the tab's link goes to the bridge's address on this computer.
	const linkSrc = src("lib/agent-bridge/local-link.ts");
	const fetches = [...linkSrc.matchAll(/d\.fetch\(([^,]+),/g)].map((m) => m[1]);
	assert.equal(fetches.length, 2);
	assert.equal((linkSrc.match(/\bfetch\(/g) ?? []).length, 3, "the two above and the default that passes them on");
	for (const target of fetches) assert.match(target, /^`\$\{bridgeBaseUrl\(code\.port\)\}\/(events|message)`$/);
	assert.match(src("lib/agent-bridge/protocol.ts"), /return `http:\/\/127\.0\.0\.1:\$\{port\}`;/);

	// The one request the tab's runner makes is a signed-in tab reading the static tool list the page ships.
	const runSrc = src("lib/agent-bridge/run-tool.ts");
	assert.deepEqual([...runSrc.matchAll(/\bfetch\(([^,)]+)/g)].map((m) => m[1]), ["BROWSER_TOOLS_FILE", "url"]);
	assert.match(runSrc, /const BROWSER_TOOLS_FILE = "\/generated\/director-browser-tools\.json";/);
	assert.match(runSrc, /if \(getEditorHost\(\)\.director\.accountTools\) return \(await accountToolCatalog\(\)/);

	const page = src("components/guest-editor/guest-editor-page.tsx");
	assert.match(page, /\{agentBridgeEnabled\(\) \|\| desktopJobWindow\(\) \? <AgentConnect \/> : null\}/);
	// The one other place it shows: the desktop app's hidden job window, marked before the page loads.
	assert.match(page, /return process\.env\.PUBLIC_DESKTOP === "1" && typeof window !== "undefined" && \(window as \{ __askRemotePerson\?: boolean \}\)\.__askRemotePerson === true;/);
	// Everyone is offered the same connection under Connect AI apps; a signed-in editor asks from its toolbar.
	assert.match(src("packages/actioneditor-editor/editor/ApiKeysPanel.tsx"), /<LocalAgentSection guest=\{guest\} \/>\n\n {8}\{guest \? \(/);
	assert.match(src("packages/actioneditor-editor/editor/LocalAgentSection.tsx"), /if \(!agentBridgeEnabled\(\)\) return null;/);
	assert.match(src("packages/actioneditor-editor/editor/Toolbar.tsx"), /\{agentBridgeEnabled\(\) && getEditorHost\(\)\.director\.accountTools \? <AgentPairingAsk \/> : null\}/);
	assert.match(src("sites/action-editor/host.ts"), /process\.env\.PUBLIC_AGENT_BRIDGE === "1"/);
	// The sign-up backdrop's editor and the livestream player are guest sessions too, and get no agent.
	for (const other of ["components/action-editor-backdrop/guest-editor.tsx", "components/action-editor-backdrop/index.tsx", "components/guest-editor/guest-live-player.tsx"]) {
		assert.doesNotMatch(src(other), /agent-connect|agent-bridge/, other);
	}
	// The chat's runner is the one path: the agent adds no second list of what a guest may run.
	assert.match(src("lib/agent-bridge/run-tool.ts"), /runDirectorMcpTool\(tool, args,/);
});

test("director_chat is offered to a bridge that lists every tool, never in the short list, and runs the chat's own Director", () => {
	assert.equal(DIRECTOR_CHAT_DESCRIPTOR.name, DIRECTOR_CHAT_TOOL);
	assert.equal(DIRECTOR_CHAT_DESCRIPTOR.core, false);
	assert.deepEqual((DIRECTOR_CHAT_DESCRIPTOR.inputSchema as { required?: string[] }).required, ["message"]);
	const runSrc = src("lib/agent-bridge/run-tool.ts");
	// Both catalogs carry it, and the turn is the chat's runDirectorAgent, not a second Director.
	assert.equal(runSrc.match(/DIRECTOR_CHAT_DESCRIPTOR, await projectPutLocalDescriptor\(\)\)/g)?.length, 2);
	assert.match(runSrc, /const turn = await runDirectorAgent\(\{/);
	// The Space's control page offers it as a form, and declares it before the tab is open.
	const recipes = src("workers/browser-editor-space/node-direct/panel/recipes.ts");
	assert.match(recipes, /id: "director"/);
	assert.match(recipes, /"director_chat", "editor_render_preview"\]/);
});
