import { defineBlock } from "./define";

/** One of the member's storylines: its joined video, and its scenes' pictures and script if they choose. */
export const storylineBlock = defineBlock({
	type: "storyline",
	label: "Storyline",
	summary: "A storyline's video and scenes",
	fields: [
		{ key: "storyline", label: "Storyline", kind: "pick", source: "storylines", max: 1 },
		{ key: "title", label: "Title", kind: "text", max: 160, help: "Leave empty to use the storyline's name." },
		{
			key: "show",
			label: "Show",
			kind: "select",
			options: [
				{ value: "video", label: "The video only" },
				{ value: "scenes", label: "The video and each scene with its script" },
			],
		},
	],
	empty: () => ({ storyline: [], title: "", show: "video" }),
});
