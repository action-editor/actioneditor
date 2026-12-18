import { defineBlock } from "./define";

/** The built-in pictures a feature can show: the screenshots in public/landing, the MCP address card, or none. An own picture (`image`) wins over them. */
export const FEATURE_PICTURES = [
	{ value: "short-form", label: "Screenshot: a vertical clip with captions" },
	{ value: "schedule", label: "Screenshot: generate tools and the schedule" },
	{ value: "editor", label: "Screenshot: the whole editor" },
	{ value: "connect", label: "Card: the MCP address for AI clients" },
	{ value: "none", label: "No picture" },
] as const;

/** A section of features, each a title, a few points and a picture beside them (sides alternate). */
export const featuresBlock = defineBlock({
	type: "features",
	label: "Features",
	summary: "A title, then features with points and a picture",
	fields: [
		{ key: "title", label: "Title", kind: "text", max: 160 },
		{ key: "sub", label: "Text under the title", kind: "textarea", max: 400 },
		{
			key: "items",
			label: "Features",
			kind: "items",
			itemLabel: "feature",
			maxItems: 8,
			fields: [
				{ key: "title", label: "Title", kind: "text", max: 200 },
				{ key: "points", label: "Points", kind: "lines", max: 300, maxItems: 6 },
				{ key: "picture", label: "Picture", kind: "select", options: FEATURE_PICTURES },
				{ key: "image", label: "Own picture", kind: "image", help: "Shown in place of the Picture chosen above." },
				{ key: "alt", label: "Picture description", kind: "text", max: 240, help: "Read aloud by screen readers." },
				{ key: "connectLabel", label: "MCP card: label", kind: "text", max: 120 },
				{ key: "connectSteps", label: "MCP card: steps", kind: "textarea", max: 400 },
			],
		},
	],
	empty: () => ({ title: "", sub: "", items: [] }),
});
