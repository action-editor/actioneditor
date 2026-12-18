/**
 * Browser bundle entry for the Settings "Storage connections" card
 * (storage-connections.spec.ts). The Settings page needs the app's server
 * and a signed-in account, so this mounts the card alone, in the page's own
 * section markup; the spec answers /api/storage/connections.
 */

import React from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { AppTheme } from "../../app/app-theme";
import { StorageConnections } from "../../components/storage-connections";
import messages from "../../lib/i18n/messages/en";

function mount(theme: "light" | "dark"): void {
	const html = document.documentElement;
	html.lang = "en";
	html.classList.remove("light", "dark");
	html.classList.add(theme);
	html.style.colorScheme = theme;

	const host = document.createElement("div");
	document.body.appendChild(host);
	createRoot(host).render(
		React.createElement(
			IntlProvider,
			// Children go in the third argument; the cast covers the props type, which lists them as required.
			{ locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>,
			// The wrapper every page renders inside: it carries the page background and text colours.
			React.createElement(
				AppTheme,
				null,
				React.createElement(
					"main",
					{ className: "flex flex-col gap-6 p-6 max-w-3xl" },
					React.createElement(
						"section",
						{ className: "border border-gray-a4 rounded-lg p-4 bg-gray-a2" },
						React.createElement("h1", { className: "text-4 font-semibold text-gray-12 mb-1" }, messages.accountSettings.storage.heading),
						React.createElement("p", { className: "text-2 text-gray-11 mb-4" }, messages.accountSettings.storage.hint),
						React.createElement(StorageConnections),
					),
				),
			),
		),
	);
}

declare global {
	interface Window {
		__storageConnections: { mount: typeof mount };
	}
}
window.__storageConnections = { mount };
