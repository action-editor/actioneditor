import { PLAN_COMMENTS, PROMOTION_SECTIONS } from "../sections";
import { defineBlock } from "./define";

const SUMMARY: Record<string, string> = {
	"plan-summary": "The recommendation, and comments on the plan",
	"plan-objective": "What the plan is for, and what it may cost",
	"plan-comparison": "Posting, paid clippers and ads side by side",
	"plan-insights": "What the plan's profiles are missing",
	"plan-platforms": "Posts and ads for each profile, to approve and comment on",
	[PLAN_COMMENTS]: "Notes from anyone with the link",
};

/**
 * The working parts of a plan at /plan/<name>: what they show is the plan's own (page_entries and
 * the plan's fields), so a block of one only says where it goes. Drawn by plan-client.tsx through
 * `BlockViewContext.planSections`; on any other page they show nothing.
 */
export const planSectionBlocks = [...PROMOTION_SECTIONS, { type: PLAN_COMMENTS, label: "Comments" }].map(({ type, label }) =>
	defineBlock({ type, label, summary: SUMMARY[type], fields: [], empty: () => ({}) }),
);
