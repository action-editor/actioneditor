/**
 * Browser bundle entry for generate-image-run.spec.ts: the Generate window (the hub) with a run on
 * the person's own compute faked (generate-image-run-machine.ts stands in for gpu-machine.ts, for the
 * panel only). The spec opens the window with window.__openImage and ends the run with
 * window.__finishRun / window.__failRun; window.__toasts lists the toasts shown.
 */

import React from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { AppTheme } from "../../app/app-theme";
import messages from "../../lib/i18n/messages/en";
import { GenerateHubPanel } from "../../packages/actioneditor-editor/editor/GenerateHubPanel";
import { useGenerateImageStore } from "../../packages/actioneditor-editor/stores/generate-image-store";
import { useNotificationStore } from "../../packages/actioneditor-editor/stores/notification-store";
import { useUIStore } from "../../packages/actioneditor-editor/stores/ui-store";

// A guest keeps the pictures on this device: no folder on a server to save them to.
useUIStore.setState({ sessionMode: "guest" });
const w = window as unknown as { __openImage: () => void; __toasts: () => string[] };
w.__openImage = () => useGenerateImageStore.getState().open();
w.__toasts = () => useNotificationStore.getState().notifications.map((n) => `${n.type}: ${n.title}`);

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
			React.createElement("main", { className: "openreel-editor bg-background-secondary text-text-primary" }, React.createElement(GenerateHubPanel)),
		),
	),
);
