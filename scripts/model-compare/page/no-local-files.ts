/**
 * Stands in for packages/actioneditor-editor/services/local-sources.ts: the test
 * page has no files of its own. A case names the files the model is told about.
 * The rest of that module is the real one, on this page's own empty storage.
 */

export * from "../../../packages/actioneditor-editor/services/local-sources";

export async function listLocalSources(): Promise<[]> {
	return [];
}
