import { defineBlock } from "./define";

/** The top of the homepage: a line above the headline, the headline, a paragraph, the two buttons, a note under them, and a picture. */
export const heroBlock = defineBlock({
	type: "hero",
	label: "Hero",
	summary: "Headline, paragraph, Open the editor and Sign up buttons",
	fields: [
		{ key: "eyebrow", label: "Line above the headline", kind: "text", max: 120 },
		{ key: "headline", label: "Headline", kind: "text", max: 160 },
		{ key: "lead", label: "Paragraph", kind: "textarea", max: 600 },
		{ key: "openLabel", label: "Open the editor button", kind: "text", max: 60 },
		{ key: "signUpLabel", label: "Sign up button", kind: "text", max: 60 },
		{ key: "note", label: "Note under the buttons", kind: "text", max: 240 },
		{
			key: "picture",
			label: "Own picture",
			kind: "image",
			help: "Shown in place of the built-in screenshot of the editor. On a page without the live editor it shows on every screen; with it, on phones, where the screenshot shows.",
		},
		{
			key: "shotAlt",
			label: "Picture description",
			kind: "text",
			max: 240,
			help: "Read aloud by screen readers. The built-in screenshot shows on phones, where the editor waits until the page is closed; without a description it is left out.",
		},
	],
	empty: () => ({ headline: "", lead: "", openLabel: "Open the editor", signUpLabel: "Sign up free" }),
});
