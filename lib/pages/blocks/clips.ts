import { defineBlock } from "./define";

/** Clips the member picks from their own library (never the whole library), shown through short-lived links. */
export const clipsBlock = defineBlock({
	type: "clips",
	label: "Clips",
	summary: "Videos and pictures from your library",
	fields: [
		{ key: "title", label: "Title", kind: "text", max: 160 },
		{ key: "items", label: "Clips", kind: "pick", source: "library", max: 12 },
	],
	empty: () => ({ title: "", items: [] }),
});
