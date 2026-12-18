import { defineBlock } from "./define";

/** One person to reach: their name, email and phone, as links. */
export const contactBlock = defineBlock({
	type: "contact",
	label: "Contact",
	summary: "A person's name, email and phone",
	fields: [
		{ key: "title", label: "Title", kind: "text", max: 160 },
		{ key: "name", label: "Name", kind: "text", max: 120 },
		{ key: "role", label: "Their title", kind: "text", max: 160 },
		{ key: "email", label: "Email", kind: "email", help: "Everyone who opens the page sees it." },
		{ key: "phone", label: "Phone", kind: "phone", help: "Everyone who opens the page sees it." },
	],
	empty: () => ({ title: "Contact", name: "", role: "", email: "", phone: "" }),
});
