/**
 * Editor boxes share one line of Chrome slots. A new user takes a free slot.
 * When every slot is taken, they take the seat of the occupant who has gone
 * the longest since an edit. A user who was just bumped does not sit back down
 * in the seat of the person who bumped them, and a browser export in progress
 * is never the seat that gets taken.
 */

import { isRenderLaneTool } from "@/lib/mcp/job-queue";

export type EditorSeat = {
	userId: string;
	instanceId: string;
	assignedAt: number;
	/** When this user last edited. Missing means no edit has been recorded. */
	lastEditAt: number | null;
};

export function browserExportInProgress(tool: string | null | undefined): boolean {
	return typeof tool === "string" && isRenderLaneTool(tool);
}

/**
 * The seat a new user may take. Rendering seats stay. Seats taken at or after
 * `seatedAfter` stay too: that is the person who just bumped this user.
 */
export function pickEditorBumpVictim(opts: {
	seats: readonly EditorSeat[];
	renderingUserIds: ReadonlySet<string>;
	seatedAfter?: number | null;
}): EditorSeat | null {
	const seatedAfter = opts.seatedAfter ?? null;
	const candidates = opts.seats.filter((seat) => {
		if (opts.renderingUserIds.has(seat.userId)) return false;
		if (seatedAfter != null && seat.assignedAt >= seatedAfter) return false;
		return true;
	});
	candidates.sort((a, b) => {
		const ae = a.lastEditAt ?? 0;
		const be = b.lastEditAt ?? 0;
		if (ae !== be) return ae - be;
		return a.assignedAt - b.assignedAt;
	});
	return candidates[0] ?? null;
}

/**
 * A bumped user's older jobs stay resumable, but they do not jump the line
 * until a request arrives after the bump.
 */
export function editorRequestIsFresh(
	newestJobAt: number,
	bumpedAt: number | null,
): boolean {
	if (bumpedAt == null) return true;
	return newestJobAt > bumpedAt;
}

/** 0 = just requested after a bump (first). 1 = everyone else. 2 = bumped, no new request. */
export function editorWaiterRank(
	newestJobAt: number,
	bumpedAt: number | null,
): number {
	if (bumpedAt == null) return 1;
	return newestJobAt > bumpedAt ? 0 : 2;
}
