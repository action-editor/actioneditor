/** Browser bundle entry for the review card in the Upcoming list (upcoming-review.spec.ts): the real list, with the posts the spec gives it. */

import React from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { type UpcomingData, UpcomingList } from "../../app/(workspace)/workspace/upcoming-list";
import messages from "../../lib/i18n/messages/en";

function mount(posts: unknown[]): void {
	const host = document.createElement("div");
	host.style.width = "420px";
	document.body.appendChild(host);
	const data = { posts, wakes: [], calls: [], waiting: [], pausedAuto: [] } as unknown as UpcomingData;
	createRoot(host).render(
		React.createElement(
			IntlProvider,
			{ locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>,
			React.createElement(UpcomingList, { data, loading: false, error: null, refresh: () => {} }),
		),
	);
}

declare global {
	interface Window {
		__upcomingReview: { mount: typeof mount };
	}
}
window.__upcomingReview = { mount };
