/**
 * Folding a tool server's tools in beside the plugins': the same names (`plugin_<short id>_<tool>`), the same
 * limits (8 per server, 2 KB each, 32 in all) and the same switches as a tool
 * a plugin's own code registers (lib/desktop/plugin-tools.ts).
 *
 * A server is a stranger: it may list two hundred tools, name them in ways
 * the catalogue cannot hold, or describe one in ten kilobytes. Nothing it
 * lists is refused outright. `planToolServerTools` sorts what it listed into
 * the tools that are folded in and the ones that are shown in Settings →
 * Plugins but cannot be switched on, each with the reason
 * (`ToolServerSkipReason`, worded by the tab in every language).
 *
 * Pure, and safe in the page and in Node. Tested in
 * test/plugin-tool-server-tools.test.ts.
 */
import { isPluginToolName, PLUGIN_MAX_TOOLS, PLUGIN_MAX_TOOLS_TOTAL, PLUGIN_TOOL_MAX_BYTES, pluginToolName } from "./plugin-manifest";
import { checkPluginToolSchema, PLUGIN_TOOL_DESCRIPTION_MIN, type PluginTool, PluginToolError, type PluginToolSchema, pluginToolBytes } from "./plugin-tools";

/** A tool as a server listed it, cut to size by the app's main process. */
export interface ToolServerListedTool {
	/** The server's own name for it. */
	name: string;
	description: string;
	/** Null when the schema was too large to pass on at all. */
	inputSchema: unknown;
}

/**
 * Why a listed tool is not folded in:
 * - `perServer`: the server's first 8 usable tools are in, this is a later one;
 * - `total`: 32 plugin tools are in already;
 * - `size`: its description and schema are over 2 KB;
 * - `schema`: its arguments are not written as named fields the catalogue can check;
 * - `name`: its name cannot be turned into a tool name;
 * - `duplicate`: another tool of this server already has the name it would get.
 */
export type ToolServerSkipReason = "perServer" | "total" | "size" | "schema" | "name" | "duplicate";

/** One row for Settings → Plugins: every tool the server listed, folded in or not. */
export interface ToolServerToolRow {
	remoteName: string;
	description: string;
	/** The name the AI calls it by; null when it has none (`name`, `duplicate`). */
	name: string | null;
	/** Why it is not folded in; absent when it is. */
	reason?: ToolServerSkipReason;
}

export interface ToolServerPlan {
	/** The tools to put in the page's list, in the server's order. */
	tools: PluginTool[];
	rows: ToolServerToolRow[];
}

/** The least of a description kept when one is shortened to fit the size limit. */
const DESCRIPTION_KEEP = 80;

/**
 * A server's name for a tool as the name a plugin tool has: lower case,
 * digits and `_`, starting with a letter, 32 characters at most. `getWeather`
 * is `getweather`, `ask-question` is `ask_question`. Null when nothing usable
 * is left.
 */
export function localToolName(remote: string): string | null {
	const name = remote
		.toLowerCase()
		.replace(/[^a-z0-9_]+/g, "_")
		.replace(/_+/g, "_")
		.replace(/^[^a-z]+/, "")
		.slice(0, 32)
		.replace(/_+$/, "");
	return isPluginToolName(name) ? name : null;
}

/** The schema a server gave, as the one shape the catalogue takes; null when it is not that shape. */
function fittedSchema(schema: unknown): PluginToolSchema | null {
	if (schema === null || schema === undefined) return null;
	if (typeof schema !== "object" || Array.isArray(schema)) return null;
	const given = schema as Record<string, unknown>;
	if (given.type !== undefined && given.type !== "object") return null;
	// `$schema`, `title` and the like at the top say nothing a model needs. Inside a field they are checked as written.
	const kept: Record<string, unknown> = { type: "object" };
	if (given.properties !== undefined) kept.properties = given.properties;
	if (Array.isArray(given.required) && given.properties && typeof given.properties === "object") {
		kept.required = given.required.filter((name) => typeof name === "string" && Object.hasOwn(given.properties as object, name));
	}
	if (typeof given.additionalProperties === "boolean") kept.additionalProperties = given.additionalProperties;
	try {
		return checkPluginToolSchema(kept);
	} catch (err) {
		if (err instanceof PluginToolError) return null;
		throw err;
	}
}

