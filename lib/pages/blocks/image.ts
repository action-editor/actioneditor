import { defineBlock } from "./define";

/** One picture with its description. */
export const imageBlock = defineBlock({
	type: "image",
	label: "Image",
	summary: "A picture from this site or an https address",
	fields: [
		{ key: "src", label: "Picture address", kind: "image", help: "A file on this site (/landing/og.jpg) or an https:// address." },
		{ key: "alt", label: "Description", kind: "text", max: 240, help: "Read aloud by screen readers." },
	],
	empty: () => ({ src: "", alt: "" }),
});
