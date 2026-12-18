/**
 * Browser bundle entry for the editor's AI accounts panel (provider-panel.spec.ts). The editor
 * needs the app's server and a signed-in account, so this mounts the panel alone, inside the
 * editor's own theme scope as the Generate window draws it; the spec answers the routes.
 */

import React from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { AppTheme } from "../../app/app-theme";
import messages from "../../lib/i18n/messages/en";
import { ProviderAccountsPanel } from "../../packages/actioneditor-editor/editor/providers/ProviderAccountsPanel";

const asked: string[] = [];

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
					{ className: "openreel-editor bg-background-secondary text-text-primary p-5 max-w-3xl" },
					React.createElement("h1", { className: "text-2 font-bold text-text-primary mb-3" }, messages.providerPanel.tab),
					React.createElement(ProviderAccountsPanel, { onOpenKeys: (id: string) => asked.push(id) }),
				),
			),
		),
	);
}

declare global {
	interface Window {
		__providerPanel: { mount: typeof mount; asked: string[] };
	}
}
window.__providerPanel = { mount, asked };
