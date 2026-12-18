"use client";

import { useEffect, useRef } from "react";

/**
 * Calls `fn` every `intervalMs` while the page is on screen, and once when it
 * comes back on screen after a wait of at least `intervalMs`. A hidden tab asks
 * nothing. This is how a page learns of changes made on another device, by an
 * agent or by a teammate: there is no socket.
 *
 * `fn` is not called on mount: callers load their data themselves and use this
 * only to stay current. Pass `enabled: false` (or a null interval) to stop.
 */
export function useVisiblePoll(fn: () => void, intervalMs: number | null, enabled = true): void {
	const fnRef = useRef(fn);
	fnRef.current = fn;

	useEffect(() => {
		if (!enabled || intervalMs == null || typeof document === "undefined") return;
		let last = Date.now();
		const run = () => {
			last = Date.now();
			fnRef.current();
		};
		const timer = setInterval(() => {
			if (document.visibilityState === "visible") run();
		}, intervalMs);
		const onVisible = () => {
			if (document.visibilityState === "visible" && Date.now() - last >= intervalMs) run();
		};
		document.addEventListener("visibilitychange", onVisible);
		return () => {
			clearInterval(timer);
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, [enabled, intervalMs]);
}
