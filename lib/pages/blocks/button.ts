import { defineBlock } from "./define";
import { LINKS_FIELD } from "./text";

/** One link styled as a button. */
export const buttonBlock = defineBlock({
	type: "button",
	label: "Button",
	summary: "A link styled as a button",
	fields: [
		{ key: "label", label: "Label", kind: "text", max: 60 },
		{ key: "href", label: "Link", kind: "link", help: "A path on this site (/privacy), an https:// address or mailto:." },
		{
			key: "style",
			label: "Style",
			kind: "select",
			options: [
				{ value: "primary", label: "Filled" },
				{ value: "ghost", label: "Outline" },
			],
		},
		LINKS_FIELD,
	],
	empty: () => ({ label: "", href: "", style: "primary", links: "auto" }),
});
