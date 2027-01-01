/**
 * The desktop app as an MCP server (lib/agent-bridge/node/http-mcp.ts), the
 * page's answers over the app's channel (serve.ts), the bridge program's
 * --app pass-through, and the Cloudflare quick tunnel helper
 * (lib/desktop/node/quick-tunnel.ts). No Electron and no network: a stand-in
 * page, loopback only, and a stand-in for cloudflared.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import nodeHttp from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AgentBridgeCore, type TabLine } from "../lib/agent-bridge/bridge-core";
import { isLoopbackHost, JOB_TOOL, startHttpMcp, withJobs } from "../lib/agent-bridge/node/http-mcp";
import type { BridgeToTab, TabToBridge } from "../lib/agent-bridge/protocol";
import { createBridgeCallServer } from "../lib/agent-bridge/serve";
import { APP_SETUP_STEPS, appClaudeCodeCommand, appConfigJson } from "../lib/agent-bridge/setup-text";
import {
	CLOUDFLARED_ASSETS,
	CLOUDFLARED_VERSION,
	cloudflaredAsset,
	cloudflaredUrl,
	ensureCloudflared,
	sha256Hex,
	startQuickTunnel,
	tunnelArgs,
	tunnelUrlIn,
} from "../lib/desktop/node/quick-tunnel";

const ROOT = path.resolve(import.meta.dirname, "..");
const src = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");
const SECRET = "s".repeat(32);
const TOOLS = [{ name: "editor_state", description: "The open project.", inputSchema: { type: "object" }, core: true }];
const textOf = (r: unknown) => (r as { content: Array<{ text?: string }> }).content.map((c) => c.text ?? "").join("");

/** A page that answers every call after `slowMs` for slow_tool and at once for the rest. */
function standInPage(core: AgentBridgeCore, slowMs = 300): TabLine {
	const line: TabLine = {
		send: (m) => {
			if (m.type !== "call") return;
			setTimeout(() => core.tabMessage(line, { type: "result", id: m.id, ok: true, result: { ran: m.tool, args: m.args } }), m.tool === "slow_tool" ? slowMs : 5);
		},
		close: () => {},
	};
	return line;
}

test("the app answers MCP over plain HTTP at its secret address, with JSON and no event stream", async () => {
	const core = new AgentBridgeCore({ pairingLink: () => "", notAttached: () => "Open the app.", connectWaitMs: 50 });
	let asked = 0;
	const http = await startHttpMcp(core, { port: 0, secret: SECRET, version: "9", answerWithinMs: 100, approveRemote: async () => {
			asked += 1;
			return asked === 1;
		},
	});
	try {
		assert.equal(http.localUrl, `http://127.0.0.1:${http.port}/${SECRET}/mcp`);
		const client = new Client({ name: "t", version: "0" }, { capabilities: {} });
		await client.connect(new StreamableHTTPClientTransport(new URL(http.localUrl)));

		// No page yet: there is no link to open, so the answer says what the person should do.
		const before = JSON.parse(textOf(await client.callTool({ name: "editor_connect", arguments: {} })));
		assert.deepEqual([before.connected, before.askUser], [false, "Open the app."]);

		const line = standInPage(core);
		core.attachTab(line);
		core.tabMessage(line, { type: "hello", tools: TOOLS, project: "My video" });
		assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ["editor_connect", "editor_call", "editor_state", JOB_TOOL]);
		assert.deepEqual(JSON.parse(textOf(await client.callTool({ name: "editor_state", arguments: { a: 1 } }))), { ran: "editor_state", args: { a: 1 } });

		// A call longer than the answer window comes back as a job, and editor_job reads its result once.
		const slow = JSON.parse(textOf(await client.callTool({ name: "editor_call", arguments: { tool: "slow_tool" } })));
		assert.equal(slow.status, "running");
		let job = JSON.parse(textOf(await client.callTool({ name: JOB_TOOL, arguments: { jobId: slow.jobId } })));
		if (job.status === "running") job = JSON.parse(textOf(await client.callTool({ name: JOB_TOOL, arguments: { jobId: slow.jobId } })));
		assert.equal(job.ran, "slow_tool");
		assert.match(textOf(await client.callTool({ name: JOB_TOOL, arguments: { jobId: slow.jobId } })), /No job/);
		await client.close();

		// node:http, because fetch will not send a Host header of the caller's choosing.
		const post = (url: string, headers: Record<string, string> = {}) =>
			new Promise<{ status: number; headers: { get: (name: string) => string | null } }>((resolve, reject) => {
				const req = nodeHttp.request(
					url,
					{ method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers } },
					(res) => {
						res.resume();
						res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: { get: (name) => (res.headers[name] as string | undefined) ?? null } }));
					},
				);
				req.on("error", reject);
				req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
			});
		// A wrong secret learns nothing; the answer to a right one is JSON, never a stream.
		assert.equal((await post(`http://127.0.0.1:${http.port}/${"x".repeat(32)}/mcp`)).status, 404);
		// GET is an event stream that ends at once: claude.ai takes a 405 there for a failed connection.
		const get = await fetch(http.localUrl);
		assert.deepEqual([get.status, get.headers.get("content-type"), await get.text()], [200, "text/event-stream", "retry: 600000\n\n"]);
		assert.equal((await fetch(http.localUrl, { method: "PUT" })).status, 405);
		const ok = await post(http.localUrl);
		assert.equal(ok.status, 200);
		assert.match(ok.headers.get("content-type") ?? "", /^application\/json/);
		// A request that names another host came through the tunnel: the person is asked once, and a no holds.
		assert.equal(asked, 0);
		assert.equal((await post(http.localUrl, { host: "abc.trycloudflare.com" })).status, 200);
		assert.equal((await post(http.localUrl, { host: "abc.trycloudflare.com" })).status, 200);
		assert.equal(asked, 1, "asked once per tunnel");
		http.resetRemoteApproval();
		assert.equal((await post(http.localUrl, { host: "def.trycloudflare.com" })).status, 403, "a new tunnel asks again, and this time the answer is no");
		assert.equal((await post(http.localUrl)).status, 200, "this computer is not asked about");
	} finally {
		await http.close();
	}
	assert.equal(isLoopbackHost("127.0.0.1:47632", 47632), true);
	assert.equal(isLoopbackHost("127.0.0.1.evil.example:47632", 47632), false);
	assert.equal(isLoopbackHost(undefined, 47632), false);
});

