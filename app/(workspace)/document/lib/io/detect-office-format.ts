/**
 * Detect local office / sheet file kinds from magic bytes + light structure.
 * Runs entirely in-browser — no network.
 */

export type DetectedOfficeFormat =
	| "pdf"
	| "docx"
	| "pptx"
	| "xlsx"
	| "doc"
	| "ppt"
	| "xls"
	| "csv"
	| "tsv"
	| "txt"
	| "md"
	| "unknown";

function startsWithBytes(bytes: Uint8Array, sig: number[]): boolean {
	if (bytes.length < sig.length) return false;
	return sig.every((b, i) => bytes[i] === b);
}

function asciiAt(bytes: Uint8Array, offset: number, text: string): boolean {
	if (bytes.length < offset + text.length) return false;
	for (let i = 0; i < text.length; i++) {
		if (bytes[offset + i] !== text.charCodeAt(i)) return false;
	}
	return true;
}

function decodeAscii(bytes: Uint8Array, max = 4096): string {
	const n = Math.min(bytes.length, max);
	let s = "";
	for (let i = 0; i < n; i++) s += String.fromCharCode(bytes[i]!);
	return s;
}

async function peekZipPaths(bytes: Uint8Array): Promise<string[]> {
	try {
		const JSZip = (await import("jszip")).default;
		const zip = await JSZip.loadAsync(bytes);
		return Object.keys(zip.files);
	} catch {
		return [];
	}
}

function hasBinaryControlChars(sample: string): boolean {
	for (let i = 0; i < sample.length; i++) {
		const code = sample.charCodeAt(i);
		// C0 controls excluding TAB (9), LF (10), CR (13)
		if (code < 32 && code !== 9 && code !== 10 && code !== 13) return true;
	}
	return false;
}

function sniffDelimited(text: string): "csv" | "tsv" | null {
	const sample = text.slice(0, 8000);
	if (!sample.trim()) return null;
	// Reject binary-ish content
	if (hasBinaryControlChars(sample)) return null;
	const lines = sample
		.split(/\r?\n/)
		.filter((l) => l.length > 0)
		.slice(0, 20);
	if (lines.length === 0) return null;
	const tabs = lines.reduce((n, l) => n + (l.match(/\t/g)?.length ?? 0), 0);
	const commas = lines.reduce((n, l) => n + (l.match(/,/g)?.length ?? 0), 0);
	if (tabs > commas && tabs >= lines.length) return "tsv";
	if (commas >= Math.max(1, lines.length - 1)) return "csv";
	return null;
}

function oleKindFromNames(names: string[]): "doc" | "ppt" | "xls" | null {
	const lower = names.map((n) => n.toLowerCase());
	const joined = lower.join("|");
	if (
		joined.includes("workbook") ||
		joined.includes("book") ||
		lower.some((n) => n.includes("xls"))
	) {
		// BIFF often has "Workbook" stream
		if (
			lower.some(
				(n) => n === "workbook" || n.endsWith("/workbook") || n === "book",
			)
		) {
			return "xls";
		}
	}
	if (lower.some((n) => n.includes("worddocument"))) return "doc";
	if (
		lower.some(
			(n) =>
				n.includes("powerpoint document") ||
				n.includes("pp40") ||
				n === "current user",
		)
	) {
		return "ppt";
	}
	if (lower.some((n) => n.includes("workbook") || n === "book")) return "xls";
	return null;
}

export async function detectOfficeFormat(
	file: File | Blob,
	fileName = file instanceof File ? file.name : "file",
): Promise<DetectedOfficeFormat> {
	const buf = await file
		.slice(0, Math.min(file.size, 512 * 1024))
		.arrayBuffer();
	const bytes = new Uint8Array(buf);
	const ext = fileName.includes(".")
		? fileName.slice(fileName.lastIndexOf(".") + 1).toLowerCase()
		: "";

	if (startsWithBytes(bytes, [0x25, 0x50, 0x44, 0x46])) return "pdf"; // %PDF

	// OLE2 compound file
	if (startsWithBytes(bytes, [0xd0, 0xcf, 0x11, 0xe0])) {
		try {
			const CFB = await import("cfb");
			const full = new Uint8Array(await file.arrayBuffer());
			const cfb = CFB.parse(full);
			const names = cfb.FileIndex.map((f) => f.name);
			const kind = oleKindFromNames(names);
			if (kind) return kind;
		} catch {
			/* fall through to extension */
		}
		if (ext === "doc") return "doc";
		if (ext === "ppt") return "ppt";
		if (ext === "xls") return "xls";
		return "unknown";
	}

	// ZIP / OOXML
	if (
		startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04]) ||
		startsWithBytes(bytes, [0x50, 0x4b, 0x05, 0x06])
	) {
		const paths = await peekZipPaths(new Uint8Array(await file.arrayBuffer()));
		const joined = paths.join("\n").toLowerCase();
		if (joined.includes("word/")) return "docx";
		if (joined.includes("ppt/")) return "pptx";
		if (joined.includes("xl/") || joined.includes("worksheets/")) return "xlsx";
		if (ext === "docx") return "docx";
		if (ext === "pptx") return "pptx";
		if (ext === "xlsx") return "xlsx";
		return "unknown";
	}

	// Text delimiters — honor explicit text extensions before comma sniffing
	// so prose with commas is not treated as CSV.
	if (ext === "txt") return "txt";
	if (ext === "md" || ext === "markdown") return "md";
	if (ext === "csv") return "csv";
	if (ext === "tsv" || ext === "tab") return "tsv";
	const text = decodeAscii(bytes);
	const delim = sniffDelimited(text);
	if (delim) return delim;
	if (!hasBinaryControlChars(text) && text.trim()) return "txt";

	if (ext === "pdf") return "pdf";
	if (ext === "docx") return "docx";
	if (ext === "pptx") return "pptx";
	if (ext === "xlsx") return "xlsx";
	if (ext === "doc") return "doc";
	if (ext === "ppt") return "ppt";
	if (ext === "xls") return "xls";

	// Unused helper keeps tree-shake calm for asciiAt in future magic checks
	void asciiAt;
	return "unknown";
}

export function isWorkbookFormat(fmt: DetectedOfficeFormat): boolean {
	return fmt === "xlsx" || fmt === "xls" || fmt === "csv" || fmt === "tsv";
}

export function isPagesFormat(fmt: DetectedOfficeFormat): boolean {
	return (
		fmt === "pdf" ||
		fmt === "docx" ||
		fmt === "pptx" ||
		fmt === "doc" ||
		fmt === "ppt" ||
		fmt === "txt" ||
		fmt === "md"
	);
}
