import { defineBlock } from "./define";

/** A section title with an optional line under it. */
export const headingBlock = defineBlock({
	type: "heading",
	label: "Heading",
	summary: "A section title",
	fields: [
		{ key: "text", label: "Title", kind: "text", max: 160 },
		{ key: "sub", label: "Text under the title", kind: "textarea", max: 400 },
	],
	empty: () => ({ text: "", sub: "" }),
});
