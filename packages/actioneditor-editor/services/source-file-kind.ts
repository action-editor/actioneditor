/**
 * What a file listed under Sources becomes on the timeline, by the rule the
 * library's import goes by (ProjectAssetsSections handleFileImport, then the
 * store's importMedia): a Lottie document by its name (.json, .lottie), a 3D
 * model by its name (.glb, .gltf, .vrm), and anything else by what
 * libraryFileKind reads from its MIME type, its name and its URL. Two kinds the
 * library's import does not take have an add of their own in the editor: an
 * SVG goes on as a graphic (the add editor_add_svg makes) and an SRT file as
 * captions (the captions import, importSRT).
 *
 * Everything else has no clip on the timeline, and is refused by its type:
 * nothing here guesses what a PDF or a spreadsheet should become.
 */

import { extFromUrl, extOf, libraryFileKind } from "../editor/library-file-kind";

export type SourceAddKind = "video" | "audio" | "image" | "svg" | "lottie" | "model" | "captions";

export type SourceKindVerdict =
	| { ok: true; kind: SourceAddKind }
	/** `type` names the file's type for a person ("a PDF"); `error` is the sentence a refusal shows. */
	| { ok: false; type: string; error: string };

/** The types with no clip on the timeline, as a person would name them. */
const NO_CLIP_TYPES: Record<string, string> = {
	pdf: "a PDF",
	doc: "a Word document",
	docx: "a Word document",
	odt: "a text document",
	pages: "a Pages document",
	rtf: "an RTF document",
	txt: "a text file",
	md: "a Markdown file",
	csv: "a CSV file",
	tsv: "a TSV file",
	xls: "a spreadsheet",
	xlsx: "a spreadsheet",
	ods: "a spreadsheet",
	numbers: "a spreadsheet",
	ppt: "a slide deck",
	pptx: "a slide deck",
	key: "a slide deck",
	odp: "a slide deck",
	zip: "a zip archive",
	rar: "an archive",
	"7z": "an archive",
	tar: "an archive",
	gz: "an archive",
	html: "a web page",
	htm: "a web page",
	psd: "a Photoshop file",
	ai: "an Illustrator file",
	eps: "an EPS file",
	ass: "ASS captions",
	ssa: "SSA captions",
};

/** The same names by MIME type, for a file whose name carries no extension. */
const NO_CLIP_MIME: Record<string, string> = {
	"application/pdf": "a PDF",
	"text/plain": "a text file",
	"text/csv": "a CSV file",
	"text/markdown": "a Markdown file",
	"text/html": "a web page",
	"application/zip": "a zip archive",
	"application/msword": "a Word document",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document": "a Word document",
	"application/vnd.ms-excel": "a spreadsheet",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "a spreadsheet",
	"application/vnd.ms-powerpoint": "a slide deck",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": "a slide deck",
};

function refused(name: string, type: string): SourceKindVerdict {
	return { ok: false, type, error: `${name} is ${type}, which has no clip on the timeline.` };
}

/** The kind a Sources file goes on the timeline as, or why it cannot. */
export function sourceAddKind(
	name: string,
	contentType?: string | null,
	url?: string | null,
): SourceKindVerdict {
	const ext = extOf(name) || extFromUrl(url);
	const mime = (contentType ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
	// By name, as the library's import tells a Lottie from footage.
	if (ext === "json" || ext === "lottie") return { ok: true, kind: "lottie" };
	if (ext === "svg" || mime === "image/svg+xml") return { ok: true, kind: "svg" };
	if (ext === "srt" || mime === "application/x-subrip") return { ok: true, kind: "captions" };
	if (ext === "vtt" || mime === "text/vtt") {
		return {
			ok: false,
			type: "WebVTT captions",
			error: `${name} is WebVTT captions, which the captions import does not read: it takes SRT.`,
		};
	}
	const kind = libraryFileKind(name, contentType, url);
	if (kind === "video" || kind === "audio" || kind === "image" || kind === "model") return { ok: true, kind };
	const type = NO_CLIP_TYPES[ext] ?? NO_CLIP_MIME[mime] ?? (ext ? `a .${ext} file` : "");
	if (!type) {
		return {
			ok: false,
			type: "a file of unknown type",
			error: `The editor cannot tell what ${name} is, so it has no clip on the timeline.`,
		};
	}
	return refused(name, type);
}

/** Whether a kind goes in as a library item (bytes the project keeps), rather than as content inside the project. */
export function isLibraryKind(kind: SourceAddKind): kind is "video" | "audio" | "image" | "model" {
	return kind === "video" || kind === "audio" || kind === "image" || kind === "model";
}
