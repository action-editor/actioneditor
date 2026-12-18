import { defineBlock } from "./define";

/**
 * The homepage's bottom line of links and a note. At most one, always drawn
 * at the bottom whatever its place in the list; a homepage saved without one
 * shows the built-in footer.
 */
export const footerBlock = defineBlock({
	type: "footer",
	label: "Footer",
	summary: "The links at the bottom of the page",
	fields: [
		{
			key: "links",
			label: "Links",
			kind: "items",
			itemLabel: "link",
			maxItems: 10,
			fields: [
				{ key: "label", label: "Label", kind: "text", max: 60 },
				{ key: "href", label: "Link", kind: "link", help: "A path on this site (/privacy), an https:// address or mailto:." },
			],
		},
		{ key: "note", label: "Note", kind: "text", max: 200, help: "A line after the links, such as © 2026 Your company." },
	],
	empty: () => ({ links: [], note: "" }),
});
