import { defineBlock } from "./define";

/**
 * The homepage's top bar: the logo, a few links, Sign up and Open the editor.
 * At most one, always drawn at the top whatever its place in the list; a
 * homepage saved without one shows the built-in bar.
 */
export const headerBlock = defineBlock({
	type: "header",
	label: "Header",
	summary: "The top bar: logo, links, Sign up and Open the editor",
	fields: [
		{ key: "logo", label: "Logo", kind: "image", help: "A file on this site (/landing/logo.webp) or an https:// address. Shown 164 × 30." },
		{ key: "logoAlt", label: "Logo description", kind: "text", max: 120, help: "Read aloud by screen readers. With no logo, it is shown in its place: your site's name." },
		{
			key: "links",
			label: "Links",
			kind: "items",
			itemLabel: "link",
			maxItems: 5,
			fields: [
				{ key: "label", label: "Label", kind: "text", max: 40 },
				{ key: "href", label: "Link", kind: "link", help: "A path on this site (/privacy), an https:// address or mailto:." },
			],
		},
		{ key: "signUpLabel", label: "Sign up button", kind: "text", max: 40, help: "Leave empty to leave it out." },
		{ key: "openLabel", label: "Open the editor button", kind: "text", max: 40, help: "Leave empty to leave it out." },
	],
	empty: () => ({ logo: "/landing/logo.webp", logoAlt: "", links: [], signUpLabel: "Sign up", openLabel: "Open the editor" }),
});
