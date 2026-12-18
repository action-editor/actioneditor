/**
 * Browser bundle entry for video-prompts.spec.ts: the video window's Prompts list beside the seed box
 * Storyline and Street Interview share (both read generate-video-store's seedText), as a signed-in
 * account sees them. window.__seed reads the shared seed.
 */

import React from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { AppTheme } from "../../app/app-theme";
import messages from "../../lib/i18n/messages/en";
import { SeedField } from "../../packages/actioneditor-editor/editor/SeedField";
import { VideoPromptsList } from "../../packages/actioneditor-editor/editor/VideoPromptsList";
import { useGenerateVideoStore } from "../../packages/actioneditor-editor/stores/generate-video-store";

(window as unknown as { __seed: () => string }).__seed = () => useGenerateVideoStore.getState().seedText;

function Shared() {
	const seedText = useGenerateVideoStore((s) => s.seedText);
	const setSeedText = useGenerateVideoStore((s) => s.setSeedText);
	return React.createElement(
		"div",
		{ className: "p-4 space-y-3 w-[560px]" },
		React.createElement(VideoPromptsList),
		React.createElement(SeedField, { id: "storyline-seed", value: seedText, onChange: setSeedText, hint: "Storyline hint" }),
	);
}

const html = document.documentElement;
html.lang = "en";
html.classList.add("dark");
const host = document.createElement("div");
document.body.appendChild(host);
createRoot(host).render(
	React.createElement(
		IntlProvider,
		{ locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>,
		React.createElement(
			AppTheme,
			null,
			React.createElement("main", { className: "openreel-editor bg-background-secondary text-text-primary" }, React.createElement(Shared)),
		),
	),
);