test("a job can be stopped, and stopping reaches the tool", async () => {
	let stopped = false;
	const host = withJobs(
		{
			listTools: () => [],
			onToolsChanged: () => () => {},
			callTool: (_name, _args, ctx) =>
				new Promise((resolve) => {
					ctx?.signal?.addEventListener("abort", () => {
						stopped = true;
						resolve({ content: [{ type: "text", text: "stopped" }], isError: true });
					});
				}),
		},
		{ answerWithinMs: 20 },
	);
	const first = JSON.parse(textOf(await host.callTool("editor_export_video", {})));
	assert.equal(first.status, "running");
	assert.equal(JSON.parse(textOf(await host.callTool(JOB_TOOL, { jobId: first.jobId, stop: true }))).status, "stopped");
	assert.equal(stopped, true);
});

test("a call behind one still running is told so at once, and a stop frees the editor", async () => {
	const started: string[] = [];
	const log: string[] = [];
	const host = withJobs(
		{
			listTools: () => [],
			onToolsChanged: () => () => {},
			callTool: (name, _args, ctx) =>
				new Promise((resolve) => {
					started.push(name);
					if (name !== "editor_add_media") return resolve({ content: [{ type: "text", text: `{"ran":"${name}"}` }] });
					// A tool that never ends by itself.
					ctx?.signal?.addEventListener("abort", () => resolve({ content: [{ type: "text", text: "stopped" }], isError: true }));
				}),
		},
		{ answerWithinMs: 20, log: (line) => log.push(line) },
	);
	const stuck = JSON.parse(textOf(await host.callTool("editor_add_media", {})));
	assert.equal(stuck.status, "running");
	// The next call is not queued behind it to time out: it is refused with what to do.
	const t0 = Date.now();
	const next = await host.callTool("editor_state", {});
	const busy = JSON.parse(textOf(next));
	assert.ok(Date.now() - t0 < 15, "answered at once");
	assert.deepEqual([next.isError, busy.status, busy.runningTool, busy.jobId], [true, "busy", "editor_add_media", stuck.jobId]);
	assert.match(busy.note, /stop: true/);
	assert.deepEqual(started, ["editor_add_media"], "editor_state never reached the editor");
	// editor_connect still answers, and a stop lets calls through again.
	await host.callTool("editor_connect", {});
	assert.equal(JSON.parse(textOf(await host.callTool(JOB_TOOL, { jobId: stuck.jobId, stop: true }))).status, "stopped");
	assert.equal(JSON.parse(textOf(await host.callTool("editor_state", {}))).ran, "editor_state");
	assert.ok(log.some((l) => /editor_add_media is still running/.test(l)) && log.some((l) => /stopped by the AI app/.test(l)), "the app's log names the tool");
});

