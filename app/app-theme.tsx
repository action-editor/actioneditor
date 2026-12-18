"use client";

import { TooltipProvider } from "@actioneditor/ui";
import type { ReactNode } from "react";

/**
 * The root theme wrapper every page renders inside.
 *
 * `.app-theme` is where app/theme/tokens.css puts the accent scale (blue),
 * the type/space tokens, the default font and text colour. Light or dark
 * comes from the `.light` / `.dark` class on <html> (`ThemeScript` before
 * paint, then the theme store), never from this element.
 *
 * The tooltip provider is here because the editor's tooltips (Toolbar,
 * ToolbarNav, EditorInterface) have no provider of their own.
 */
export function AppTheme({ children }: { children: ReactNode }) {
	return (
		<TooltipProvider>
			<div className="app-theme">{children}</div>
		</TooltipProvider>
	);
}
