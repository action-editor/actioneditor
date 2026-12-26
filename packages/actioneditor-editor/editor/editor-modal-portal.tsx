"use client";

import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * Escape the editor workspace stacking context (`relative z-20`). The timeline
 * resize handle is a later sibling at the same z-index, so a `fixed z-50`
 * dialog still paints underneath that bar unless it is on `document.body`.
 *
 * `openreel-editor` is required on the portaled root: `--or-*` tokens are
 * scoped to that class (`app/globals.css`). Without it, `bg-background` is
 * `var(--or-bg, transparent)` and the timeline / resize chrome bleed through
 * the card.
 */
export const EDITOR_MODAL_OVERLAY_CLASS =
	"openreel-editor fixed inset-0 z-(--layer-modal) flex items-center justify-center bg-black/40 p-4";

export const EDITOR_PICKER_OVERLAY_CLASS =
	"openreel-editor pointer-events-auto fixed inset-0 z-(--layer-picker) flex items-center justify-center bg-black/50 p-4";

const MODAL_ATTR = "data-editor-modal";
const inEditorModal = (node: EventTarget | null) =>
	node instanceof Element && node.closest(`[${MODAL_ATTR}]`) !== null;

let openModals = 0;

/**
 * A Radix dialog keeps focus inside itself with listeners on `document`, so an
 * input in a window opened from one lost the cursor as soon as it was clicked.
 * Focus moving into (or within) an editor modal stops at <html>: past React's
 * own listener on <body>, short of the dialog's.
 */
function keepFocusFromDialog(event: FocusEvent) {
	if (inEditorModal(event.target) || inEditorModal(event.relatedTarget)) event.stopPropagation();
}

export function EditorModalPortal({ children }: { children: ReactNode }) {
	const [target, setTarget] = useState<HTMLElement | null>(null);
	useEffect(() => {
		setTarget(document.body);
		const root = document.documentElement;
		if (openModals++ === 0) {
			root.addEventListener("focusin", keepFocusFromDialog);
			root.addEventListener("focusout", keepFocusFromDialog);
		}
		return () => {
			if (--openModals > 0) return;
			root.removeEventListener("focusin", keepFocusFromDialog);
			root.removeEventListener("focusout", keepFocusFromDialog);
		};
	}, []);
	if (!target) return null;
	// An open Radix dialog also sets `pointer-events: none` on <body>, which
	// every window here would inherit: clicks went through it to the page.
	return createPortal(
		<div data-editor-modal="" className="pointer-events-auto contents">
			{children}
		</div>,
		target,
	);
}
