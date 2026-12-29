/** Browser bundle entry for post-from-review.spec.ts: the window of one post, and a pipeline's Approved and Past posts lists, over the server the spec plays. */

import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { type UpcomingData, UpcomingList } from "../../app/(workspace)/workspace/upcoming-list";
import { fetchSocialAccounts, type ReviewQueueItem } from "../../lib/clip/review-actions";
import messages from "../../lib/i18n/messages/en";
import { ApprovedPosts } from "../../packages/actioneditor-editor/editor/ApprovedPosts";
import { GeneratedVideoReview } from "../../packages/actioneditor-editor/editor/GeneratedVideoReview";
import { PastPostsList } from "../../packages/actioneditor-editor/editor/PastPostsList";

/** What the parts asked of the page around them, in order. */
const said: string[] = [];

function show(element: React.ReactElement, size: string, theme: "light" | "dark" = "light"): () => void {
	document.documentElement.lang = "en";
	document.documentElement.classList.add(theme);
	document.documentElement.style.colorScheme = theme;
	const host = document.createElement("main");
	host.className = "openreel-editor bg-background text-text-primary";
	host.style.cssText = `${size};display:flex;flex-direction:column`;
	document.body.style.margin = "0";
	document.body.appendChild(host);
	const root = createRoot(host);
	root.render(React.createElement(IntlProvider, { locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>, element));
	return () => root.unmount();
}

/** The window To review opens, as tall as the screen. */
function review(item: unknown, theme?: "light" | "dark"): void {
	const close = show(
		React.createElement(GeneratedVideoReview, {
			item: item as ReviewQueueItem,
			onClose: () => {
				said.push("closed");
				close();
			},
		}),
		"width:100%;height:100vh",
		theme,
	);
}

function Publish({ pipelineId }: { pipelineId: string }) {
	const [accounts, setAccounts] = useState<Awaited<ReturnType<typeof fetchSocialAccounts>>>([]);
	const [open, setOpen] = useState(false);
	React.useEffect(() => void fetchSocialAccounts(pipelineId).then(setAccounts), [pipelineId]);
	return React.createElement(
		React.Fragment,
		null,
		React.createElement(ApprovedPosts, {
			pipelineId,
			shown: true,
			open,
			accounts,
			activeId: null,
			onToggle: () => setOpen(!open),
			onOpen: (item) => said.push(`open ${item.id}`),
			onSettings: () => said.push("settings"),
		}),
		React.createElement(PastPostsList, { pipelineId, accounts }),
	);
}

/** Publish's two last parts, as wide as the pipeline's column. */
function publish(pipelineId: string, theme?: "light" | "dark"): void {
	show(React.createElement(Publish, { pipelineId }), "width:320px;height:100vh", theme);
}

function upcoming(waiting: unknown[]): void {
	const data = { posts: [], wakes: [], calls: [], waiting, pausedAuto: [] } as unknown as UpcomingData;
	show(React.createElement(UpcomingList, { data, loading: false, error: null, refresh: () => {} }), "width:420px");
}

declare global {
	interface Window {
		__post: { review: typeof review; publish: typeof publish; upcoming: typeof upcoming; said: string[] };
	}
}
window.addEventListener("ae:open-pipeline-settings", (e) => said.push(JSON.stringify((e as CustomEvent).detail)));
window.__post = { review, publish, upcoming, said };
