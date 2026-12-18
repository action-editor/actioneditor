import type { KeyboardEvent } from "react";

/**
 * Keyboard twin of an onClick on an element that cannot be a real <button>
 * (it holds other controls, or it is a timeline/grid cell with its own role).
 * Enter and Space run the handler, as they would on a button; Space's page
 * scroll is suppressed. Keys from a nested input or button are left alone, so
 * typing in a child field never fires the row.
 *
 *   <div role="button" tabIndex={0} onClick={open} onKeyDown={activateOnKey(open)}>
 */
export function activateOnKey<E extends Element>(handler: (event: KeyboardEvent<E>) => void) {
	return (event: KeyboardEvent<E>) => {
		if (event.key !== "Enter" && event.key !== " ") return;
		if (event.target !== event.currentTarget) return;
		event.preventDefault();
		handler(event);
	};
}
