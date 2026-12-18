import { createTour, registerTour, type TourStep } from "../index";
import { closeToolbarPanels, ensureMonetizationTab } from "../tour-prelude";

const STEPS: TourStep[] = [
	{
		id: "welcome",
		target: null,
		title: "Product Lab",
		description:
			"Plan a low-ticket digital product (usually $5–$27) with AI, build PDFs, sheets and images, then download the files and a listing kit to sell it where you like.",
		position: "center",
	},
	{
		id: "open",
		target: "[data-tour='toolbar-campaigns']",
		title: "Open Monetization",
		description:
			"Products is a tab in Monetization. Press Open Monetization and we'll go there.",
		position: "bottom",
		actionLabel: "Open Monetization",
		onEnter: closeToolbarPanels,
		fallbackTarget: "[data-tour='toolbar-menu']",
	},
	{
		id: "panel",
		target: "[data-tour='product-lab-panel']",
		title: "Plan and build",
		description:
			"Pick audience and type, plan the offer stack, build or attach files, then copy sales copy and download the zip.",
		position: "top",
		onEnter: () => ensureMonetizationTab("products", "product-lab-panel"),
	},
];

export const productLabTour = createTour({
	id: "product-lab",
	label: "Product Lab",
	steps: STEPS,
	onEnd: closeToolbarPanels,
	storageKey: "product-lab-tour-complete-v1",
	theme: { accent: "purple-500" },
	routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(productLabTour);
