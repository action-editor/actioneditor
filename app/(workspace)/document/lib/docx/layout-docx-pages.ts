import type { DocxBlock } from "@/lib/doc-parse/office";
import { newId } from "../model/ids";
import { resolvePageSizePt } from "../model/page-sizes";
import type {
	DocumentModel,
	DocumentPage,
	DocumentPageSize,
	TextElement,
} from "../model/types";

/** The blocks lib/doc-parse reads from a .docx (and plain text makes). */
export type LaidOutBlock = DocxBlock;

const MARGIN = 48;
const DEFAULT_SIZE = 12;
const LINE_GAP = 4;

export function layoutBlocksIntoDocument(
	doc: DocumentModel,
	blocks: LaidOutBlock[],
	pageSize?: DocumentPageSize,
): DocumentModel {
	const size = pageSize ?? doc.pageSize;
	const { widthPt, heightPt } = resolvePageSizePt(size);
	// Editor underlays historically used scale 1.5 for PDFs; for office we use 1:1 pt.
	const pageW = widthPt;
	const pageH = heightPt;
	const contentW = Math.max(40, pageW - MARGIN * 2);

	const pages: DocumentPage[] = [];
	const elements: TextElement[] = [];
	let pageId = newId("page");
	let order = 0;
	let y = MARGIN;

	const pushPage = () => {
		pages.push({ id: pageId, order });
		order += 1;
		pageId = newId("page");
		y = MARGIN;
	};
	pushPage();

	const ensureSpace = (h: number) => {
		if (y + h > pageH - MARGIN) {
			pushPage();
		}
	};

	for (const block of blocks) {
		if (block.type === "spacer") {
			ensureSpace(block.height);
			y += block.height;
			continue;
		}
		const fontSize = block.fontSize ?? DEFAULT_SIZE;
		const lineHeight = fontSize * 1.25;
		const approxChars = Math.max(8, Math.floor(contentW / (fontSize * 0.55)));
		const text = block.text || " ";
		const lines: string[] = [];
		let remaining = text;
		while (remaining.length > approxChars) {
			let breakAt = remaining.lastIndexOf(" ", approxChars);
			if (breakAt < approxChars * 0.5) breakAt = approxChars;
			lines.push(remaining.slice(0, breakAt));
			remaining = remaining.slice(breakAt).replace(/^\s+/, "");
		}
		if (remaining) lines.push(remaining);
		if (lines.length === 0) lines.push("");

		for (const line of lines) {
			ensureSpace(lineHeight + LINE_GAP);
			elements.push({
				id: newId("el"),
				type: "text",
				pageId: pages[pages.length - 1]!.id,
				x: MARGIN,
				y,
				width: contentW,
				height: lineHeight,
				rotation: 0,
				flow: "locked",
				text: line,
				fontFamily: "Helvetica, Arial, sans-serif",
				fontSize,
				fontWeight: block.bold ? "bold" : "normal",
				fontStyle: "normal",
				underline: false,
				fill: "#111827",
				lineHeight: 1.15,
				textAlign: "left",
			});
			y += lineHeight + LINE_GAP;
		}
		y += 6;
	}

	return {
		...doc,
		pageSize: size,
		pages,
		elements,
	};
}
