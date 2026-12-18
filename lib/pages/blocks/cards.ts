import { defineBlock } from "./define";

/** A title over a row of cards, each a name and a line (who it is for). */
export const cardsBlock = defineBlock({
	type: "cards",
	label: "Cards",
	summary: "A title over a row of short cards",
	fields: [
		{ key: "title", label: "Title", kind: "text", max: 160 },
		{
			key: "items",
			label: "Cards",
			kind: "items",
			itemLabel: "card",
			maxItems: 8,
			fields: [
				{ key: "name", label: "Name", kind: "text", max: 80 },
				{ key: "line", label: "Text", kind: "textarea", max: 300 },
			],
		},
	],
	empty: () => ({ title: "", items: [] }),
});
