import type { ProductType } from "./types";

/**
 * How each low-ticket product type is outlined and built. The builder page
 * names its outline rows with `sectionNoun`, shows `tips`, and the planner
 * prompt asks for an outline shaped by `outlineShape`.
 */
export type ProductTypeGuide = {
	/** One outline row: "step", "prompt", "week". */
	sectionNoun: string;
	/** Header over the outline rows. */
	outlineHeading: string;
	/** How many outline rows a finished product of this type has. */
	sections: { min: number; max: number };
	/** Planner instruction for the outline. */
	outlineShape: string;
	/** What finished looks like, shown on the builder. */
	doneLooksLike: string;
	tips: string[];
};

export const TYPE_GUIDE: Record<ProductType, ProductTypeGuide> = {
	checklist: {
		sectionNoun: "step",
		outlineHeading: "Steps",
		sections: { min: 6, max: 12 },
		outlineShape:
			"Each outline row is one step in the order the buyer does it. Title: a short imperative (\"Pick your offer\"). Body: one or two sentences on how to tell the step is done.",
		doneLooksLike: "The buyer can tick every box in one sitting and end with the result in the promise.",
		tips: [
			"Start each step with a verb.",
			"One action per step: split any step that has an \"and\".",
			"Put the quickest win in the first three steps.",
		],
	},
	planner: {
		sectionNoun: "phase",
		outlineHeading: "Phases",
		sections: { min: 3, max: 5 },
		outlineShape:
			"Each outline row is one phase of the goal. Title: the phase name. Body: what the buyer decides or fills in during that phase, with the fill-in prompts.",
		doneLooksLike: "Every phase has a dated next action the buyer wrote themselves.",
		tips: [
			"Name each phase by its outcome, not its activity.",
			"End each phase with a fill-in line for the next action and a date.",
			"Keep it to five phases or fewer.",
		],
	},
	tracker: {
		sectionNoun: "habit",
		outlineHeading: "What they track",
		sections: { min: 3, max: 7 },
		outlineShape:
			"Each outline row is one thing the buyer marks each day. Title: the habit or metric. Body: what counts as a mark and why it matters.",
		doneLooksLike: "A grid the buyer marks daily, with totals that show the streak.",
		tips: [
			"Pick things that can be marked yes/no or with one number.",
			"Three to seven rows; more gets skipped.",
			"Say what counts as a mark, so the buyer never has to decide.",
		],
	},
	journal: {
		sectionNoun: "prompt",
		outlineHeading: "Prompts",
		sections: { min: 7, max: 14 },
		outlineShape:
			"Each outline row is one journal prompt. Title: the prompt question. Body: a sentence that helps the buyer start writing.",
		doneLooksLike: "One page per prompt the buyer fills in after each lesson or day.",
		tips: [
			"Ask open questions that start with what, when or how.",
			"Order prompts from easy to deep.",
			"Close with a prompt about tomorrow's action.",
		],
	},
	worksheet: {
		sectionNoun: "question",
		outlineHeading: "Questions",
		sections: { min: 5, max: 10 },
		outlineShape:
			"Each outline row is one question the buyer answers in writing. Title: the question. Body: what a good answer includes, or a worked example.",
		doneLooksLike: "Every question answered leaves the buyer with a decision or a draft they can use.",
		tips: [
			"Each answer should produce something they keep: a list, a sentence, a number.",
			"Give an example answer under the hardest question.",
			"Leave answer lines; the PDF adds them.",
		],
	},
	toolkit: {
		sectionNoun: "tool",
		outlineHeading: "Tools",
		sections: { min: 3, max: 5 },
		outlineShape:
			"Each outline row is one tool in the kit (a checklist, a template, a tracker). Title: the tool name. Body: when to use it and what it saves.",
		doneLooksLike: "A few small tools the buyer reaches for again and again.",
		tips: [
			"Each tool should solve one job on its own.",
			"Say when to use each tool, not just what it is.",
			"Three tools that get used beat ten that do not.",
		],
	},
	resource_guide: {
		sectionNoun: "group",
		outlineHeading: "Resource groups",
		sections: { min: 3, max: 6 },
		outlineShape:
			"Each outline row is one group of resources. Title: the group (\"Free tools\", \"Templates\"). Body: the 3-6 resources in it, each with one line on why to use it.",
		doneLooksLike: "The buyer can find the next thing to click in under a minute.",
		tips: [
			"Group by the job the buyer is doing, not by resource type.",
			"One line per resource on why it is in the guide.",
			"Leave a notes column for the buyer's own finds.",
		],
	},
	calendar: {
		sectionNoun: "day",
		outlineHeading: "Days",
		sections: { min: 1, max: 60 },
		outlineShape:
			"One outline row per day, in order. Title: that day's theme or post (\"Teach a tip\"). Body: what goes out or gets done that day, in one or two sentences.",
		doneLooksLike: "Every day has a theme, and the days that need a video or file have one picked.",
		tips: [
			"Give each weekday the same kind of post so the buyer gets a rhythm.",
			"Pick a pipeline and template groups on the days that need a video.",
			"Leave one open slot per week for the buyer's own items.",
			"For a countdown (12 days of Christmas, an advent calendar), build each day toward the last one.",
		],
	},
	template: {
		sectionNoun: "section",
		outlineHeading: "Template sections",
		sections: { min: 3, max: 8 },
		outlineShape:
			"Each outline row is one section of the template document. Title: the section name. Body: the template text with [bracket] placeholders the buyer replaces.",
		doneLooksLike: "The buyer replaces every [bracket] and has a finished document.",
		tips: [
			"Use [bracket] placeholders for every fact the buyer supplies.",
			"Keep the wording usable as-is once the brackets are filled.",
			"The example filled version shows the shape; keep it short.",
		],
	},
	mini_membership: {
		sectionNoun: "week",
		outlineHeading: "Weeks",
		sections: { min: 4, max: 4 },
		outlineShape:
			"Exactly four outline rows, one per week. Title: \"Week N: theme\". Body: the lesson, the task and the reflection question for that week.",
		doneLooksLike: "Four weeks of lesson, task and reflection the buyer works through as a 30-day pass.",
		tips: [
			"Each week builds on the last; week 4 ends with something shipped.",
			"Keep each lesson short enough to read in ten minutes.",
			"The task is the point: make it doable in one sitting.",
		],
	},
};
