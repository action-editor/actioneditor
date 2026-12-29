/** Said in the page when a post, or what is to run later, changed here: the lists that show them read again. */
export const UPCOMING_CHANGED_EVENT = "ae:upcoming-changed";

export function postsChanged(): void {
	if (typeof window !== "undefined") window.dispatchEvent(new Event(UPCOMING_CHANGED_EVENT));
}

/** Calls `fn` each time that is said. Returns the way to stop, as an effect does. */
export function onPostsChanged(fn: () => void): () => void {
	const run = () => fn();
	window.addEventListener(UPCOMING_CHANGED_EVENT, run);
	return () => window.removeEventListener(UPCOMING_CHANGED_EVENT, run);
}
