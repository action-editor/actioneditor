/**
 * The Space's MCP endpoint (workers/browser-editor-space/node-direct/panel/mcp.ts) against the official MCP
 * client (Streamable HTTP), with a fake panel behind it: connect (key in the address, or as a Bearer header),
 * list tools, call one, read a job's status; a wrong key cannot connect.
 *
 *   npx tsx scripts/node-link/space-mcp-sdk-check.ts
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SpaceMcp } from "../../workers/browser-editor-space/node-direct/panel/mcp";
import { McpKeys } from "../../workers/browser-editor-space/node-direct/panel/mcp-keys";
import type { PanelRun } from "../../workers/browser-editor-space/node-direct/panel/panel";

async function main() {
	const keys = new McpKeys(fs.mkdtempSync(path.join(os.tmpdir(), "mcpsdk-")), { SPACE_SIGNING_SECRET: "s" }, () => {});
	const { key } = await keys.create("sdk check");
	const runs: PanelRun[] = [];
	let base = "";
	const mcp = new SpaceMcp(
		{
			get publicUrl() {
				return base;
			},
			startRun: (recipe, values) => {
				const run: PanelRun = { id: "01SDKCHECK0000000000000000", recipe, title: recipe, state: "done", step: 1, steps: 1, label: "Done", progress: 1, createdAt: Date.now(), files: [], text: `translated: ${values.text}` };
				runs.unshift(run);
				return { id: run.id };
			},
			findRun: (id) => runs.find((r) => r.id === id),
			recentRuns: () => runs,
			cancelRun: () => false,
			addFile: async () => {
				throw new Error("not used");
			},
			sendFile: async () => false,
			log: () => {},
		},
		keys,
	);
	const server = http.createServer(async (req, res) => {
		if (!(await mcp.handle(req, res, new URL(req.url ?? "/", base)))) {
			res.writeHead(404);
			res.end();
		}
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	let failed = 0;
	const check = (ok: boolean, what: string) => {
		console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
		if (!ok) failed++;
	};
	const ways: [string, URL, RequestInit | undefined][] = [
		["key in the address", new URL(`${base}/mcp/${key}`), undefined],
		["key as a Bearer header", new URL(`${base}/mcp`), { headers: { authorization: `Bearer ${key}` } }],
	];
	for (const [how, url, init] of ways) {
		const client = new Client({ name: "sdk-check", version: "1.0.0" });
		await client.connect(new StreamableHTTPClientTransport(url, init ? { requestInit: init } : undefined));
		check(client.getServerVersion()?.name === "action-editor-space", `${how}: connected (${client.getServerVersion()?.name})`);
		const tools = await client.listTools();
		check(tools.tools.length === 9, `${how}: ${tools.tools.length} tools: ${tools.tools.map((t) => t.name).join(", ")}`);
		const r = (await client.callTool({ name: "translate", arguments: { text: "Hello", target: "es" } })) as { structuredContent?: { state?: string; text?: string } };
		check(r.structuredContent?.state === "done" && r.structuredContent.text === "translated: Hello", `${how}: translate → ${JSON.stringify(r.structuredContent)?.slice(0, 80)}`);
		const st = (await client.callTool({ name: "job_status", arguments: { job_id: "01SDKCHECK0000000000000000", wait_seconds: 0 } })) as { structuredContent?: { state?: string } };
		check(st.structuredContent?.state === "done", `${how}: job_status`);
		await client.close();
	}
	const bad = new Client({ name: "sdk-check", version: "1.0.0" });
	const refused = await bad.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/aemcp_nope`))).then(
		() => false,
		() => true,
	);
	check(refused, "a wrong key cannot connect");
	server.close();
	console.log(failed ? `${failed} FAILED` : "all passed");
	process.exit(failed ? 1 : 0);
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
