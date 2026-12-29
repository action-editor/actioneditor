import { defineBlock } from "./define";

const title = { key: "title", label: "Title", kind: "text", max: 160 } as const;
const sub = { key: "sub", label: "Text under the title", kind: "textarea", max: 600 } as const;

/**
 * What a plan page (/plan/<name>) shows of the pipeline it belongs to, the weekly numbers of its accounts
 * (lib/business/plan-week.ts), and a place for what a client sends (lib/pages/plan-items.ts). Each is filled
 * in when the page is opened; on any other page only the letter shows anything.
 */
export const planPipelineBlocks = [
	defineBlock({
		type: "plan-letter",
		label: "Letter",
		summary: "A few words to whoever opens the page, under a logo",
		fields: [
			{ key: "logo", label: "Logo", kind: "select", options: [{ value: "pipeline", label: "The one in the pipeline's brand guide" }, { value: "own", label: "The picture below" }, { value: "none", label: "None" }] },
			{ key: "image", label: "Picture", kind: "image" },
			title,
			{ key: "text", label: "Letter", kind: "textarea", max: 5000 },
		],
		empty: () => ({ logo: "pipeline", image: "", title: "", text: "" }),
	}),
	defineBlock({
		type: "plan-videos",
		label: "Clips to approve",
		summary: "The pipeline's videos and clip ideas, to approve or comment on",
		fields: [
			title,
			sub,
			{ key: "show", label: "Show", kind: "select", options: [{ value: "both", label: "Videos and clip ideas" }, { value: "videos", label: "Videos only" }, { value: "ideas", label: "Clip ideas only" }] },
			{ key: "max", label: "Show at most", kind: "number", min: 1, max: 100 },
		],
		empty: () => ({ title: "", sub: "", show: "both", max: 24 }),
	}),
	defineBlock({
		type: "plan-calendar",
		label: "Calendar",
		summary: "What the pipeline has scheduled, and what it posted",
		fields: [title, sub, { key: "show", label: "Show", kind: "select", options: [{ value: "both", label: "Scheduled and posted" }, { value: "next", label: "Scheduled only" }] }, { key: "max", label: "Show at most, of each", kind: "number", min: 1, max: 60 }],
		empty: () => ({ title: "", sub: "", show: "both", max: 20 }),
	}),
	defineBlock({ type: "plan-accounts", label: "Accounts it posts to", summary: "The accounts in the pipeline's Publish settings", fields: [title, sub], empty: () => ({ title: "", sub: "" }) }),
	defineBlock({ type: "plan-sources", label: "Recordings", summary: "Names and lengths of the recordings the clips are cut from", fields: [title, sub], empty: () => ({ title: "", sub: "" }) }),
	defineBlock({
		type: "plan-numbers",
		label: "Numbers by week",
		summary: "What the plan's accounts posted each week, and what it got",
		fields: [title, sub, { key: "max", label: "Weeks to show at most", kind: "number", min: 1, max: 12 }],
		empty: () => ({ title: "", sub: "", max: 8 }),
	}),
	defineBlock({ type: "plan-links", label: "Links to send", summary: "Where anyone with the page leaves footage, folders and pages", fields: [title, sub], empty: () => ({ title: "", sub: "" }) }),
];
