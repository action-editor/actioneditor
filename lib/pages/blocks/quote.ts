import { defineBlock } from "./define";

/** Someone's words, with who said them. */
export const quoteBlock = defineBlock({
	type: "quote",
	label: "Quote",
	summary: "Someone's words, with their name and title",
	fields: [
		{ key: "quote", label: "Quote", kind: "textarea", max: 1000, help: "Without quotation marks: the page adds them." },
		{ key: "name", label: "Who said it", kind: "text", max: 120 },
		{ key: "role", label: "Their title", kind: "text", max: 160 },
	],
	empty: () => ({ quote: "", name: "", role: "" }),
});
