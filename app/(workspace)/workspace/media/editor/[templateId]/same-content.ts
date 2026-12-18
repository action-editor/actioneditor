/** The last value seen, the value handed out for it, and its content (null when it has none to compare). */
export type SameContentMemo<T> = { input: T; output: T; key: string | null };

/**
 * Hand out the earlier object while a new one has the same content.
 *
 * The editor page can give its host the template again with nothing changed:
 * a Server Action that writes a cookie re-renders the page, and the edit
 * arrives as a new object. The editor load is keyed on the object it gets, so
 * keeping the earlier one stops a second load of the same template (measured
 * 2026-11-06: every signed-in load ran the whole editor load twice, the second
 * about half a second after the first, with two copies of each video in
 * memory, which a phone cannot spare). A different edit is a new object, and
 * loads.
 *
 * The content is read when an object first arrives, before the load can
 * change it. A value that cannot be read as JSON is always new, as before.
 */
export function keepSameContent<T>(last: SameContentMemo<T> | null, value: T): SameContentMemo<T> {
	if (last && last.input === value) return last;
	const key = contentKey(value);
	if (last && key !== null && last.key === key) return { input: value, output: last.output, key };
	return { input: value, output: value, key };
}

function contentKey(value: unknown): string | null {
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		return null;
	}
}
