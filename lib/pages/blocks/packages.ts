import { defineBlock } from "./define";

/** Paid plans in the owner's own words, side by side, each with what it includes and a button. */
export const packagesBlock = defineBlock({
	type: "packages",
	label: "Packages",
	summary: "Your paid plans side by side: price, what each includes, a button",
	fields: [
		{ key: "title", label: "Title", kind: "text", max: 160 },
		{ key: "sub", label: "Text under the title", kind: "textarea", max: 500 },
		{
			key: "items",
			label: "Packages",
			kind: "items",
			itemLabel: "package",
			maxItems: 4,
			help: "With none, a client's plan shows the products marked “Show on client plans” in Access. A package that leads to a product you do not sell now is left out of a client's plan.",
			fields: [
				{ key: "name", label: "Name", kind: "text", max: 80 },
				{ key: "badge", label: "Badge", kind: "text", max: 40, help: "Makes this package stand out (for example: Most reach)." },
				{ key: "price", label: "Price", kind: "text", max: 30, help: "For example $500. On a client's plan, a package that leads to a product shows that product's own price." },
				{ key: "period", label: "After the price", kind: "text", max: 40, help: "For example: a month" },
				{ key: "line", label: "In one line", kind: "textarea", max: 240 },
				{ key: "points", label: "What it includes", kind: "lines", max: 200, maxItems: 14 },
				{ key: "note", label: "Small print", kind: "textarea", max: 300 },
				{ key: "button", label: "Button", kind: "text", max: 40 },
				{ key: "link", label: "Button leads to", kind: "link", help: "A product's own address from Access (/buy/…), or any page. Empty: no button." },
			],
		},
		{ key: "note", label: "Under the packages", kind: "textarea", max: 500 },
	],
	empty: () => ({ title: "", sub: "", items: [], note: "" }),
});
