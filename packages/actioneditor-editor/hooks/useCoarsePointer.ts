import { useSyncExternalStore } from "react";

/**
 * Whether the main pointer is a finger: the CSS media query `(pointer: coarse)`,
 * the one behind Tailwind's `pointer-coarse:` variant. It follows changes, so
 * switching DevTools' touch emulation on or off updates what reads it.
 */
const COARSE_POINTER_QUERY = "(pointer: coarse)";

function subscribe(onChange: () => void): () => void {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
		return () => {};
	}
	const query = window.matchMedia(COARSE_POINTER_QUERY);
	query.addEventListener("change", onChange);
	return () => query.removeEventListener("change", onChange);
}

function getSnapshot(): boolean {
	return (
		typeof window !== "undefined" &&
		typeof window.matchMedia === "function" &&
		window.matchMedia(COARSE_POINTER_QUERY).matches
	);
}

export function useCoarsePointer(): boolean {
	return useSyncExternalStore(subscribe, getSnapshot, () => false);
}
