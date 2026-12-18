/**
 * What the timeline says to a screen reader after an edit:
 * React Aria's live announcer, polite, so
 * it never interrupts and never moves the focus.
 */
import { announce } from "@react-aria/live-announcer";

/** How long after the last key of a held key the result is read. */
const SETTLE_MS = 250;

let timer: ReturnType<typeof setTimeout> | null = null;

export function announceEdit(text: string): void {
	if (text) announce(text, "polite");
}

/**
 * Say the result of an edit a held key repeats (a nudge, a trim): once, after
 * the key rests. `text` is called then, so it reads where the clip ended up.
 */
export function announceEditSoon(text: () => string | null | undefined): void {
	if (timer) clearTimeout(timer);
	timer = setTimeout(() => {
		timer = null;
		announceEdit(text() ?? "");
	}, SETTLE_MS);
}
