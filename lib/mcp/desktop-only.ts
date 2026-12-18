/**
 * Tools that read the user's own browser: disk, provider cookies, or IndexedDB.
 * A phone, a headless worker, and the Salad editor images cannot run them.
 */

export const DESKTOP_ONLY_TOOLS = new Set([
	"source_rechunk",
	"provider_browse",
	"product_lab_list_local_documents",
	"product_lab_attach_local_document",
]);

export function isDesktopOnlyTool(tool: string): boolean {
	return DESKTOP_ONLY_TOOLS.has(tool);
}

export function desktopOnlyRefusal(tool: string): string {
	if (tool === "provider_browse") {
		return "Do not call provider_browse. It only runs in the user's own desktop browser — it uses that browser's HighLevel session. No capable tab is open. Ask them to open the app on a computer, then try again. Do not send this to a cloud worker.";
	}
	if (
		tool === "product_lab_list_local_documents" ||
		tool === "product_lab_attach_local_document"
	) {
		return `Do not call ${tool}. It only runs in the user's own desktop browser — those documents live in that browser's IndexedDB. No capable tab is open. Ask them to open the app on a computer, then try again. Do not send this to a cloud worker.`;
	}
	return "Do not call source_rechunk. It only runs in the user's own desktop browser — it cuts the file on their disk. No capable tab is open. Ask them to open the app on a computer, then try again. Do not send this to a cloud worker.";
}