test("in the page, a stopped call ends even when its tool never does, so the next one runs", async () => {
	const { runGuestAgentTool } = await import("../lib/agent-bridge/run-tool");
	const stop = new AbortController();
	const hooks = { settings: { network: false, aiMayApprove: true } };
	let begun = () => {};
	const running = new Promise<void>((resolve) => {
		begun = resolve;
	});
	const hung = runGuestAgentTool("editor_add_media", {}, { ...hooks, signal: stop.signal }, () => {
		begun();
		return new Promise(() => {});
	});
	const after = runGuestAgentTool("editor_state", {}, hooks, async () => ({ ok: true, result: "ran" }));
	await running;
	stop.abort();
	assert.deepEqual(await hung, { ok: false, error: "editor_add_media was stopped." });
	assert.deepEqual(await after, { ok: true, result: "ran" });
});

test("a command-only AI app reaches the app through the bridge program's --app", async () => {
	const bundle = path.join(ROOT, "bridge/dist/action-editor-bridge.mjs");
	if (!fs.existsSync(bundle)) return; // built by `node bridge/build.mjs`; the source check below still runs
	const core = new AgentBridgeCore({ pairingLink: () => "", notAttached: () => "Open the app." });
	const http = await startHttpMcp(core, { port: 0, secret: SECRET, version: "9" });
	const line = standInPage(core);
	core.attachTab(line);
	core.tabMessage(line, { type: "hello", tools: TOOLS, project: null });
	const client = new Client({ name: "t", version: "0" }, { capabilities: {} });
	try {
		await client.connect(new StdioClientTransport({ command: process.execPath, args: [bundle, "--app", http.localUrl], stderr: "ignore" }));
		assert.ok((await client.listTools()).tools.some((t) => t.name === "editor_state"));
		assert.equal(JSON.parse(textOf(await client.callTool({ name: "editor_state", arguments: {} }))).ran, "editor_state");
	} finally {
		await client.close().catch(() => undefined);
		await http.close();
	}
});

test("--app takes only the app's own address or the one it shares", () => {
	const main = src("bridge/src/main.ts");
	assert.match(main, /url\.protocol === "http:" && \(url\.hostname === "127\.0\.0\.1" \|\| url\.hostname === "localhost"\)/);
	assert.match(main, /url\.protocol === "https:" && url\.hostname\.endsWith\("\.trycloudflare\.com"\)/);
	assert.equal(appClaudeCodeCommand("http://127.0.0.1:47632/k/mcp"), "claude mcp add --transport http action-editor http://127.0.0.1:47632/k/mcp");
	assert.deepEqual(JSON.parse(appConfigJson("action-editor-mcp", "http://127.0.0.1:47632/k/mcp")), {
		mcpServers: { "action-editor": { command: "npx", args: ["-y", "action-editor-mcp", "--app", "http://127.0.0.1:47632/k/mcp"] } },
	});
	assert.match(APP_SETUP_STEPS.web, /No authentication/);
});

test("the bridge's version and name are the same in its package file, its program and its MCP Registry record", () => {
	const pkg = JSON.parse(src("bridge/package.json")) as { name: string; version: string; mcpName: string };
	const record = JSON.parse(src("bridge/server.json")) as {
		name: string;
		description: string;
		version: string;
		packages: Array<{ registryType: string; identifier: string; version: string }>;
	};
	assert.ok(src("bridge/src/main.ts").includes(`const VERSION = "${pkg.version}";`));
	assert.equal(record.version, pkg.version);
	// The registry looks for this name in the version on npm.
	assert.equal(record.name, pkg.mcpName);
	assert.deepEqual(
		record.packages.map((p) => [p.registryType, p.identifier, p.version]),
		[["npm", pkg.name, pkg.version]],
	);
	// The registry refuses a longer description.
	assert.ok(record.description.length <= 100, `${record.description.length} characters`);
});

