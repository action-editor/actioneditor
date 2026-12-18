/**
 * Browser bundle entry for merge-table-import.spec.ts: the Merge Data table
 * alone, with two bound keys, recording each import it creates and each toast.
 */

import React from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { AppTheme } from "../../app/app-theme";
import type { MergeData } from "../../lib/bulk-generate/merge-data";
import messages from "../../lib/i18n/messages/en";
import { MergeDataTable } from "../../packages/actioneditor-editor/editor/generate/MergeDataTable";
import { useMergeDataStore } from "../../packages/actioneditor-editor/stores/merge-data-store";
import { useNotificationStore } from "../../packages/actioneditor-editor/stores/notification-store";

type Created = { name?: string; data: MergeData };

function mount(theme: "light" | "dark"): void {
	const html = document.documentElement;
	html.lang = "en";
	html.classList.remove("light", "dark");
	html.classList.add(theme);
	html.style.colorScheme = theme;
	useMergeDataStore.getState().setUsage({ "9:16": ["FIRST_NAME", "PRICE"] });

	const host = document.createElement("div");
	document.body.appendChild(host);
	createRoot(host).render(
		React.createElement(
			IntlProvider,
			{ locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>,
			React.createElement(
				AppTheme,
				null,
				React.createElement(
					"main",
					{ className: "p-6 max-w-3xl" },
					React.createElement("h1", { className: "sr-only" }, "Merge Data"),
					React.createElement(MergeDataTable, {
						onCreateImport: (data: MergeData, name?: string) => {
							window.__mergeTable.created.push({ name, data });
						},
					}),
				),
			),
		),
	);
}

function toasts(): Array<{ type: string; title: string; message?: string }> {
	return useNotificationStore.getState().notifications.map((n) => ({ type: n.type, title: n.title, message: n.message }));
}

declare global {
	interface Window {
		__mergeTable: { mount: typeof mount; created: Created[]; toasts: typeof toasts };
	}
}

window.__mergeTable = { mount, created: [], toasts };
