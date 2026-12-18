/**
 * Open plain text / markdown as a paginated local document.
 */
import {
	type LaidOutBlock,
	layoutBlocksIntoDocument,
} from "../docx/layout-docx-pages";
import { createBlankDocument, touchDocument } from "../model/create-document";
import type { DocumentModel, PagesSourceKind } from "../model/types";

export type OpenTextProgress = {
	phase: "reading" | "pages" | "done";
	message: string;
};

const HEADING = /^(#{1,6})\s+(.*)$/;
const BULLET = /^[-*+]\s+(.*)$/;
const NUMBERED = /^\d+[.)]\s+(.*)$/;

export function blocksFromPlainText(
	text: string,
	markdown: boolean,
): LaidOutBlock[] {
	const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
	const blocks: LaidOutBlock[] = [];
	let blankRun = 0;

	for (const raw of lines) {
		const line = raw.replace(/\s+$/, "");
		if (!line.trim()) {
			blankRun += 1;
			if (blankRun === 1) blocks.push({ type: "spacer", height: 10 });
			continue;
		}
		blankRun = 0;

		if (markdown) {
			const heading = line.match(HEADING);
			if (heading) {
				const level = heading[1]!.length;
				const fontSize =
					level === 1 ? 22 : level === 2 ? 18 : level === 3 ? 15 : 13;
				blocks.push({
					type: "paragraph",
					text: heading[2]!.trim() || " ",
					fontSize,
					bold: true,
				});
				continue;
			}
			const bullet = line.match(BULLET);
			if (bullet) {
				blocks.push({ type: "paragraph", text: `• ${bullet[1]!.trim()}` });
				continue;
			}
			const numbered = line.match(NUMBERED);
			if (numbered) {
				blocks.push({ type: "paragraph", text: line.trim() });
				continue;
			}
		}

		blocks.push({ type: "paragraph", text: line });
	}

	if (blocks.length === 0) {
		blocks.push({ type: "paragraph", text: " " });
	}
	return blocks;
}

function titleFromFileName(name: string): string {
	return name.replace(/\.(md|markdown|txt)$/i, "") || "Document";
}

export async function openLocalTextFile(
	file: File,
	options?: {
		documentId?: string;
		markdown?: boolean;
		onProgress?: (p: OpenTextProgress) => void;
	},
): Promise<DocumentModel> {
	const onProgress = options?.onProgress;
	onProgress?.({ phase: "reading", message: "Reading local text file…" });
	const text = await file.text();
	const ext = file.name.includes(".")
		? file.name.slice(file.name.lastIndexOf(".") + 1).toLowerCase()
		: "";
	const markdown = options?.markdown ?? (ext === "md" || ext === "markdown");
	const sourceKind: PagesSourceKind = markdown ? "md" : "txt";

	onProgress?.({ phase: "pages", message: "Laying out pages locally…" });
	let doc = createBlankDocument({
		id: options?.documentId,
		title: titleFromFileName(file.name),
	});
	doc = layoutBlocksIntoDocument(doc, blocksFromPlainText(text, markdown));
	doc.sourceKind = sourceKind;
	doc.sourceFileName = file.name;

	onProgress?.({
		phase: "done",
		message: "Local text ready (paginated layout).",
	});
	return touchDocument(doc);
}
