import { defineBlock } from "./define";

/**
 * The live editor in the homepage's frame. At most one: closing the page
 * gives this frame the whole window. Its place in the list says which blocks
 * are above the editor and which below. Hidden or deleted, the homepage is an
 * ordinary page whose Open the editor buttons open the editor on its own
 * (lib/pages/kinds.ts homepageHasEditor).
 */
export const editorBlock = defineBlock({
	type: "editor",
	label: "Live editor",
	summary: "The editor itself, running in the page",
	fields: [
		{ key: "liveNote", label: "Line above the editor", kind: "text", max: 200 },
		{ key: "fullScreenLabel", label: "Open full screen button", kind: "text", max: 60 },
		{ key: "stageLabel", label: "Name of the editor's frame", kind: "text", max: 120, help: "Read aloud by screen readers." },
	],
	empty: () => ({ liveNote: "", fullScreenLabel: "Open full screen", stageLabel: "The editor" }),
});
