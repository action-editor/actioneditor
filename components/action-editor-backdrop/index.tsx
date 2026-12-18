"use client";

import dynamic from "@/src/web/dynamic";
import { useCallback, useEffect, useState } from "react";
import { canRunLiveEditor } from "./can-run-live-editor";

const GuestEditor = dynamic(() => import("./guest-editor"), { ssr: false });

export const ACTION_EDITOR_POSTER = "/action-editor-demo/poster.jpg";

/**
 * The real editor, signed out and playing a demo, behind the actioneditor.com
 * sign-up card. Starts after first paint so the card never waits on it, and
 * fades in once it is playing. Never interactive (`inert`, no pointer events).
 */
export function ActionEditorBackdrop() {
	const [live, setLive] = useState(false);
	const [shown, setShown] = useState(false);

	useEffect(() => {
		if (!canRunLiveEditor()) return;
		const start = () => setLive(true);
		const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number };
		if (w.requestIdleCallback) w.requestIdleCallback(start, { timeout: 2000 });
		else setTimeout(start, 300);
	}, []);

	const onReady = useCallback(() => setShown(true), []);

	return (
		<div
			aria-hidden="true"
			inert
			data-action-editor-backdrop={live ? (shown ? "playing" : "loading") : "poster"}
			className="pointer-events-none fixed inset-0 z-0 overflow-hidden select-none"
		>
			<div
				className="absolute inset-0 bg-cover bg-top"
				style={{ backgroundImage: `url(${ACTION_EDITOR_POSTER})` }}
			/>
			{live ? (
				// `isolate` keeps the editor's own z-indexes inside this layer, so
				// the dimming below covers all of it.
				<div
					className={`dark absolute inset-0 isolate bg-gray-1 transition-opacity duration-700 ${shown ? "opacity-100" : "opacity-0"}`}
				>
					<GuestEditor onReady={onReady} />
				</div>
			) : null}
			<div
				className="absolute inset-0 z-1 bg-black/60 backdrop-blur-[2px]"
			/>
		</div>
	);
}