test("the workflow that lists Action Editor in the MCP Registry runs only by hand, on main, with a pinned tool whose signature is checked", () => {
	const workflow = src(".github/workflows/publish-mcp.yml");
	// Nothing starts it but a person: no push, tag, schedule or other workflow.
	assert.match(workflow, /\non:\n {2}workflow_dispatch:\n {4}inputs:\n {6}record:\n/);
	assert.doesNotMatch(workflow, /\n {2}(push|pull_request|pull_request_target|schedule|workflow_run|release):/);
	assert.ok(workflow.includes("github.ref == 'refs/heads/main'"));
	// It signs in as the repository: no secret, and no more than it needs.
	assert.match(workflow, /\npermissions:\n {2}contents: read\n {2}id-token: write[^\n]*\n\n/);
	assert.doesNotMatch(workflow, /secrets\./);
	assert.ok(workflow.includes("login github-oidc"));
	// The tool is one named release, checked before it runs.
	assert.match(workflow, /MCP_PUBLISHER_VERSION: v\d+\.\d+\.\d+\n/);
	assert.doesNotMatch(workflow, /releases\/latest/);
	assert.ok(workflow.indexOf("cosign verify-blob") < workflow.indexOf("tar -xzf"));
	// A run publishes one of the two records, each from its own file.
	assert.match(workflow, /\n {8}options:\n {10}- bridge\n {10}- hosted\n/);
	assert.ok(workflow.includes("inputs.record == 'hosted' && 'server.json' || 'bridge/server.json'"));
	assert.ok(workflow.includes('publish "$RECORD"'));
	// The bridge's record names one npm package, which the wait step looks up; the hosted one names an address.
	const bridge = JSON.parse(src("bridge/server.json")) as { packages: Array<{ registryType: string }>; remotes?: unknown };
	assert.deepEqual(bridge.packages.map((entry) => entry.registryType), ["npm"]);
	assert.equal(bridge.remotes, undefined);
});

test("the hosted server's MCP Registry record gives the address, name and version that the server gives for itself", () => {
	const record = JSON.parse(src("server.json")) as {
		name: string;
		title: string;
		description: string;
		version: string;
		repository: { url: string; source: string };
		packages?: unknown;
		remotes: Array<{ type: string; url: string }>;
	};
	const bridge = JSON.parse(src("bridge/server.json")) as { name: string };
	const home = src("lib/site/project-home.ts");
	// A name of its own beside the bridge's, both under the names the registry gives this repository's owner.
	assert.ok(home.includes(`export const PROJECT_REPOSITORY = "${record.repository.url}";`));
	const owner = /^https:\/\/github\.com\/([^/]+)\/[^/]+$/.exec(record.repository.url)?.[1];
	const [namespace, serverName] = record.name.split("/");
	assert.equal(namespace, `io.github.${owner}`);
	assert.equal(bridge.name.split("/")[0], namespace);
	assert.notEqual(record.name, bridge.name);
	// What the server answers to `initialize`. A new version there is a new record: change both, then
	// publish it (Actions → Publish to the MCP Registry → hosted).
	assert.ok(
		src("app/api/mcp/route.ts").includes(`const SERVER_INFO = { name: "${serverName}", title: "${record.title}", version: "${record.version}" };`),
		"server.json and SERVER_INFO in app/api/mcp/route.ts give the same name, title and version",
	);
	// An address on the project's own site, and no package.
	const site = /export const WRITTEN_PROJECT_HOME = "(https:\/\/[^"]+)";/.exec(home)?.[1];
	assert.deepEqual(record.remotes, [{ type: "streamable-http", url: `${site}/api/mcp` }]);
	assert.equal(record.packages, undefined);
	assert.ok(record.description.length <= 100, `${record.description.length} characters`);
});

