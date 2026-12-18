"use client";

import { ApiKeysPanel } from "@/packages/actioneditor-editor/editor/ApiKeysPanel";

export function GhlMcpCard() {
	return (
		<div
			className="dark"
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
