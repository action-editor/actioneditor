import { defineBlock } from "./define";

/** What a block says of its links to other sites (lib/pages/links.ts linkRel). "auto": affiliate links are recognized by their address. */
export const LINKS_FIELD = {
	key: "links",
	label: "Links to other sites",
	kind: "select",
	options: [
		{ value: "auto", label: "Ordinary (known affiliate links are tagged)" },
		{ value: "paid", label: "Paid or affiliate links" },
	],
	help: "Search engines ask for paid and affiliate links to be tagged as sponsored.",
} as const;

/** Paragraphs and bulleted lists, with a title when they need one. Addresses become links, and **bold**, [words](address) and "- " list lines are read (lib/pages/links.ts). No HTML: it is shown as written. */
export const textBlock = defineBlock({
	type: "text",
	label: "Text",
	summary: "Paragraphs, with links and bold, and a title if you want one",
	fields: [
		{ key: "title", label: "Title", kind: "text", max: 160, help: "Optional. Without one, the text continues the block above it." },
		{
			key: "text",
			label: "Text",
			kind: "textarea",
			max: 4000,
			help: 'A blank line starts a new paragraph. Lines starting with "- " make a bulleted list. Web addresses become links. Write **words** for bold, and [words](https://example.com) for a link on those words.',
		},
		LINKS_FIELD,
	],
	empty: () => ({ title: "", text: "", links: "auto" }),
});
