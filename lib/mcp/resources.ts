/**
 * lib/mcp/resources.ts — MCP resources for instruction docs.
 *
 * Exposes docs/mcp/*.md as discoverable MCP resources (skill URIs).
 */

import {
	agentMcpDocs,
	extractMarkdownSection,
	listMarkdownSections,
	type McpDocMeta,
	readMcpDocMarkdownByUri,
} from "./markdown-loader";
import type { McpResourceDescriptor, McpResourceReadResult } from "./types";

/** Agent-facing skills only; human setup and inventory pages stay at /mcp/docs. */
export function listResources(): McpResourceDescriptor[] {
	return agentMcpDocs().map((doc) => toDescriptor(doc));
}

function toDescriptor(doc: McpDocMeta): McpResourceDescriptor {
	return {
		uri: doc.resourceUri,
		name: doc.name,
		description: doc.description,
		mimeType: "text/markdown",
	};
}

/**
 * Read a skill, or one section of it: `action-editor://skills/<slug>#<heading>`
 * returns that heading's section (2KB instead of the 29KB file). An unknown
 * fragment returns the whole doc with the list of section anchors on top, so
 * the next read can be precise.
 */
export function readResource(uri: string): McpResourceReadResult {
	const hash = uri.indexOf("#");
	const base = hash === -1 ? uri : uri.slice(0, hash);
	const fragment = hash === -1 ? "" : uri.slice(hash + 1);
	const full = readMcpDocMarkdownByUri(base);
	let text = full;
	if (fragment) {
		const section = extractMarkdownSection(full, fragment);
		text = section
			? section
			: `<!-- no section "${fragment}"; sections: ${listMarkdownSections(full).join(", ")} -->\n\n${full}`;
	}
	return {
		contents: [
			{
				uri,
				mimeType: "text/markdown",
				text,
			},
		],
	};
}
