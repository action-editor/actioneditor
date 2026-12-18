/**
 * The order of a pipeline's approved posts that have no time yet (the bar's
 * "Waiting for a time" list). The first one takes the next free posting time:
 * "Fit into posting times" places them in this order, and so does
 * queue_auto_schedule. Dragging a row, or its Move up / Move down, changes the
 * order (POST /api/pipeline-queue/reorder with `positionsOnly`), which is
 * `pipeline_queue.queue_position`. Pure.
 */

/** `ids` with `movedId` taken out and put where `targetId` is. Unchanged when either is missing or they are the same. */
export function moveBefore(ids: readonly string[], movedId: string, targetId: string): string[] {
	const from = ids.indexOf(movedId);
	const to = ids.indexOf(targetId);
	if (from < 0 || to < 0 || from === to) return [...ids];
	const next = ids.filter((id) => id !== movedId);
	// Dropped on a row below: it lands after that row, as a drag reads.
	next.splice(to, 0, movedId);
	return next;
}

/** `ids` with `id` moved one place up (-1) or down (+1); unchanged at an end. */
export function moveBy(ids: readonly string[], id: string, step: -1 | 1): string[] {
	const from = ids.indexOf(id);
	const to = from + step;
	if (from < 0 || to < 0 || to >= ids.length) return [...ids];
	const next = [...ids];
	[next[from], next[to]] = [next[to], next[from]];
	return next;
}

/**
 * The ids to write, in order: the asked order limited to rows that are really
 * waiting in this pipeline, followed by any waiting row the caller left out
 * (its list was a moment old), so no two rows share a position.
 */
export function waitingOrderToWrite(asked: readonly string[], waitingInQueueOrder: readonly string[]): string[] {
	const waiting = new Set(waitingInQueueOrder);
	const seen = new Set<string>();
	const out: string[] = [];
	for (const id of asked) {
		if (!waiting.has(id) || seen.has(id)) continue;
		seen.add(id);
		out.push(id);
	}
	for (const id of waitingInQueueOrder) if (!seen.has(id)) out.push(id);
	return out;
}
