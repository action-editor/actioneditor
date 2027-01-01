/**
 * Browser bundle entry for the plan of a slideshow on its card: the AI Director's real panel (TourHub.tsx) on a page of
 * the app. The plan is one the account left open, which the panel brings back; the spec plays the server.
 */
import { TooltipProvider } from "@actioneditor/ui";
import { createRootRoute, createRouter, RouterContextProvider } from "@tanstack/react-router";
import React from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { setEditorSessionMode } from "../../lib/editor/session";
import messages from "../../lib/i18n/messages/en";
import { TourHub } from "../../packages/actioneditor-editor/tour/TourHub";

const api = {
	show() {
		setEditorSessionMode("account");
		const el = document.createElement("div");
		document.body.appendChild(el);
		const router = createRouter({ routeTree: createRootRoute() });
		createRoot(el).render(
			React.createElement(
				IntlProvider,
				{ locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>,
				React.createElement(
					TooltipProvider,
					null,
					React.createElement(
						RouterContextProvider,
						{ router } as unknown as React.ComponentProps<typeof RouterContextProvider>,
						React.createElement(TourHub),
					),
				),
			),
		);
	},
};

export type SlideCardHarness = typeof api;
(window as unknown as { __slideCard: SlideCardHarness }).__slideCard = api;
