#!/usr/bin/env node
/**
 * Safe MCP caller for live audits. Refuses the posting / fleet-mutation
 * blocklist, backs off on HTTP 429, and sleeps between calls.
 *
 *   MCP_URL=… MCP_KEY=… node scripts/mcp-audit-call.mjs <tool> '<json-args>'
 *   node scripts/mcp-audit-call.mjs --sleep-ms 2000 <tool> '{}'
 *
 * Do not commit keys. MCP_KEY must be set in the environment for an audit:
 * this script does not take the one in .env.local, which mcptool.mjs reads.
 */
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MCPTOOL = join(ROOT, "scripts/mcptool.mjs");

const BLOCKED = new Set([
	"queue_post_now",
	"queue_schedule",
	"queue_auto_schedule",
	"queue_approve",
	"queue_set_platform_settings",
	"schedule_set_rules",
	"livestream_start",
	"livestream_stop",
	"livestream_speak",
	"worker_rtmp",
	"worker_dedicate",
	"worker_cordon",
	"worker_chrome_reload",
	"worker_rent",
]);

const argv = process.argv.slice(2);
let sleepMs = Number(process.env.MCP_AUDIT_SLEEP_MS || 1500);
if (argv[0] === "--sleep-ms") {
	sleepMs = Number(argv[1]);
	argv.splice(0, 2);
}
const [tool, argsJson] = argv;

if (!process.env.MCP_KEY) {
	console.error("MCP_KEY is required in the environment for an audit");
	process.exit(2);
}

if (!tool || tool.startsWith("-")) {
	console.error(
		"usage: mcp-audit-call.mjs [--sleep-ms N] <tool> '<json-args>'",
	);
	process.exit(1);
}

if (BLOCKED.has(tool)) {
	console.error(
		JSON.stringify({
			ok: false,
			blocked: true,
			tool,
			error: "blocked by mcp-audit-call live blocklist",
		}),
	);
	process.exit(3);
}

function sleep(ms) {
	return new Promise((r) => setTimeout(r, ms));
}

function runMcptool(name, json) {
	return new Promise((resolve) => {
		const child = spawn(
			process.execPath,
			[MCPTOOL, name, json ?? "{}"],
			{
				env: process.env,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (c) => {
			stdout += c;
		});
		child.stderr.on("data", (c) => {
			stderr += c;
		});
		child.on("close", (code) => {
			resolve({ code, stdout, stderr });
		});
	});
}

if (sleepMs > 0) await sleep(sleepMs);

const maxAttempts = 4;
let last = { code: 1, stdout: "", stderr: "" };
for (let attempt = 1; attempt <= maxAttempts; attempt++) {
	last = await runMcptool(tool, argsJson);
	const text = `${last.stdout}\n${last.stderr}`;
	const rateLimited =
		/429/.test(text) || /rate.?limit/i.test(text) || /too many requests/i.test(text);
	if (!rateLimited) break;
	await sleep(Math.min(8000, 1500 * 2 ** (attempt - 1)));
}

process.stdout.write(last.stdout);
if (last.stderr) process.stderr.write(last.stderr);
process.exit(last.code ?? 1);
