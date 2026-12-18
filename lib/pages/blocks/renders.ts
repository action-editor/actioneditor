import { defineBlock } from "./define";

/** Finished exports the member picks, shown through short-lived links. */
export const rendersBlock = defineBlock({
	type: "renders",
	label: "Finished videos",
	summary: "Videos you exported",
	fields: [
		{ key: "title", label: "Title", kind: "text", max: 160 },
		{ key: "items", label: "Videos", kind: "pick", source: "renders", max: 12 },
	],
	empty: () => ({ title: "", items: [] }),
});
