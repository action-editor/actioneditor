/** Browser bundle entry for the review card (upcoming-review.spec.ts): the real Upcoming list, with the posts the spec gives it, and the window To review opens for one post. */

import React from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { type UpcomingData, UpcomingList } from "../../app/(workspace)/workspace/upcoming-list";
import { primeOwnKeys } from "../../lib/browser-ai/own-key-route";
import type { ReviewQueueItem } from "../../lib/clip/review-actions";
import messages from "../../lib/i18n/messages/en";
import { GeneratedVideoReview } from "../../packages/actioneditor-editor/editor/GeneratedVideoReview";

function show(element: React.ReactElement): () => void {
	const host = document.createElement("div");
	host.style.width = "420px";
	document.body.appendChild(host);
	const root = createRoot(host);
	root.render(React.createElement(IntlProvider, { locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>, element));
	return () => root.unmount();
}

function mount(posts: unknown[]): void {
	primeOwnKeys(); // as the workspace does when it opens
	const data = { posts, wakes: [], calls: [], waiting: [], pausedAuto: [] } as unknown as UpcomingData;
	show(React.createElement(UpcomingList, { data, loading: false, error: null, refresh: () => {} }));
}

/** The window of one post in To review. It goes when it closes itself. */
function mountReview(item: unknown): void {
	const close = show(React.createElement(GeneratedVideoReview, { item: item as ReviewQueueItem, onClose: () => close() }));
}

declare global {
	interface Window {
		__upcomingReview: { mount: typeof mount; mountReview: typeof mountReview };
	}
}
window.__upcomingReview = { mount, mountReview };
