/**
 * The Director's tool list for a tab with nobody signed in. The catalog an
 * account gets comes from the server (`/api/ai-director/tools`); a guest
 * cannot call that, so the browser-runtime tools (the ones a tab runs itself:
 * editor_*, clip ideas, social copy, translate) are written out at build time
 * as a static file the tab fetches. Server-only here: imports the registry.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ALL_TOOLS } from "@/lib/mcp/registry";
import { graphicsCatalogJson } from "@/lib/template/components/graphics-catalog";
import type { DirectorToolDescriptor } from "./catalog-format";

/** Where the tab fetches it from; `public/` so it is a static file, not an API route. */
export const DIRECTOR_BROWSER_TOOLS_PATH = "/generated/director-browser-tools.json";

export interface DirectorBrowserToolsFile {
	version: 1;
	tools: DirectorToolDescriptor[];
}

/**
 * Browser-runtime tools, each with its description and input schema.
 */
export function buildDirectorBrowserTools(): DirectorBrowserToolsFile {
	const tools = ALL_TOOLS.filter((t) => t.runtime === "browser")
		.map((t) => ({
			name: t.name,
			description: t.description,
			inputSchema: t.inputSchema as unknown as DirectorToolDescriptor["inputSchema"],
		}))
		.sort((a, b) => a.name.localeCompare(b.name));
	return { version: 1, tools };
}

/** The motion graphics catalog the guest editor and the in-tab Director read without the server. */
export const GRAPHICS_CATALOG_PATH = "/generated/graphics-catalog.json";

export function writeDirectorBrowserTools(root = process.cwd()): string {
	const dest = join(root, "public", DIRECTOR_BROWSER_TOOLS_PATH);
	mkdirSync(join(dest, ".."), { recursive: true });
	writeFileSync(dest, JSON.stringify(buildDirectorBrowserTools()));
	writeFileSync(join(root, "public", GRAPHICS_CATALOG_PATH), JSON.stringify(graphicsCatalogJson()));
	return dest;
}
