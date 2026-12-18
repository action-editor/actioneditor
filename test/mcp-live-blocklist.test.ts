import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ALL_TOOLS } from "../lib/mcp/registry";
import {
	isMcpLiveBlockedTool,
	MCP_LIVE_BLOCKED_TOOLS,
} from "../lib/mcp/live-blocklist";

const ROOT = process.cwd();

const REQUIRED = [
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
];

{
	for (const name of REQUIRED) {
		assert.ok(
			MCP_LIVE_BLOCKED_TOOLS.includes(
				name as (typeof MCP_LIVE_BLOCKED_TOOLS)[number],
			),
			`${name} must stay on the live-audit blocklist`,
		);
		assert.equal(isMcpLiveBlockedTool(name), true);
		assert.ok(
			ALL_TOOLS.some((t) => t.name === name),
			`${name} is on the blocklist but missing from ALL_TOOLS`,
		);
	}
}

{
	const caller = readFileSync(join(ROOT, "scripts/mcp-audit-call.mjs"), "utf8");
	for (const name of REQUIRED) {
		assert.ok(
			caller.includes(`"${name}"`),
			`scripts/mcp-audit-call.mjs must refuse ${name}`,
		);
	}
	assert.ok(
		/MCP_KEY is required/.test(caller),
		"the audit caller asks for a key of its own",
	);
}

{
	// The caller works against whichever site runs this app: no site and no key of ours is built in.
	const tool = readFileSync(join(ROOT, "scripts/mcptool.mjs"), "utf8");
	assert.ok(!/\bec_[0-9a-f]{16,}/.test(tool), "scripts/mcptool.mjs must not hold an API key");
	const hosts = [...tool.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)].map((m) => m[1].toLowerCase());
	const ours = hosts.filter((h) => h !== "your-site.example");
	assert.deepEqual(ours, [], "scripts/mcptool.mjs must not name a site: it takes --site, MCP_URL, MCP_SITE or AE_DEV_SITE");
}

console.log("mcp-live-blocklist: all assertions passed");
