/**
 * Browser bundle entry for Settings → Keys (keys-panel.spec.ts): the panel alone, signed in or as a
 * guest. The spec answers the routes it asks.
 */
import React from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { AppTheme } from "../../app/app-theme";
import messages from "../../lib/i18n/messages/en";
import { KeysPanel } from "../../packages/actioneditor-editor/editor/settings/KeysPanel";

function mount(theme: "light" | "dark", guest = false): void {
	const html = document.documentElement;
	html.lang = "en";
	html.classList.add(theme);
	html.style.colorScheme = theme;
	const host = document.createElement("div");
	document.body.appendChild(host);
	createRoot(host).render(
		React.createElement(
			IntlProvider,
			{ locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>,
			React.createElement(
				AppTheme,
				null,
				React.createElement("main", { className: "p-6 max-w-3xl" }, React.createElement("h1", null, "Settings"), React.createElement("h2", null, "Keys"), React.createElement(KeysPanel, { guest })),
			),
		),
	);
}

declare global {
	interface Window {
		__keysPanel: { mount: typeof mount };
	}
}
window.__keysPanel = { mount };
