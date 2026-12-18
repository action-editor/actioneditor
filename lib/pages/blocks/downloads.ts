import { defineBlock } from "./define";

/**
 * Pictures visitors can download one by one or all at once as a zip (a press
 * kit's logos and screenshots). Only on the site owner's own pages: files on
 * other sites are fetched through this server (/api/pages/files), which is
 * not offered for addresses members and guests choose.
 */
export const downloadsBlock = defineBlock({
	type: "downloads",
	label: "Downloads",
	summary: "Pictures with download links, and all of them as a zip",
	fields: [
		{ key: "title", label: "Title", kind: "text", max: 160 },
		{ key: "sub", label: "Text under the title", kind: "textarea", max: 400 },
		{
			key: "items",
			label: "Files",
			kind: "items",
			itemLabel: "file",
			maxItems: 40,
			fromFiles: { name: "name", image: "src", other: "file" },
			fields: [
				{ key: "name", label: "Name", kind: "text", max: 120, help: "Shown under the picture, and the name of the downloaded file." },
				{ key: "src", label: "Picture address", kind: "image", help: "A file on this site (/landing/og.jpg) or an https:// address." },
				{ key: "alt", label: "Description", kind: "text", max: 240, help: "Read aloud by screen readers." },
				{ key: "file", label: "File to download instead", kind: "image", anyFile: true, help: "Leave empty to download the picture itself. Or the address of a larger version, an SVG, a PDF or a zip." },
			],
		},
		{ key: "zip", label: "Download all", kind: "select", options: [{ value: "show", label: "Show a button for a zip of every file" }, { value: "hide", label: "No button" }] },
		{ key: "zipName", label: "Name of the zip", kind: "text", max: 80, help: "Without .zip. Leave empty to use the title." },
	],
	empty: () => ({ title: "Downloads", sub: "", items: [], zip: "show", zipName: "" }),
});
