/**
 * The public page for plugin authors: docs/PLUGINS.md rendered at
 * /plugins/docs (src/routes/plugins/docs.tsx). The repository is private, so this page is
 * the address the npm package (packages/plugin-sdk-types) links to.
 *
 * The file is read through lib/build/repo-files.ts, so it is listed in
 * `RUNTIME_FILES` (vite.config.mts).
 */
import { PROJECT_HOME } from "../site/project-home";
import { readRepoFile } from "@/lib/build/repo-files";
import { renderMarkdownToHtml } from "@/lib/mcp/render-markdown";

export const PLUGIN_DOCS_FILE = "docs/PLUGINS.md";
export const PLUGIN_DOCS_URL = `${PROJECT_HOME}/plugins/docs`;

export function readPluginDocsHtml(): string {
	return renderMarkdownToHtml(readRepoFile(PLUGIN_DOCS_FILE));
}