test("the page answers the app's calls with the same runner, one result each, and stops them when switched off", async () => {
	const sent: TabToBridge[] = [];
	const running: Array<string | null> = [];
	const held: { release: (() => void) | null } = { release: null };
	const server = createBridgeCallServer({
		send: (m) => sent.push(m),
		settings: () => ({ network: false, aiMayApprove: true }),
		onRunning: (tool) => running.push(tool),
		answer: () => {},
		runTool: async (tool, args, hooks) => {
			hooks.onProgress?.({ message: "half way" });
			if (tool === "held") {
				await new Promise<void>((r) => {
					held.release = r;
				});
			}
			return hooks.signal?.aborted ? { ok: false, error: "stopped" } : { ok: true, result: { tool, args } };
		},
	});
	const call = (id: string, tool: string): BridgeToTab => ({ type: "call", id, tool, args: { n: 1 } });
	server.handle(call("c1", "editor_state"));
	server.handle(call("c1", "editor_state")); // the same id twice runs once
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(sent, [
		{ type: "progress", id: "c1", message: "half way" },
		{ type: "result", id: "c1", ok: true, result: { tool: "editor_state", args: { n: 1 } } },
	]);
	assert.deepEqual(running, ["editor_state", null]);
	// Switched off mid-call: the call is stopped and nothing more is sent.
	server.handle(call("c2", "held"));
	await new Promise((r) => setTimeout(r, 5));
	server.stopAll();
	held.release?.();
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(sent.filter((m) => m.type === "result").length, 1);
});

