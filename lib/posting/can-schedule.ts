/**
 * What a page asks before it offers a time for a post: which of the picked
 * accounts can only be posted to now. The flag is the publisher's
 * `scheduling.supported` (./types.ts), sent as `can_schedule` by
 * GET /api/social-connections and the `social_accounts_list` tool. The server
 * refuses such a schedule too (./schedule-check.ts).
 *
 * Pure, and safe for client code: it imports nothing.
 */

/** A connection row's `can_schedule` as the flag pages carry. Absent (an older answer) reads as true. */
export function canScheduleFlag(row: { can_schedule?: boolean | null }): boolean {
	return row.can_schedule !== false;
}

/** The accounts among `selectedIds` that cannot be given a later time; empty when the post can be scheduled. */
export function cannotScheduleAmong<T extends { id: string; canSchedule?: boolean }>(
	accounts: readonly T[],
	selectedIds: readonly string[],
): T[] {
	const picked = new Set(selectedIds);
	return accounts.filter((a) => picked.has(a.id) && a.canSchedule === false);
}
