/**
 * Browser bundle entry for the Settings "AI accounts" cards (ai-accounts.spec.ts).
 * The Settings page needs the app's server and a signed-in account, so this
 * mounts the panel alone, in the page's own section markup; the spec answers
 * /api/user/provider-credentials.
 */

import React from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { AppTheme } from "../../app/app-theme";
import { setEditorSessionMode } from "../../lib/editor/session";
import messages from "../../lib/i18n/messages/en";
import { AiAccountsPanel } from "../../packages/actioneditor-editor/editor/AiAccountsPanel";

function mount(theme: "light" | "dark", opts: { guest?: boolean; browse?: boolean } = {}): void {
	const html = document.documentElement;
	html.lang = "en";
	html.classList.remove("light", "dark");
	html.classList.add(theme);
	html.style.colorScheme = theme;
	setEditorSessionMode(opts.guest ? "guest" : "account");
	window.__aiAccounts.browsed = [];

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
					React.createElement("h1", { className: "text-5 font-semibold text-gray-12" }, "Settings"),
					React.createElement(
						"section",
						{ className: "border border-gray-a4 rounded-lg p-4 bg-gray-a2" },
						React.createElement("h2", { className: "text-4 font-semibold text-gray-12 mb-1" }, messages.aiAccounts.title),
						React.createElement("p", { className: "text-2 text-gray-11 mb-4" }, messages.aiAccounts.intro),
						React.createElement(AiAccountsPanel, {
							hideIntro: true,
							onBrowse: opts.browse ? (id: string) => window.__aiAccounts.browsed.push(id) : undefined,
						}),
					),
				),
			),
		),
	);
}

declare global {
	interface Window {
		__aiAccounts: { mount: typeof mount; browsed: string[] };
	}
}
window.__aiAccounts = { mount, browsed: [] };
