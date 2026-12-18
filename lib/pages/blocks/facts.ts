import { defineBlock } from "./define";

/** Key facts: rows of a label and its value (license, pricing, founded). */
export const factsBlock = defineBlock({
	type: "facts",
	label: "Key facts",
	summary: "Rows of a label and its value",
	fields: [
		{ key: "title", label: "Title", kind: "text", max: 160 },
		{
			key: "items",
			label: "Facts",
			kind: "items",
			itemLabel: "fact",
			maxItems: 30,
			fields: [
				{ key: "label", label: "Label", kind: "text", max: 80 },
				{ key: "value", label: "Value", kind: "textarea", max: 400 },
			],
		},
	],
	empty: () => ({ title: "Key facts", items: [] }),
});
