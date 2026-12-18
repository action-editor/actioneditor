import { createTour, registerTour, type TourStep } from "../index";
import { ensurePipelineOpen, noPipelines, openPipelinesSection } from "../tour-prelude";

const SETS_STEPS: TourStep[] = [
	{
		id: "welcome",
		target: null,
		title: "Sets",
		description:
			"Sets are photo-mapped rooms on a pipeline's Sources tab, between Avatars and Objects. One set can sit on many pipelines.",
		position: "center",
	},
	{
		id: "open",
		target: "#rail-section-pipelines",
		title: "Open a Pipeline",
		description:
			"Sources shows the Sets kit of one pipeline: select one in the left rail, or press Next and we'll open your first one (or make one, if you have none).",
		position: "right",
		interactive: true,
		fallbackTarget: "[data-tour='pipeline-sidebar']",
		advanceOn: "[data-tour='pipeline-drawer']",
		onEnter: openPipelinesSection,
	},
	{
		id: "section",
		target: "[data-tour='pipeline-sets']",
		title: "Set Kit",
		description:
			"Add rooms and build them from your photos, then use Enable buyer tour to share a walk-through.",
		position: "right",
		skipIf: noPipelines,
		onEnter: () => ensurePipelineOpen("sources"),
	},
	{
		id: "complete",
		target: null,
		title: "Ready to Walk",
		description:
			"Enable buyer tour gives you a link anyone can open to walk the set.",
		position: "center",
	},
];

export const setsTour = createTour({
	id: "sets",
	label: "Sets",
	steps: SETS_STEPS,
	accountOnly: true,
	storageKey: "sets-tour-complete-v1",
	theme: { accent: "amber-500" },
	routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(setsTour);
