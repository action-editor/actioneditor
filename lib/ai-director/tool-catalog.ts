/**
 * Compact MCP catalog for the director. Names only in the prompt; a follow-up
 * asks for one tool's fields so the 27B context stays usable.
 */

import { getTool, listToolDescriptors } from "@/lib/mcp/registry";
import { catalogTextFor, type DirectorToolDescriptor, schemaTextFor } from "./catalog-format";

export function directorToolCatalog(): string {
	const tools = listToolDescriptors({
		includeLivestream: false,
		includeSupportOps: false,
	});
	return catalogTextFor(tools.map((t) => t.name));
}

export function directorToolSchemaText(name: string): string | null {
	const tool = getTool(name.trim());
	if (!tool) return null;
	return schemaTextFor({
		name: tool.name,
		description: tool.description,
		inputSchema: tool.inputSchema as unknown as DirectorToolDescriptor["inputSchema"],
	});
}
