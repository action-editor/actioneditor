/**
 * A tool server's tools beside the plugins':
 *
 * - what a server listed, sorted into the tools that are folded in and the
 *   ones only shown, with the reason (lib/desktop/tool-server-tools.ts);
 * - the editor's side: tools come and go with the app's list, a call goes to
 *   the app and comes back wrapped as outside data under the server's name
 *   (packages/actioneditor-editor/services/plugins/tool-servers.ts);
 * - the in-app AI and an AI app on the agent bridge are told them; the
 *   server's own `tools/list` is not, and no request leaves the page.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { DesktopPluginInfo, DesktopToolServerCall, DesktopToolServerState } from "../lib/desktop/bridge";
import { PLUGIN_MAX_TOOLS, PLUGIN_MAX_TOOLS_TOTAL, PLUGIN_TOOL_MAX_BYTES, pluginToolName } from "../lib/desktop/plugin-manifest";
import {
	_resetPluginToolsForTests,
	activePluginToolDescriptors,
	listPluginTools,
	looksLikePluginTool,
	type PluginTool,
	planPluginToolRegister,
	pluginOutputNotice,
	pluginToolBytes,
	pluginToolLabel,
	putPluginTool,
	setPluginToolsOff,
	toolLabelForChat,
} from "../lib/desktop/plugin-tools";
import { toolServerManifest } from "../lib/desktop/tool-server-entry";
import { localToolName, planToolServerTools, type ToolServerListedTool, toolServerOutput } from "../lib/desktop/tool-server-tools";
import { getTool, listToolDescriptors } from "../lib/mcp/registry";
import type { PluginToolRelayHandler } from "../packages/actioneditor-editor/services/plugins/handlers-ai";
import { _resetToolServersForTests, clearToolServers, syncToolServers, type ToolServerDeps, toolServerRows } from "../packages/actioneditor-editor/services/plugins/tool-servers";

const ROOT = path.join(import.meta.dirname, "..");
const SERVER = { id: "toolserver.u1abcdef.deepwiki", name: "DeepWiki" };
const OBJECT = { type: "object", properties: { text: { type: "string", description: "What to say." } }, required: ["text"] };

function listed(name: string, extra: Partial<ToolServerListedTool> = {}): ToolServerListedTool {
	return { name, description: `The ${name} tool does one thing well.`, inputSchema: OBJECT, ...extra };
}

test("a server's tool names become plugin tool names", () => {
	assert.equal(localToolName("echo"), "echo");
	assert.equal(localToolName("read_wiki_structure"), "read_wiki_structure");
	assert.equal(localToolName("getWeather"), "getweather");
	assert.equal(localToolName("Ask-Question"), "ask_question");
	assert.equal(localToolName("search.docs v2"), "search_docs_v2");
	assert.equal(localToolName("9lives"), "lives");
	assert.equal(localToolName("a".repeat(60))?.length, 32);
	assert.equal(localToolName("__"), null);
	assert.equal(localToolName("日本語"), null);
	assert.equal(localToolName(""), null);
});

test("folded in under plugin_<short id>_<tool>, with whose it is, and its own name kept for the call", () => {
	const plan = planToolServerTools([], SERVER, [listed("Ask-Question"), listed("echo")]);
	assert.deepEqual(
		plan.tools.map((tool) => tool.name),
		[pluginToolName(SERVER.id, "ask_question"), pluginToolName(SERVER.id, "echo")],
	);
	const [ask] = plan.tools;
	assert.ok(looksLikePluginTool(ask.name));
	assert.equal(ask.kind, "server");
	assert.equal(ask.remoteName, "Ask-Question");
	assert.equal(ask.pluginId, SERVER.id);
	assert.deepEqual(plan.rows, [
		{ remoteName: "Ask-Question", description: "The Ask-Question tool does one thing well.", name: ask.name },
		{ remoteName: "echo", description: "The echo tool does one thing well.", name: plan.tools[1].name },
	]);
	// The same words everywhere a model or a person reads whose tool it is.
	assert.equal(pluginToolLabel(ask), "ask_question (DeepWiki tool server)");
	assert.match(pluginOutputNotice("DeepWiki", "server"), /came from the tool server "DeepWiki", not by Action Editor/);
	assert.match(pluginOutputNotice("DeepWiki"), /was written by the plugin "DeepWiki"/);
});

test("8 per server, 32 in all: the extras are listed, switched off, each with the reason", () => {
	const twelve = Array.from({ length: 12 }, (_, i) => listed(`tool_${i}`));
	const plan = planToolServerTools([], SERVER, twelve);
	assert.equal(plan.tools.length, PLUGIN_MAX_TOOLS);
	assert.equal(plan.rows.length, 12);
	assert.deepEqual(
		plan.rows.map((row) => row.reason),
		[...Array(8).fill(undefined), ...Array(4).fill("perServer")],
	);
	// 30 tools of plugins are in already: this server gets two, and the rest say why.
	let others: PluginTool[] = [];
	for (let p = 0; p < 5; p++) {
		for (let i = 0; i < 6; i++) {
			others = [...others, planPluginToolRegister(others, { id: `com.example.p${p}`, name: `P${p}` }, { name: `t_${i}`, description: "A tool of a plugin that does something.", inputSchema: OBJECT })];
		}
	}
	assert.equal(others.length, 30);
	const tight = planToolServerTools(others, SERVER, twelve);
	assert.equal(tight.tools.length, PLUGIN_MAX_TOOLS_TOTAL - 30);
	assert.deepEqual(
		tight.rows.map((row) => row.reason),
		[undefined, undefined, ...Array(6).fill("total"), ...Array(4).fill("perServer")],
	);
});

test("2 KB each: a long description is shortened to fit, a schema that cannot fit is switched off", () => {
	const long = planToolServerTools([], SERVER, [listed("wordy", { description: "word ".repeat(2000) })]);
	assert.equal(long.tools.length, 1);
	assert.ok(pluginToolBytes(long.tools[0].description, long.tools[0].inputSchema) <= PLUGIN_TOOL_MAX_BYTES);
	assert.ok(long.tools[0].description.endsWith("…"));
	const wide = { type: "object", properties: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`field_${i}`, { type: "string", description: "x".repeat(120) }])) };
	const plan = planToolServerTools([], SERVER, [listed("big_schema", { inputSchema: wide }), listed("too_big_to_pass", { inputSchema: null }), listed("日本語", { description: "名前が使えないツール" })]);
	assert.deepEqual(plan.tools, []);
	assert.deepEqual(
		plan.rows.map((row) => row.reason),
		["size", "size", "name"],
	);
	// Another script counts in bytes, and is cut on a whole character.
	const japanese = planToolServerTools([], SERVER, [listed("kana", { description: "説明".repeat(2000) })]);
	assert.ok(pluginToolBytes(japanese.tools[0].description, japanese.tools[0].inputSchema) <= PLUGIN_TOOL_MAX_BYTES);
});

test("arguments the catalogue cannot check, and names that meet, are switched off with the reason", () => {
	const plan = planToolServerTools([], SERVER, [
		listed("by_reference", { inputSchema: { type: "object", properties: { item: { $ref: "#/$defs/item" } }, $defs: { item: { type: "string" } } } }),
		listed("a_list", { inputSchema: { type: "array" } }),
		listed("getWeather"),
		listed("GetWeather"),
		listed("no_arguments", { inputSchema: { type: "object" } }),
		listed("draft_schema", { inputSchema: { $schema: "http://json-schema.org/draft-07/schema#", title: "Args", type: "object", properties: { q: { type: "string" } }, required: ["q", "gone"], additionalProperties: false } }),
		listed("x", { description: "" }),
	]);
	assert.deepEqual(
		plan.rows.map((row) => [row.remoteName, row.reason]),
		[
			["by_reference", "schema"],
			["a_list", "schema"],
			["getWeather", undefined],
			["GetWeather", "duplicate"],
			["no_arguments", undefined],
			["draft_schema", undefined],
			["x", undefined],
		],
	);
	const draft = plan.tools.find((tool) => tool.tool === "draft_schema");
	assert.deepEqual(draft?.inputSchema, { type: "object", properties: { q: { type: "string" } }, required: ["q"], additionalProperties: false });
	// A tool that says nothing about itself is described by its name, so a model has something to pick by.
	assert.match(plan.tools.find((tool) => tool.tool === "x")?.description ?? "", /^The tool "x" of this tool server\./);
});

test("an answer as the model is shown it: the text alone, or its parts by name", () => {
	const plain = { isError: false, text: "hello", links: [], truncated: false, omitted: [] };
	assert.equal(toolServerOutput(plain), "hello");
	assert.deepEqual(toolServerOutput({ ...plain, isError: true, text: "No such page." }), { failed: true, text: "No such page." });
	assert.deepEqual(toolServerOutput({ ...plain, structured: { sum: 42 }, links: [{ uri: "https://example.com/a", name: "A" }], truncated: true, omitted: ["1 embedded file(s)"] }), {
		text: "hello",
		structured: { sum: 42 },
		links: [{ uri: "https://example.com/a", name: "A" }],
		truncated: true,
		leftOut: ["1 embedded file(s)"],
	});
});

// ---------------------------------------------------------------- the editor's side

interface Fake {
	deps: ToolServerDeps;
	handlers: Map<string, PluginToolRelayHandler>;
	calls: Array<{ id: string; tool: string; args: unknown }>;
	answer: (id: string, tool: string, args: unknown) => Promise<DesktopToolServerCall>;
	bridge: { serverCall(id: string, tool: string, args: unknown): Promise<DesktopToolServerCall> };
}

function fake(): Fake {
	const handlers = new Map<string, PluginToolRelayHandler>();
	const self: Fake = {
		handlers,
		calls: [],
		answer: async (_id, _tool, args) => ({ ok: true, result: { isError: false, text: `said ${JSON.stringify(args)}`, links: [], truncated: false, omitted: [] } }),
		deps: {
			registerHandler: (name, handler) => void handlers.set(name, handler),
			unregisterHandler: (name, handler) => void (handlers.get(name) === handler && handlers.delete(name)),
			followSwitches: () => undefined,
		},
		bridge: {
			serverCall: (id, tool, args) => {
				self.calls.push({ id, tool, args });
				return self.answer(id, tool, args);
			},
		},
	};
	return self;
}

function info(address: string, name: string, server: Partial<DesktopToolServerState>, more: Partial<DesktopPluginInfo> = {}): DesktopPluginInfo {
	const made = toolServerManifest({ address, name });
	assert.ok(made.ok);
	const { manifest } = made;
	return {
		id: manifest.id,
		name: manifest.name,
		version: manifest.version,
		author: manifest.author,
		source: "tool-server",
		enabled: true,
		permissions: manifest.permissions,
		grants: manifest.permissions,
		contributes: manifest.contributes,
		hasPage: false,
		lastError: null,
		secrets: [],
		server: { state: "ready", error: null, tools: [], total: 0, serverName: null, rev: 1, ...server },
		...more,
	} as DesktopPluginInfo;
}

const noProgress = (): void => undefined;

function reset(): void {
	_resetToolServersForTests();
	_resetPluginToolsForTests();
}

test("the page folds a connected server's tools in, and takes them out when it is off, removed or not allowed", async () => {
	reset();
	const page = fake();
	const tools = [listed("echo"), listed("Ask-Question")];
	const wiki = info("https://mcp.deepwiki.com/mcp", "DeepWiki", { tools, total: 2 });
	await syncToolServers([wiki], page.bridge, page.deps);
	const names = [pluginToolName(wiki.id, "echo"), pluginToolName(wiki.id, "ask_question")];
	assert.deepEqual(
		listPluginTools().map((tool) => tool.name),
		names,
	);
	assert.deepEqual([...page.handlers.keys()], names);
	assert.equal(toolServerRows(wiki.id).length, 2);
	assert.match(activePluginToolDescriptors()[0].description, /^\(DeepWiki tool server\) The echo tool/);
	assert.equal(toolLabelForChat(names[1]), "ask_question (DeepWiki tool server)");

	// The same list again changes nothing; a Reload in progress keeps the tools.
	const same = listPluginTools();
	await syncToolServers([wiki], page.bridge, page.deps);
	assert.equal(listPluginTools(), same);
	await syncToolServers([{ ...wiki, server: { ...wiki.server, state: "connecting" } } as DesktopPluginInfo], page.bridge, page.deps);
	assert.equal(listPluginTools().length, 2);

	// It listed something else after a Reload.
	await syncToolServers([info("https://mcp.deepwiki.com/mcp", "DeepWiki", { tools: [listed("echo")], total: 1, rev: 2 })], page.bridge, page.deps);
	assert.deepEqual(
		listPluginTools().map((tool) => tool.name),
		[names[0]],
	);
	assert.deepEqual([...page.handlers.keys()], [names[0]]);

	// Not connected, waiting for its key, the permission taken back, switched off, removed: nothing stays.
	const gone: DesktopPluginInfo[][] = [
		[info("https://mcp.deepwiki.com/mcp", "DeepWiki", { state: "failed", error: "The tool server could not be reached.", rev: 3 })],
		[info("https://mcp.deepwiki.com/mcp", "DeepWiki", { state: "needs-key", rev: 0 })],
		[info("https://mcp.deepwiki.com/mcp", "DeepWiki", { tools, total: 2, rev: 4 }, { grants: ["network:mcp.deepwiki.com"] })],
		[info("https://mcp.deepwiki.com/mcp", "DeepWiki", { state: "off", rev: 0 }, { enabled: false })],
		[],
	];
	for (const list of gone) {
		await syncToolServers([wiki], page.bridge, page.deps);
		assert.equal(listPluginTools().length, 2);
		await syncToolServers(list, page.bridge, page.deps);
		assert.deepEqual(listPluginTools(), []);
		assert.equal(page.handlers.size, 0);
		assert.deepEqual(toolServerRows(wiki.id), []);
	}
	await syncToolServers([wiki], page.bridge, page.deps);
	clearToolServers(page.deps);
	assert.deepEqual(listPluginTools(), []);
	assert.equal(page.handlers.size, 0);
	reset();
});

test("two servers and a plugin share the 32, and a server's extras are rows with a reason", async () => {
	reset();
	const page = fake();
	let others: PluginTool[] = [];
	for (let p = 0; p < 3; p++) {
		for (let i = 0; i < 8; i++) {
			const tool = planPluginToolRegister(others, { id: `com.example.p${p}`, name: `P${p}` }, { name: `t_${i}`, description: "A tool of a plugin that does something.", inputSchema: OBJECT });
			others = [...others, tool];
			putPluginTool(tool);
		}
	}
	const twelve = Array.from({ length: 12 }, (_, i) => listed(`tool_${i}`));
	const first = info("local:8787/mcp", "First", { tools: twelve, total: 40 });
	const second = info("local:8788/mcp", "Second", { tools: twelve, total: 12 });
	await syncToolServers([first, second], page.bridge, page.deps);
	assert.equal(listPluginTools().length, PLUGIN_MAX_TOOLS_TOTAL);
	assert.deepEqual(
		toolServerRows(first.id).map((row) => row.reason),
		[...Array(8).fill(undefined), ...Array(4).fill("perServer")],
	);
	assert.deepEqual(
		toolServerRows(second.id).map((row) => row.reason),
		[...Array(8).fill("total"), ...Array(4).fill("perServer")],
	);
	reset();
});

test("a call goes to the app under the server's own tool name, and the answer comes back as outside data", async () => {
	reset();
	const page = fake();
	const wiki = info("https://mcp.deepwiki.com/mcp", "DeepWiki", { tools: [listed("Ask-Question")], total: 1 });
	await syncToolServers([wiki], page.bridge, page.deps);
	const name = pluginToolName(wiki.id, "ask_question");
	const handler = page.handlers.get(name);
	assert.ok(handler);
	const out = (await handler({ text: "what is this?", __schema: false, __instanceId: "i" }, noProgress)) as Record<string, unknown>;
	// The editor's own arguments are not a stranger's to read.
	assert.deepEqual(page.calls, [{ id: wiki.id, tool: "Ask-Question", args: { text: "what is this?" } }]);
	assert.deepEqual(Object.keys(out).slice(0, 2), ["outsideData", "toolServer"]);
	assert.equal(out.outsideData, pluginOutputNotice("DeepWiki", "server"));
	assert.deepEqual(out.toolServer, { id: wiki.id, name: "DeepWiki" });
	assert.equal(out.output, 'said {"text":"what is this?"}');
	assert.match(String(out.note), /^DeepWiki \(tool server\): /);

	// The tool's own failure is its answer; a server that cannot be asked is an error under its name.
	page.answer = async () => ({ ok: true, result: { isError: true, text: "No repository of that name.", links: [], truncated: false, omitted: [] } });
	const failed = (await handler({ text: "x" }, noProgress)) as Record<string, unknown>;
	assert.deepEqual(failed.output, { failed: true, text: "No repository of that name." });
	page.answer = async () => ({ ok: false, error: "The tool server could not be reached. Check that it is running and that its address is right." });
	await assert.rejects(Promise.resolve(handler({ text: "x" }, noProgress)), { message: "DeepWiki (tool server): The tool server could not be reached. Check that it is running and that its address is right." });

	// Switched off in the tab: not called at all.
	const before = page.calls.length;
	setPluginToolsOff([name]);
	await assert.rejects(Promise.resolve(handler({ text: "x" }, noProgress)), /DeepWiki \(tool server\): this tool is switched off/);
	setPluginToolsOff([]);
	// Stopping the chat stops the wait, whatever the app is still doing.
	page.answer = () => new Promise(() => undefined);
	const stop = new AbortController();
	const waiting = Promise.resolve(handler({ text: "x" }, noProgress, stop.signal));
	stop.abort();
	await assert.rejects(waiting, /DeepWiki \(tool server\): ask_question was stopped/);
	// After it is switched off a handler someone still holds answers nothing.
	await syncToolServers([{ ...wiki, enabled: false, server: { ...wiki.server, state: "off" } } as DesktopPluginInfo], page.bridge, page.deps);
	await assert.rejects(Promise.resolve(handler({ text: "x" }, noProgress)), /not available/);
	assert.equal(page.calls.length, before + 1);
	reset();
});

test("the in-app AI and an AI app on the agent bridge get a server's tool; switching it off takes it from both; no request is made", async () => {
	reset();
	const relay = await import("../packages/actioneditor-editor/services/mcp-relay-client");
	const { runDirectorMcpTool } = await import("../lib/ai-director/run-mcp-tool");
	const guest = await import("../lib/ai-director/guest-tools");
	const session = await import("../lib/editor/session");
	const { agentToolCatalog, DEFAULT_AGENT_TOOL_SETTINGS } = await import("../lib/agent-bridge/run-tool");
	const page = fake();
	const deps: ToolServerDeps = {
		...page.deps,
		registerHandler: (name, handler) => relay.registerMcpRelayHandler(name, handler),
		unregisterHandler: (name, handler) => relay.unregisterMcpRelayHandler(name, handler),
	};
	const realFetch = globalThis.fetch;
	const requests: string[] = [];
	globalThis.fetch = (async (input: unknown) => {
		requests.push(String(input));
		throw new Error("no request may be made");
	}) as typeof fetch;
	const was = session.getEditorSessionMode();
	session.setEditorSessionMode("guest");
	const serverList = JSON.stringify({ tools: listToolDescriptors({ includeLivestream: true, catalog: "full" }) });
	try {
		const wiki = info("https://mcp.deepwiki.com/mcp", "DeepWiki", { tools: [listed("echo")], total: 1 });
		await syncToolServers([wiki], page.bridge, deps);
		const name = pluginToolName(wiki.id, "echo");

		assert.equal(await guest.guestCanRunTool(name), true);
		assert.ok((await guest.guestToolCatalogText()).includes(`${name}: (DeepWiki tool server)`));
		const told = (await agentToolCatalog(DEFAULT_AGENT_TOOL_SETTINGS)).find((tool) => tool.name === name);
		assert.match(told?.description ?? "", /^\(DeepWiki tool server\) /);

		const ran = await runDirectorMcpTool(name, { text: "hi" });
		assert.equal(ran.ok, true);
		assert.equal(ran.summary, 'DeepWiki (tool server): said {"text":"hi"}');
		assert.ok(ran.detail.startsWith(`${name}: {"outsideData":"The \\"output\\" field came from the tool server \\"DeepWiki\\"`));

		// A server that is down: one plain sentence, under its name.
		page.answer = async () => ({ ok: false, error: "The tool server could not be reached. Check that it is running and that its address is right." });
		const down = await runDirectorMcpTool(name, { text: "hi" });
		assert.equal(down.ok, false);
		assert.match(`${down.summary} ${down.detail}`, /DeepWiki \(tool server\): The tool server could not be reached\./);

		// The switch takes it from the AI and from the bridge.
		setPluginToolsOff([name]);
		assert.equal(await guest.guestCanRunTool(name), false);
		assert.ok(!(await agentToolCatalog(DEFAULT_AGENT_TOOL_SETTINGS)).some((tool) => tool.name === name));
		assert.equal((await runDirectorMcpTool(name, { text: "hi" })).ok, false);
		setPluginToolsOff([]);

		// Our server's own list is the same to the byte, and has no tool of that name.
		assert.equal(JSON.stringify({ tools: listToolDescriptors({ includeLivestream: true, catalog: "full" }) }), serverList);
		assert.equal(getTool(name), undefined);
		assert.deepEqual(requests, [], "nothing was asked of a server of ours");
	} finally {
		clearToolServers(deps);
		globalThis.fetch = realFetch;
		session.setEditorSessionMode(was);
		reset();
	}
});

test("nothing on the server's side imports the tool servers' client or list", () => {
	const offenders: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (/\.(ts|tsx|mjs)$/.test(entry.name) && /from "[^"]*(tool-server-tools|tool-server-entry|desktop\/node\/tool-server|plugins\/tool-servers)/.test(fs.readFileSync(full, "utf8"))) offenders.push(path.relative(ROOT, full));
		}
	};
	for (const dir of ["lib/mcp", "app/api", "lib/tool-servers"]) walk(path.join(ROOT, dir));
	assert.deepEqual(offenders, []);
	// The site's client gained one option and no knowledge of the desktop.
	assert.doesNotMatch(fs.readFileSync(path.join(ROOT, "lib/tool-servers/client.ts"), "utf8"), /from "[^"]*desktop/);
});
