import { defineBlock } from "./define";

/**
 * One of the member's editor templates: its picture and "Open a copy in the
 * editor", which gives a signed-in visitor their own copy (the member's
 * template is never changed).
 */
export const templateBlock = defineBlock({
	type: "template",
	label: "Editor template",
	summary: "A template visitors can open a copy of",
	fields: [
		{ key: "template", label: "Template", kind: "pick", source: "templates", max: 1, help: "Visitors who open a copy get its clips and text too." },
		{ key: "title", label: "Title", kind: "text", max: 160, help: "Leave empty to use the template's name." },
		{ key: "text", label: "Text", kind: "textarea", max: 1000 },
		{
			key: "preview",
			label: "Show",
			kind: "select",
			options: [
				{ value: "render", label: "Its latest finished video, or its picture when there is none" },
				{ value: "picture", label: "Its picture" },
			],
			help: "Export the template once and the page plays it.",
		},
	],
	empty: () => ({ template: [], title: "", text: "", preview: "render" }),
});
