import { WAYS } from "@/lib/business/plan-ways";
import { defineBlock } from "./define";

export const CLIENT_PLAN_PARTS = [
	{ value: "summary", label: "Summary and profiles" },
	{ value: "todo", label: "What only they can do" },
	{ value: "accounts", label: "Their pages: what is there, what works, what to fix" },
	{ value: "own", label: "Their best posts" },
	{ value: "ways", label: "Ways to use the app: their recordings, paid campaigns, new videos" },
	{ value: "kinds", label: "Which kinds of post work" },
	{ value: "market", label: "Top posts in their market" },
	{ value: "watch", label: "Account Inspiration" },
	{ value: "communities", label: "Communities to join" },
	{ value: "ideas", label: "Ideas to post" },
	{ value: "rules", label: "Rules to follow" },
	{ value: "note", label: "Note about the research" },
] as const;

const WAY_LABELS = { own: "clips of their own recordings", campaigns: "clips for campaigns that pay", create: "new videos" };

/**
 * One part of a client's plan (lib/business/client-plan.ts), filled in for whoever's link is open.
 * Only on a plan and on the pages saved for plans (site-paths.ts PLAN_LAYOUT_PATHS): anywhere else, and when
 * the plan has none of it, it shows nothing.
 */
export const clientPlanBlock = defineBlock({
	type: "client-plan",
	label: "Client plan",
	summary: "A part of the client's plan, on the page behind a client's link",
	fields: [
		{ key: "part", label: "What it shows", kind: "select", options: CLIENT_PLAN_PARTS },
		{ key: "title", label: "Title", kind: "text", max: 160 },
		{ key: "sub", label: "Text under the title", kind: "textarea", max: 600 },
		{ key: "max", label: "Show at most", kind: "number", min: 1, max: 20, help: "The other ideas are behind a button. Of anything else, the rest is left out." },
		{ key: "embed", label: "Posts", kind: "select", options: [{ value: "yes", label: "Show the post itself where its network allows" }, { value: "no", label: "Text and numbers only" }] },
		{ key: "help", label: "Ideas", kind: "select", options: [{ value: "yes", label: "Say how the app helps with each" }, { value: "no", label: "Leave that out" }] },
		...WAYS.flatMap((way) => [
			{ key: `${way}Title`, label: `Ways, ${WAY_LABELS[way]}: title`, kind: "text" as const, max: 160, help: "Empty: the app's own words." },
			{ key: `${way}Text`, label: `Ways, ${WAY_LABELS[way]}: text`, kind: "textarea" as const, max: 600, help: "Empty: the app's own words." },
		]),
	],
	empty: () => ({ part: "summary", title: "", sub: "", max: 10, embed: "yes", help: "yes", ...Object.fromEntries(WAYS.flatMap((way) => [[`${way}Title`, ""], [`${way}Text`, ""]])) }),
});
