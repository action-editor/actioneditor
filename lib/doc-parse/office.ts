/**
 * Word (.docx) and PowerPoint (.pptx) readers that run in a browser, Node and
 * Workers. Text only, lossy: paragraphs from a document, positioned text boxes
 * from slides (the full slide reader is ./pptx-scene). The /document editor lays these out on pages; the pipeline
 * turns them into text.
 */
import { parsePptxScenes, textOfBody } from "./pptx-scene";
import { parseXml, textOfNode } from "./xml";

type Bytes = ArrayBuffer | Uint8Array;

export type DocxBlock =
	| { type: "paragraph"; text: string; fontSize?: number; bold?: boolean }
	| { type: "spacer"; height: number };

export type PptxTextBox = {
	/** Position and size in points from the slide's top-left corner. */
	x: number;
	y: number;
	width: number;
	height: number;
	text: string;
	fontSize: number;
};

export type ParsedPptx = {
	widthPt: number;
	heightPt: number;
	/** One entry per slide, in slide order. */
	slides: PptxTextBox[][];
};

/**
 * Inflated-size caps for a document's XML parts. A zip states each entry's
 * size, and a few KB can claim (or inflate to) gigabytes; real XML parts are
 * a few MB at most.
 */
export const MAX_OFFICE_ENTRY_BYTES = 64 * 1024 * 1024;
export const MAX_OFFICE_TOTAL_BYTES = 256 * 1024 * 1024;

type LoadedZip = import("jszip");
type ZipEntry = import("jszip").JSZipObject;

/** The size an entry's header states once inflated (JSZip keeps it on `_data`), or null. */
function declaredSize(entry: ZipEntry): number | null {
	const size = (entry as unknown as { _data?: { uncompressedSize?: unknown } })._data?.uncompressedSize;
	return typeof size === "number" && Number.isFinite(size) ? size : null;
}

/**
 * Refuses a zip whose XML parts say they inflate past the caps, before any is
 * inflated. Media (a deck's video) is left out: it is large in real files.
 */
function assertZipSizes(zip: LoadedZip, kind: string): void {
	let total = 0;
	for (const entry of Object.values(zip.files)) {
		if (entry.dir || !/\.(xml|rels)$/i.test(entry.name)) continue;
		const size = declaredSize(entry) ?? 0;
		total += size;
		if (size > MAX_OFFICE_ENTRY_BYTES || total > MAX_OFFICE_TOTAL_BYTES) {
			throw new Error(`Invalid ${kind}: the file inflates to more than this reader takes`);
		}
	}
}

/**
 * An entry's text, inflated a chunk at a time and stopped once it passes
 * {@link MAX_OFFICE_ENTRY_BYTES}: a header can understate the size.
 */
function entryText(entry: ZipEntry, kind: string): Promise<string> {
	type Helper = {
		on(event: "data", cb: (chunk: Uint8Array) => void): Helper;
		on(event: "error", cb: (err: Error) => void): Helper;
		on(event: "end", cb: () => void): Helper;
		pause(): Helper;
		resume(): Helper;
	};
	return new Promise((resolve, reject) => {
		const chunks: Uint8Array[] = [];
		let size = 0;
		let stopped = false;
		const stream = (entry as unknown as { internalStream(type: "uint8array"): Helper }).internalStream("uint8array");
		stream
			.on("data", (chunk) => {
				if (stopped) return;
				size += chunk.byteLength;
				if (size > MAX_OFFICE_ENTRY_BYTES) {
					stopped = true;
					stream.pause();
					reject(new Error(`Invalid ${kind}: the file inflates to more than this reader takes`));
					return;
				}
				chunks.push(chunk);
			})
			.on("error", (err) => {
				if (!stopped) reject(err);
				stopped = true;
			})
			.on("end", () => {
				if (stopped) return;
				const all = new Uint8Array(size);
				let at = 0;
				for (const c of chunks) {
					all.set(c, at);
					at += c.byteLength;
				}
				resolve(new TextDecoder().decode(all));
			})
			.resume();
	});
}

async function loadZip(bytes: Bytes, kind: string) {
	const { default: JSZip } = await import("jszip");
	const zip = await JSZip.loadAsync(bytes);
	assertZipSizes(zip, kind);
	return zip;
}

/** Paragraphs of a .docx, with empty paragraphs as spacers. */
export async function parseDocxBytes(bytes: Bytes): Promise<DocxBlock[]> {
	const zip = await loadZip(bytes, "DOCX");
	const entry = zip.file("word/document.xml");
	const xml = entry ? await entryText(entry, "DOCX") : undefined;
	if (!xml) throw new Error("Invalid DOCX: missing word/document.xml");

	const doc = await parseXml(xml);
	const blocks: DocxBlock[] = [];
	const paragraphs = doc.getElementsByTagName("w:p");
	for (let i = 0; i < paragraphs.length; i++) {
		const p = paragraphs[i]!;
		const texts = p.getElementsByTagName("w:t");
		let text = "";
		for (let t = 0; t < texts.length; t++) text += texts[t]?.textContent ?? "";
		const bold = p.getElementsByTagName("w:b").length > 0;
		const breaks = p.getElementsByTagName("w:br");
		if (!text.trim() && breaks.length === 0) {
			blocks.push({ type: "spacer", height: 10 });
			continue;
		}
		blocks.push({ type: "paragraph", text: text || " ", bold });
	}
	if (blocks.length === 0) {
		const bodyText = textOfNode(doc as never).replace(/\s+/g, " ").trim();
		if (bodyText) blocks.push({ type: "paragraph", text: bodyText });
	}
	return blocks;
}

/**
 * Slide size and the text boxes on each slide of a .pptx, read through the
 * scene reader (./pptx-scene) so a placeholder's box and size come from its
 * layout and master. Tables come in as one box, a row per line.
 */
export async function parsePptxBytes(
	bytes: Bytes,
	onSlide?: (index: number, total: number) => void,
): Promise<ParsedPptx> {
	// The scene reader inflates slides, layouts and media: the stated sizes are checked first.
	await loadZip(bytes, "PPTX");
	const scenes = await parsePptxScenes(bytes, { onSlide });
	const slides = scenes.slides.map((slide) =>
		slide.items.flatMap((item): PptxTextBox[] => {
			if (item.origin !== "slide") return [];
			const { x, y, width, height } = item.transform;
			if (item.kind === "shape" && item.text) {
				const firstRun = item.text.paragraphs.flatMap((p) => p.runs).find((r) => r.text.trim());
				return [{ x, y, width, height, text: textOfBody(item.text), fontSize: Math.max(8, firstRun?.size ?? 16) }];
			}
			if (item.kind === "table") {
				const text = item.rows
					.map((row) =>
						row.cells
							.filter((c) => !c.merged)
							.map((c) => textOfBody(c.text).replace(/\n/g, " "))
							.join(" | "),
					)
					.filter((line) => line.replace(/[|\s]/g, ""))
					.join("\n");
				const firstRun = item.rows.flatMap((r) => r.cells).flatMap((c) => c.text?.paragraphs ?? []).flatMap((p) => p.runs)[0];
				return text ? [{ x, y, width, height, text, fontSize: Math.max(8, firstRun?.size ?? 16) }] : [];
			}
			return [];
		}),
	);
	return { widthPt: scenes.width, heightPt: scenes.height, slides };
}
