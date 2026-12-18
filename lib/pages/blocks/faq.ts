import { defineBlock } from "./define";

/** Questions and answers. */
export const faqBlock = defineBlock({
	type: "faq",
	label: "Questions",
	summary: "Questions and their answers",
	fields: [
		{ key: "title", label: "Title", kind: "text", max: 160 },
		{
			key: "items",
			label: "Questions",
			kind: "items",
			itemLabel: "question",
			maxItems: 20,
			fields: [
				{ key: "q", label: "Question", kind: "text", max: 200 },
				{ key: "a", label: "Answer", kind: "textarea", max: 1200 },
			],
		},
	],
	empty: () => ({ title: "Questions", items: [] }),
});
