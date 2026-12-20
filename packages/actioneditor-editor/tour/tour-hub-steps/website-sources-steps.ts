import { createTour, registerTour, type TourStep } from "../index";
import { peekShowSource, requestShowSource } from "../../editor/show-source";
import { ensurePipelineOpen } from "../tour-prelude";

function reopenSource(): void {
	ensurePipelineOpen("sources");
	const pending = peekShowSource();
	if (pending) requestShowSource(pending);
}

const STEPS: TourStep[] = [
	{
		id: "websites",
		target: "[data-tour='pipeline-websites']",
		title: "Websites",
		description:
			"Websites you add are under Sources → Websites. Their pages and images are what a video is planned from.",
		position: "left",
		onEnter: reopenSource,
	},
	{
		id: "rss",
		target: "[data-tour='pipeline-rss']",
		title: "RSS feeds",
		description:
			"Feeds you add are under Sources → RSS feeds. New articles land here and can become a video.",
		position: "left",
		onEnter: reopenSource,
	},
];

export const websiteSourcesTour = createTour({
	id: "website-sources",
	label: "Websites and RSS",
	artifactHidden: true,
	steps: STEPS,
	storageKey: "website-sources-tour-complete-v1",
	theme: { accent: "blue-500" },
	routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(websiteSourcesTour);
