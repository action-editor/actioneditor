/**
 * Web-app modules that a file shared with the desktop check loads with the
 * app's "@/" alias. This check has no such alias and must not follow the
 * import (the web app's own types are checked by the repo-wide tsc, which
 * leaves desktop/ out), so only the part used is described here.
 */
declare module "@/lib/browser-ai/model-manager" {
	/** lib/desktop/machine-fallback.ts: a notice shown in the app's AI status. */
	export function _noticeFromOutside(notice: { kind: string; message: string }): void;
}

// lib/desktop/plugin-docs-page.ts: the /plugins/docs page's reader, a web-app file.
declare module "@/lib/build/repo-files" {
	export function readRepoFile(relativePath: string): string;
}
declare module "@/lib/mcp/render-markdown" {
	export function renderMarkdownToHtml(markdown: string): string;
}
