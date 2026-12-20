/**
 * When the director asks a question the chat can answer with a control
 * instead of typed text: a file row, a color picker, or a font dropdown.
 */

import { parseBrandGuide, type BrandGuide } from "@/lib/pipeline/brand-guide";

export type DirectorAskKind =
	| "file"
	| "logo"
	| "colors"
	| "fonts"
	| "voice"
	| "karaoke"
	| "ratio"
	| "length";

/** The lengths the chat offers when a slideshow request did not say one. */
export const LENGTH_CHOICES = ["30 seconds", "45 seconds", "60 seconds", "90 seconds"] as const;

export interface DirectorAsk {
	kind: DirectorAskKind;
	text: string;
}

export interface ColorSwatch {
	id: string;
	label: string;
	background: string;
	text: string;
	accent: string;
}

export const COLOR_SWATCHES: ColorSwatch[] = [
	{ id: "deep-blue", label: "Deep Blue", background: "#0a2540", text: "#ffffff", accent: "#4aa8ff" },
	{ id: "midnight", label: "Midnight", background: "#111118", text: "#ffffff", accent: "#a16bff" },
	{ id: "sunset", label: "Sunset", background: "#2b1530", text: "#fff4ec", accent: "#ff8a5c" },
	{ id: "forest", label: "Forest", background: "#0f2a1d", text: "#f1fff5", accent: "#46d39a" },
	{ id: "clean-light", label: "Clean Light", background: "#f7f8fb", text: "#15233b", accent: "#2563eb" },
	{ id: "mono-bold", label: "Mono Bold", background: "#000000", text: "#ffffff", accent: "#ffd400" },
];

const FILE_DUMP = /\n*Files:\s*[^\n]+/i;

export function stripFileDump(text: string): string {
	return text.replace(FILE_DUMP, "").replace(/\n{3,}/g, "\n\n").trim();
}

function asking(text: string, topic: RegExp): boolean {
	if (!topic.test(text)) return false;
	return /\?/.test(text) || /\b(pick|choose|which|what|want)\b/i.test(text);
}

/**
 * The control to show under a director reply, when the reply is a choice.
 * `slideChoices: false` (the tab Director, which has no storyboard flow) shows
 * only the file picker: a reply that mentions a voice or colors there is not
 * one of the slideshow's questions.
 */
export function directorAskForReply(text: string, opts: { slideChoices?: boolean } = {}): DirectorAsk | null {
	const raw = text.trim();
	if (!raw) return null;
	const dumped = FILE_DUMP.test(raw);
	const body = stripFileDump(raw);
	if (opts.slideChoices === false) return fileAsk(raw, body, dumped);
	if (asking(raw, /\blogo\b/i)) {
		return { kind: "logo", text: body || "Want a logo on the slides? You can skip it." };
	}
	if (asking(raw, /\bfonts?\b/i)) {
		return { kind: "fonts", text: body || "Which fonts should the slides use?" };
	}
	if (asking(raw, /\b(colou?rs?|palette|color scheme)\b/i)) {
		return { kind: "colors", text: body || "Which colors should the slides use?" };
	}
	if (asking(raw, /\bkaraoke\b/i)) {
		return { kind: "karaoke", text: body || "Highlight each spoken word?" };
	}
	if (
		/\b(read the slides|explain more)\b/i.test(raw) ||
		asking(raw, /\b(voice|narrat)/i)
	) {
		return { kind: "voice", text: body || "Should a voice read the slides or say more?" };
	}
	if (asking(raw, /\b(aspect|shape|ratio|9:16|16:9)\b/i)) {
		return { kind: "ratio", text: body || "Which shape?" };
	}
	if (asking(raw, /\b(how long|seconds long|length)\b/i) && /\b(slide|video|deck)/i.test(raw)) {
		return { kind: "length", text: body || "How long should it run?" };
	}
	return fileAsk(raw, body, dumped);
}

function fileAsk(raw: string, body: string, dumped: boolean): DirectorAsk | null {
	if (
		dumped ||
		/\b(which file|pick a file|choose a file|which video|pick a video|which source|file id|fileId|provider and file)\b/i.test(
			raw,
		)
	) {
		return { kind: "file", text: body || "Which file?" };
	}
	return null;
}

export function brandFromColors(
	background: string,
	text: string,
	accent: string,
): BrandGuide {
	return parseBrandGuide({
		colors: { primary: background, accent },
		fonts: {
			heading: { color: text },
			body: { color: text },
		},
	});
}

export function brandFromFonts(heading: string, body: string): BrandGuide {
	return parseBrandGuide({
		fonts: {
			heading: { family: heading },
			body: { family: body },
		},
	});
}

export function brandFromLogo(file: {
	url?: string;
	name?: string;
	fileId?: string;
	contentType?: string;
}): BrandGuide {
	if (!file.url?.trim()) return {};
	return parseBrandGuide({
		logo: {
			url: file.url.trim(),
			name: file.name,
			fileId: file.fileId,
			contentType: file.contentType,
		},
	});
}