test("cloudflared is used only when its download matches the pinned checksum", async () => {
	assert.match(CLOUDFLARED_VERSION, /^\d{4}\.\d+\.\d+$/);
	for (const [key, asset] of Object.entries(CLOUDFLARED_ASSETS)) {
		assert.match(asset.sha256, /^[0-9a-f]{64}$/, key);
		assert.match(cloudflaredUrl(asset), /^https:\/\/github\.com\/cloudflare\/cloudflared\/releases\/download\/\d{4}\.\d+\.\d+\/cloudflared-/);
	}
	assert.equal(cloudflaredAsset("darwin", "arm64")?.file, "cloudflared-darwin-arm64.tgz");
	assert.equal(cloudflaredAsset("win32", "x64")?.file, "cloudflared-windows-amd64.exe");
	assert.equal(cloudflaredAsset("freebsd", "x64"), null);
	assert.equal(tunnelUrlIn("2026-11-21T00:00:00Z INF |  https://quiet-river-1234.trycloudflare.com  |"), "https://quiet-river-1234.trycloudflare.com");
	assert.equal(tunnelUrlIn("INF Requesting new quick Tunnel on trycloudflare.com..."), null);
	assert.equal(tunnelUrlIn('ERR failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": timeout'), null);
	assert.deepEqual(tunnelArgs(47632), ["tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:47632"]);

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ae-tunnel-"));
	try {
		const wrong = new TextEncoder().encode("not cloudflared");
		const fetchWrong = (async () => new Response(wrong)) as unknown as typeof fetch;
		await assert.rejects(() => ensureCloudflared({ dir, platform: "linux", arch: "x64", fetch: fetchWrong }), /not the one this app expects/);
		assert.equal(fs.existsSync(path.join(dir, CLOUDFLARED_VERSION, "cloudflared")), false, "nothing is written when the checksum is wrong");
		await assert.rejects(() => ensureCloudflared({ dir, platform: "linux", arch: "x64", fetch: (async () => new Response("", { status: 503 })) as unknown as typeof fetch }), /could not be downloaded/);
		await assert.rejects(() => ensureCloudflared({ dir, platform: "freebsd", arch: "x64" }), /not available for this kind of computer/);
		assert.equal(sha256Hex(new TextEncoder().encode("abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a quick tunnel is one program with its own home, and its address is read from what it prints", async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "ae-tunnel-home-"));
	try {
		const spawned: Array<{ program: string; args: string[]; env: Record<string, string> }> = [];
		const fake = () => {
			const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: () => void; killed: boolean };
			child.stdout = new EventEmitter();
			child.stderr = new EventEmitter();
			child.killed = false;
			child.kill = () => {
				child.killed = true;
			};
			return child;
		};
		let child = fake();
		const spawn = ((program: string, args: string[], options: { env: Record<string, string> }) => {
			spawned.push({ program, args, env: options.env });
			return child;
		}) as never;
		let ended = "";
		const onExit = (reason: string) => {
			ended = reason;
		};
		const starting = startQuickTunnel({ program: "/x/cloudflared", port: 47632, home, spawn, onExit });
		child.stderr.emit("data", Buffer.from("INF Requesting new quick Tunnel on trycloudflare.com...\nINF |  https://quiet-river-1234.trycloudflare.com  |\n"));
		const tunnel = await starting;
		assert.equal(tunnel.url, "https://quiet-river-1234.trycloudflare.com");
		assert.deepEqual(spawned[0].args, ["tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:47632"]);
		assert.equal(spawned[0].env.HOME, home, "the person's own cloudflared set-up is out of reach");
		// It stopped by itself: the app is told. Stopped by the app: it is not.
		child.emit("exit", 1);
		assert.match(ended, /stopped/);
		ended = "";
		child = fake();
		const second = startQuickTunnel({ program: "/x/cloudflared", port: 47632, home, spawn, onExit });
		child.stdout.emit("data", Buffer.from("https://other-name-9.trycloudflare.com"));
		(await second).stop();
		assert.equal(child.killed, true);
		child.emit("exit", null);
		assert.equal(ended, "");
		// No address before it stops is a failure, said as one.
		child = fake();
		const third = startQuickTunnel({ program: "/x/cloudflared", port: 47632, home, spawn });
		child.emit("exit", 1);
		await assert.rejects(third, /stopped before giving an address/);
		// Cloudflare's "too many requests" (seen 2026-12-15) is asked again, then said plainly.
		const children: ReturnType<typeof fake>[] = [];
		const spawnMany = (() => {
			const c = fake();
			children.push(c);
			return c;
		}) as never;
		const busyLine = Buffer.from("ERR quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed\n");
		const retried = startQuickTunnel({ program: "/x/cloudflared", port: 47632, home, spawn: spawnMany, busyRetryMs: [0] });
		children[0].stderr.emit("data", busyLine);
		children[0].emit("exit", 1);
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(children.length, 2, "asked again after the 429");
		children[1].stderr.emit("data", Buffer.from("INF |  https://second-try-7.trycloudflare.com  |\n"));
		assert.equal((await retried).url, "https://second-try-7.trycloudflare.com");
		children.length = 0;
		const refused = startQuickTunnel({ program: "/x/cloudflared", port: 47632, home, spawn: spawnMany, busyRetryMs: [0] });
		children[0].stderr.emit("data", busyLine);
		children[0].emit("exit", 1);
		await new Promise((r) => setTimeout(r, 10));
		children[1].stderr.emit("data", busyLine);
		children[1].emit("exit", 1);
		await assert.rejects(refused, /too many requests/);
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test("the app's endpoint is off until switched on, keeps its secret out of logs, and only the app's own pages reach it", () => {
	const agent = src("desktop/src/agent.ts");
	assert.match(agent, /let saved: Saved = \{ enabled: false, secret: "" \};/);
	assert.match(agent, /fs\.writeFileSync\(file\(\), `\$\{JSON\.stringify\(saved, null, 2\)\}\\n`, \{ mode: 0o600 \}\);/);
	assert.doesNotMatch(agent, /log\([^)]*(secret|localUrl|publicUrl)/);
	for (const channel of ["agent-status", "agent-enable", "agent-tunnel", "agent-new-address", "agent-attach", "agent-from-page"]) {
		const at = Math.max(agent.indexOf(`ipcMain.handle("desktop:${channel}"`), agent.indexOf(`ipcMain.on("desktop:${channel}"`));
		assert.ok(at > 0, channel);
		assert.match(agent.slice(at, at + 220), /trustedSender\(event\)/, `${channel} checks its sender`);
	}
	// The public address needs the person's yes in the app, and is refused offline.
	assert.match(agent, /approveRemote: process\.env\.AE_DESKTOP_AGENT_APPROVE === "1" \? async \(\) => true : approveRemote,/);
	assert.match(agent, /if \(deps\?\.offline\) \{\n\t\ttunnelState = \{ state: "error", error: "This computer is offline\." \};/);
	const preload = src("desktop/src/preload.ts");
	assert.match(preload, /attach: \(\) => ipcRenderer\.send\("desktop:agent-attach"\),/);
	// The page's side makes no request: the app carries the calls.
	for (const file of ["lib/agent-bridge/desktop-link.ts", "lib/agent-bridge/serve.ts"]) {
		assert.doesNotMatch(src(file), /\bfetch\(|["'`]\/api\//, file);
	}
	assert.match(src("packages/actioneditor-editor/editor/LocalAgentSection.tsx"), /return inApp \? <DesktopAgentSection guest=\{guest\} \/> : <BrowserAgentSection guest=\{guest\} \/>;/);
	assert.match(src("packages/actioneditor-editor/editor/Toolbar.tsx"), /<DesktopAgentLink \/>/);
});
