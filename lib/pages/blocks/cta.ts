import { defineBlock } from "./define";

/** A closing call to action: a title, a line and the two buttons. */
export const ctaBlock = defineBlock({
	type: "cta",
	label: "Call to action",
	summary: "A title, a line, Open the editor and Sign up buttons",
	fields: [
		{ key: "title", label: "Title", kind: "text", max: 160 },
		{ key: "sub", label: "Text under the title", kind: "textarea", max: 400 },
		{ key: "openLabel", label: "Open the editor button", kind: "text", max: 60 },
		{ key: "signUpLabel", label: "Sign up button", kind: "text", max: 60 },
	],
	empty: () => ({ title: "", sub: "", openLabel: "Open the editor", signUpLabel: "Sign up free" }),
});
