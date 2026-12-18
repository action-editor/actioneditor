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

export function EditorModalPortal({ children }: { children: ReactNode }) {
	const [target, setTarget] = useState<HTMLElement | null>(null);
	useEffect(() => {
		setTarget(document.body);
	}, []);
	if (!target) return null;
	return createPortal(children, target);
}
