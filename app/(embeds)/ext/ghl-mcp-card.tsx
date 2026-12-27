"use client";

import { ApiKeysPanel } from "@/packages/actioneditor-editor/editor/ApiKeysPanel";

/**
 * The keys panel on the HighLevel settings page. `openreel-editor` sets the editor's colour
 * variables (app/globals.css), which the panel's text and borders need outside the editor; the
 * card then follows the page's own light or dark theme.
 */
export function GhlMcpCard() {
	return (
		<div
			className="openreel-editor"
			style={{
				border: "1px solid var(--gray-6)",
				borderRadius: "var(--radius-5)",
				background: "var(--gray-2)",
				overflow: "hidden",
			}}
		>
			<ApiKeysPanel isOpen embedded />
		</div>
	);
}
