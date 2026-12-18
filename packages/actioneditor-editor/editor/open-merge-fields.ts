/** Ask the Generate tab to open Merge fields for a group that was just created. */

type Listener = (groupId: string) => void;

let listener: Listener | null = null;

export function registerOpenMergeFields(fn: Listener | null): void {
	listener = fn;
}

export function requestOpenMergeFields(groupId: string): void {
	const id = groupId.trim();
	if (!id) return;
	listener?.(id);
}
