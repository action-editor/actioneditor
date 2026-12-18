/**
 * Tools a live MCP audit (or weekly Cloud Agent sweep) must never call.
 * Social publish, GHL planner sync, livestream outbound, fleet mutation, and a
 * generation paid from a person's own AI account.
 */

export const MCP_LIVE_BLOCKED_TOOLS = [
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
	// Spends money in the person's own HeyGen or Higgsfield account.
	"ai_account_generate",
	// Calls a tool on the person's own tool server, which may spend their money at that vendor.
	"tool_server_call",
] as const;

export type McpLiveBlockedTool = (typeof MCP_LIVE_BLOCKED_TOOLS)[number];

export const MCP_LIVE_BLOCKED_TOOL_SET: ReadonlySet<string> = new Set(
	MCP_LIVE_BLOCKED_TOOLS,
);

export function isMcpLiveBlockedTool(name: string): boolean {
	return MCP_LIVE_BLOCKED_TOOL_SET.has(name);
}