function utf8Bytes(text: string): number {
	return new TextEncoder().encode(text).length;
}

/** The description cut so that it and the schema fit in the limit; null when even a short one does not. */
function fittedDescription(description: string, schema: PluginToolSchema): string | null {
	if (pluginToolBytes(description, schema) <= PLUGIN_TOOL_MAX_BYTES) return description;
	const room = PLUGIN_TOOL_MAX_BYTES - pluginToolBytes("", schema) - utf8Bytes("…");
	if (room < DESCRIPTION_KEEP) return null;
	// Counted in bytes: a description in another script is several bytes a character.
	let cut = description.slice(0, room);
	while (cut.length > 0 && utf8Bytes(cut) > room) cut = cut.slice(0, cut.length - Math.max(1, Math.ceil((utf8Bytes(cut) - room) / 4)));
	// Not half of a character that is written as a pair.
	if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
	return cut.length >= DESCRIPTION_KEEP / 2 ? `${cut.trimEnd()}…` : null;
}

/**
 * What a server listed, sorted into the tools that are folded in and the ones
 * that are only shown. `others` is every plugin tool on the page that is not
 * this server's: the 32 in all is counted against them.
 */
export function planToolServerTools(others: readonly PluginTool[], server: { id: string; name: string }, listed: readonly ToolServerListedTool[]): ToolServerPlan {
	const tools: PluginTool[] = [];
	const rows: ToolServerToolRow[] = [];
	const taken = new Set(others.map((tool) => tool.name));
	const outside = others.filter((tool) => tool.pluginId !== server.id).length;
	let usable = 0;
	for (const item of listed) {
		const remoteName = typeof item.name === "string" ? item.name : "";
		const said = typeof item.description === "string" ? item.description.trim().replace(/\s+/g, " ") : "";
		const row: ToolServerToolRow = { remoteName, description: said, name: null };
		rows.push(row);
		const local = localToolName(remoteName);
		if (!local) {
			row.reason = "name";
			continue;
		}
		const full = pluginToolName(server.id, local);
		if (taken.has(full)) {
			row.reason = "duplicate";
			continue;
		}
		row.name = full;
		const schema = fittedSchema(item.inputSchema);
		if (!schema) {
			row.reason = item.inputSchema === null ? "size" : "schema";
			continue;
		}
		// A model picks a tool by what it says it does: one that says nothing is named by its name.
		const description = fittedDescription(said.length >= PLUGIN_TOOL_DESCRIPTION_MIN ? said : `The tool "${remoteName}" of this tool server. ${said}`.trim(), schema);
		if (description === null) {
			row.reason = "size";
			continue;
		}
		// Counted over every tool that could have been folded in: the ninth is over the server's own limit whatever else is full.
		usable++;
		if (usable > PLUGIN_MAX_TOOLS) {
			row.reason = "perServer";
			continue;
		}
		if (outside + tools.length >= PLUGIN_MAX_TOOLS_TOTAL) {
			row.reason = "total";
			continue;
		}
		taken.add(full);
		tools.push({ pluginId: server.id, pluginName: server.name, tool: local, name: full, description, inputSchema: schema, kind: "server", remoteName });
	}
	return { tools, rows };
}

/** A tool server's answer to one call, as the main process hands it to the page (lib/tool-servers/client.ts, cut down). */
export interface ToolServerCallResult {
	isError: boolean;
	text: string;
	structured?: unknown;
	links: { uri: string; name?: string }[];
	truncated: boolean;
	omitted: string[];
}

/**
 * The answer as the one value a model is shown (`wrapPluginToolOutput` then
 * says whose words they are): the text alone when that is all there is,
 * otherwise the parts by name.
 */
export function toolServerOutput(result: ToolServerCallResult): unknown {
	const extras = result.isError || result.structured !== undefined || result.links.length > 0 || result.truncated || result.omitted.length > 0;
	if (!extras) return result.text;
	return {
		// The tool ran and said it failed: that is its answer, and the model should read it as one.
		...(result.isError ? { failed: true } : {}),
		...(result.text ? { text: result.text } : {}),
		...(result.structured !== undefined ? { structured: result.structured } : {}),
		...(result.links.length ? { links: result.links } : {}),
		...(result.truncated ? { truncated: true } : {}),
		...(result.omitted.length ? { leftOut: result.omitted } : {}),
	};
}
