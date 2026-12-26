/**
 * table-write.ts — The table a run imports, kept on the pipeline.
 *
 * In a person's tab the pipeline drawer saves the whole Generate section after
 * every change, so a spreadsheet an AI app imports is kept. The hidden Generate
 * section on a machine's page has no drawer around it: it sends just the import
 * (PATCH /api/pipeline-configs `mergeTable`), and the server adds it to the
 * group as it is stored at that moment. Sending the section whole from there
 * would undo what a person changed meanwhile.
 */

import {
	addMergeImport,
	deleteMergeImport,
	ensureGroupMergeImports,
	type MergeImport,
	normalizeMergeImport,
} from "./merge-imports";
import { patchGroup } from "./template-groups";
import { type BulkGenerateConfig, normalizeBulkGenerate } from "./types";

export interface MergeTableWrite {
	/** The video group whose table it is. */
	groupId: string;
	/** The table to add and check. Earlier ones stay, unchecked; the same id again replaces it. */
	addImport: MergeImport;
}

/** The write as it came in a request, or null when it is not one. */
export function parseMergeTableWrite(raw: unknown): MergeTableWrite | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const r = raw as Record<string, unknown>;
	const groupId = typeof r.groupId === "string" ? r.groupId.trim() : "";
	const addImport = normalizeMergeImport(r.addImport);
	return groupId && addImport ? { groupId, addImport } : null;
}

/**
 * The settings with the import in its group, or null when the group is no
 * longer in the pipeline. Nothing else changes: not the other groups, not which
 * one is selected. Throws when the group would hold more rows than allowed.
 */
export function writeMergeTable(
	stored: BulkGenerateConfig | Record<string, unknown> | null | undefined,
	write: MergeTableWrite,
): BulkGenerateConfig | null {
	const config = normalizeBulkGenerate(stored as BulkGenerateConfig | null | undefined);
	const group = (config.groups ?? []).find((g) => g.id === write.groupId);
	if (!group) return null;
	const others = deleteMergeImport(ensureGroupMergeImports(group), write.addImport.id);
	return patchGroup(config, group.id, {
		mergeImports: addMergeImport(others, write.addImport, { selectOnly: true }),
	});
}
