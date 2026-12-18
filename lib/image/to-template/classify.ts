import { normalizeMergeKey } from "@/lib/bulk-generate/merge-keys";
import type {
	ImageTemplateClass,
	ImageTemplatePlan,
	LineRole,
	PictureRole,
	TemplateLine,
	TemplatePicture,
} from "./types";

const CLASSES = new Set<ImageTemplateClass>(["photo", "text", "mixed"]);
const LINE_ROLES = new Set<LineRole>([
	"eyebrow",
	"headline",
	"price",
	"body",
	"meta",
	"brand",
	"cta",
]);
const PICTURE_ROLES = new Set<PictureRole>(["background", "person", "product"]);

const HEX_RE = /#([0-9a-fA-F]{6})/;

function asClass(raw: unknown): ImageTemplateClass | null {
	return typeof raw === "string" && CLASSES.has(raw as ImageTemplateClass)
		? (raw as ImageTemplateClass)
		: null;
}

function hexOr(raw: unknown, fallback: string): string {
	if (typeof raw !== "string") return fallback;
	const match = raw.match(HEX_RE);
	return match ? `#${match[1].toLowerCase()}` : fallback;
}

function roleForKey(key: string): LineRole {
	if (key.includes("PRICE")) return "price";
	if (key.includes("CTA") || key.includes("BUTTON")) return "cta";
	if (key.includes("EYEBROW") || key.includes("KICKER")) return "eyebrow";
	if (key.includes("BRAND") || key.includes("LOGO")) return "brand";
	if (key.includes("BODY") || key.includes("META")) return key.includes("META") ? "meta" : "body";
	return "headline";
}

function pictureKey(role: PictureRole, index: number): string {
	if (role === "person") return "PORTRAIT";
	if (role === "product") return index === 0 ? "PRODUCT" : `PRODUCT_${index + 1}`;
	return "BG";
}

function parseLines(raw: unknown): TemplateLine[] {
	if (!Array.isArray(raw)) return [];
	const lines: TemplateLine[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const row = item as Record<string, unknown>;
		const text = typeof row.text === "string" ? row.text.trim() : "";
		if (!text) continue;
		const role = LINE_ROLES.has(row.role as LineRole)
			? (row.role as LineRole)
			: roleForKey(String(row.key ?? ""));
		let key = normalizeMergeKey(typeof row.key === "string" ? row.key : role);
		if (!key) key = normalizeMergeKey(role);
		if (seen.has(key)) key = `${key}_${lines.length + 1}`;
		seen.add(key);
		const accent =
			row.accent === true || role === "price" || role === "cta";
		lines.push({ key, role, text, accent });
	}
	return lines.slice(0, 12);
}

function parsePictures(raw: unknown, imageClass: ImageTemplateClass): TemplatePicture[] {
	if (imageClass === "text") return [];
	if (imageClass === "photo") return [{ key: "PHOTO", role: "background" }];
	const pictures: TemplatePicture[] = [];
	const seen = new Set<string>();
	if (Array.isArray(raw)) {
		for (const item of raw) {
			if (!item || typeof item !== "object") continue;
			const row = item as Record<string, unknown>;
			const role = PICTURE_ROLES.has(row.role as PictureRole)
				? (row.role as PictureRole)
				: "background";
			let key = normalizeMergeKey(typeof row.key === "string" ? row.key : "");
			if (!key) key = pictureKey(role, pictures.length);
			if (seen.has(key)) continue;
			seen.add(key);
			pictures.push({ key, role });
		}
	}
	if (!pictures.some((p) => p.role === "background")) {
		pictures.unshift({ key: "BG", role: "background" });
	}
	return pictures.slice(0, 4);
}

function sliceJson(text: string): string {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) return text.trim();
	return text.slice(start, end + 1);
}

/** Parse the 9B JSON. Returns null when it is not a plan. */
export function parseImageTemplatePlan(text: string): ImageTemplatePlan | null {
	let obj: Record<string, unknown>;
	try {
		obj = JSON.parse(sliceJson(text)) as Record<string, unknown>;
	} catch {
		return null;
	}
	const imageClass = asClass(obj.class);
	if (!imageClass) return null;
	return {
		class: imageClass,
		lines: imageClass === "photo" ? [] : parseLines(obj.lines),
		pictures: parsePictures(obj.pictures, imageClass),
		fieldColor: hexOr(obj.fieldColor, "#f4f4f5"),
		accentColor: hexOr(obj.accentColor, "#2563eb"),
		fontHint: typeof obj.fontHint === "string" ? obj.fontHint.slice(0, 80) : "",
	};
}

/**
 * Guess a plan from the vision transcript when the 9B reply is empty.
 * Designed copy of more than a short sign is text. A person plus copy is mixed.
 */
export function heuristicImageTemplatePlan(opts: {
	ocrText: string;
	askAnswer: string;
}): ImageTemplatePlan {
	const ocr = opts.ocrText.trim();
	const ask = opts.askAnswer.toLowerCase();
	const designed =
		ocr.length > 40 &&
		!/sign|shirt|label on|written on the/.test(ask);
	const person = /person|portrait|face|man|woman/.test(ask);
	const imageClass: ImageTemplateClass = designed
		? person
			? "mixed"
			: "text"
		: "photo";
	const lines =
		imageClass === "photo"
			? []
			: ocr
					.split(/\n+/)
					.map((line) => line.trim())
					.filter(Boolean)
					.slice(0, 8)
					.map((text, index) => ({
						key: index === 0 ? "HEADLINE" : index === 1 ? "BODY" : `LINE_${index + 1}`,
						role: (index === 0 ? "headline" : "body") as LineRole,
						text,
						accent: false,
					}));
	const fieldMatch = opts.askAnswer.match(/field[^#\n]*?(#[0-9a-fA-F]{6})/i);
	const accentMatch = opts.askAnswer.match(/accent[^#\n]*?(#[0-9a-fA-F]{6})/i);
	return {
		class: imageClass,
		lines,
		pictures: parsePictures([], imageClass),
		fieldColor: fieldMatch ? fieldMatch[1].toLowerCase() : "#f4f4f5",
		accentColor: accentMatch ? accentMatch[1].toLowerCase() : "#2563eb",
		fontHint: ask,
	};
}
