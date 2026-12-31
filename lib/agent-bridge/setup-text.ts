/**
 * What a person pastes into their AI app to add the bridge program.
 *
 * The program runs on their computer, so it is added as a local (stdio) MCP
 * server: a command, not an address. Claude Desktop's "Add custom connector"
 * box takes only an https:// address and refuses the command, so the steps
 * name the config file instead.
 */

import { isProjectHome } from "../site/project-home";

/** The program, and the site whose editor it opens. Left out for the project's own site: the program opens that one by itself. */
function bridgeArgs(pkg: string, site: string): string[] {
	return isProjectHome(site) ? [pkg] : [pkg, "--origin", site];
}

/** The entry for an app that keeps its MCP servers in a JSON file (Claude Desktop, Cursor). */
export function bridgeConfigJson(pkg: string, site: string): string {
	return JSON.stringify({ mcpServers: { "action-editor": { command: "npx", args: ["-y", ...bridgeArgs(pkg, site)] } } }, null, 2);
}

/** The one line that adds it to Claude Code. */
export function bridgeClaudeCodeCommand(pkg: string, site: string): string {
	return `claude mcp add action-editor -- npx -y ${bridgeArgs(pkg, site).join(" ")}`;
}

export const BRIDGE_SETUP_STEPS = {
	claudeDesktop:
		"Claude Desktop: Settings, Developer, Edit Config. Put this in claude_desktop_config.json (merge it into mcpServers if you have others), save, then quit and reopen Claude. Do not use Add custom connector: that box only takes web addresses.",
	cursor: "Cursor: the same block goes in ~/.cursor/mcp.json.",
	claudeCode: "Claude Code: run this in a terminal.",
} as const;

/** The desktop app's own address: the app is the MCP server, reached over HTTP on this computer. */
export function appClaudeCodeCommand(url: string): string {
	return `claude mcp add --transport http action-editor ${url}`;
}

/** For an app that only starts a command (Claude Desktop, Cursor): the bridge program passes everything to the app. */
export function appConfigJson(pkg: string, url: string): string {
	return JSON.stringify({ mcpServers: { "action-editor": { command: "npx", args: ["-y", pkg, "--app", url] } } }, null, 2);
}

export const APP_SETUP_STEPS = {
	claudeCode: "Claude Code: run this in a terminal.",
	claudeDesktop:
		"Claude Desktop: Settings, Developer, Edit Config. Put this in claude_desktop_config.json (merge it into mcpServers if you have others), save, then quit and reopen Claude. Cursor: the same block in ~/.cursor/mcp.json.",
	web: "claude.ai: Settings, Connectors, Add custom connector, paste the address, and choose no sign-in if asked. ChatGPT: Settings, Apps, Advanced, Developer mode, then add a connector with this address and No authentication.",
} as const;
