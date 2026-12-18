/** Browser bundle entry for Generate Image's Seed section (generate-image-seed.spec.ts): the window alone, the spec answers the routes. */

import React from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { AppTheme } from "../../app/app-theme";
import messages from "../../lib/i18n/messages/en";
import { GenerateImagePanel } from "../../packages/actioneditor-editor/editor/GenerateImagePanel";

const html = document.documentElement;
html.lang = "en";
html.classList.add("dark");
html.style.colorScheme = "dark";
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
				{ className: "openreel-editor bg-background-secondary text-text-primary max-w-3xl" },
				React.createElement(GenerateImagePanel, { isOpen: true, inShell: true, onClose: () => {} }),
			),
		),
	),
);
