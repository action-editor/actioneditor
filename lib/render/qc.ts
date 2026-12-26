/**
 * The pure parts of queue_qc_render, shared by the tab handler
 * (packages/actioneditor-editor/services/browser-qc.ts) and mirrored from the box's
 * workers/ai-image-video/src/qc-job.mjs and ffmpeg-media.mjs (the worker cannot import
 * TypeScript; test/qc-render.test.ts holds the two in lockstep). Sample
 * times, beat windows, the layout prompt and its grammar, the layout
 * verdict, and the brand-text verdict.
 */

export interface QcBeatWindow {
	id: string;
	label: string;
	startSec: number;
	endSec: number;
	onScreenAny: string[];
	visualAny: string[];
	avoid: string[];
}

export interface QcLayout {
	/** The words the model read on the still; "" when none, null in an answer without the field. */
	text?: string | null;
	/** Text clipped by the frame edge (only text: a cropped face is `subjectCropped`). */
	cutoff: boolean;
	/** A face, head or the main subject cut by the frame edge: a note, never an issue. */
	subjectCropped?: boolean;
	safeArea: boolean;
	unreadable: boolean;
	onScreen?: boolean | null;
	/** The answer was not JSON: the review failed, and says so. */
	invalid?: boolean;
	notes: string;
}

/** Opening, quarter, mid and end stills plus a 1 fps-ish grid of at most `maxGrid`. */
export function qcSampleTimes(durationSec: number, opts: { maxGrid?: number } = {}): number[] {
	const dur = Math.max(0.1, Number(durationSec) || 0.1);
	const maxGrid = Math.min(12, Math.max(1, Number(opts.maxGrid) || 12));
	const layout = [0, Math.min(dur * 0.25, dur), Math.min(dur * 0.5, dur), Math.max(0, dur - 0.05)];
	const seen = new Set<string>();
	const out: number[] = [];
	const push = (t: number) => {
		const x = Math.max(0, Math.min(dur, Number(t)));
		const key = x.toFixed(2);
		if (seen.has(key)) return;
		seen.add(key);
		out.push(x);
	};
	for (const t of layout) push(t);
	const step = Math.max(1, dur / maxGrid);
	for (let t = 0; t < dur && out.length < layout.length + maxGrid; t += step) push(t);
	return out.sort((a, b) => a - b);
}

/** Beats on the rendered clip: each a window, closed at the clip's end when open. */
export function beatWindows(beats: unknown, durationSec: number): QcBeatWindow[] {
	if (!Array.isArray(beats)) return [];
	const dur = Math.max(0.1, Number(durationSec) || 0.1);
	const out: QcBeatWindow[] = [];
	for (const raw of beats as Array<Record<string, unknown>>) {
		if (!raw || typeof raw !== "object") continue;
		const startSec = Math.max(0, Number(raw.startSec) || 0);
		const endRaw = raw.endSec == null ? dur : Number(raw.endSec);
		const endSec = Math.min(dur, Number.isFinite(endRaw) ? endRaw : dur);
		if (endSec <= startSec) continue;
		out.push({
			id: typeof raw.id === "string" ? raw.id : String(raw.label ?? out.length + 1),
			label: typeof raw.label === "string" ? raw.label : `beat ${out.length + 1}`,
			startSec,
			endSec,
			onScreenAny: Array.isArray(raw.onScreenAny) ? raw.onScreenAny.map(String) : [],
			visualAny: Array.isArray(raw.visualAny) ? raw.visualAny.map(String) : [],
			avoid: Array.isArray(raw.avoid) ? raw.avoid.map(String) : [],
		});
	}
	return out.sort((a, b) => a.startSec - b.startSec);
}

/** First, middle, and last moment of every beat window. */
export function beatSampleTimes(windows: QcBeatWindow[], durationSec: number): number[] {
	const dur = Math.max(0.1, Number(durationSec) || 0.1);
	const seen = new Set<string>();
	const out: number[] = [];
	const push = (t: number) => {
		const x = Math.max(0, Math.min(Math.max(0, dur - 0.05), t));
		const key = x.toFixed(2);
		if (seen.has(key)) return;
		seen.add(key);
		out.push(x);
	};
	for (const w of windows) {
		push(w.startSec + 0.1);
		push((w.startSec + w.endSec) / 2);
		push(w.endSec - 0.1);
	}
	return out.sort((a, b) => a - b);
}

/** The frame question for one beat: what must be seen, what must not. */
export function beatQuestion(beat: QcBeatWindow): string {
	const parts: string[] = [];
	if (beat.visualAny.length) parts.push(`Is ${beat.visualAny.join(" or ")} visible?`);
	if (beat.onScreenAny.length) parts.push(`Is the text ${beat.onScreenAny.map((t) => `"${t}"`).join(" or ")} on screen?`);
	if (beat.avoid.length) parts.push(`Reply onScreen false if ${beat.avoid.join(" or ")} appears.`);
	if (parts.length === 0) return "";
	return `${parts.join(" ")} Include onScreen:boolean, true only when every required thing is present.`;
}

function normText(s: unknown): string {
	return String(s ?? "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "");
}

export function editDistance(a: string, b: string): number {
	const dp: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i]);
	for (let j = 1; j <= b.length; j++) dp[0][j] = j;
	for (let i = 1; i <= a.length; i++) {
		for (let j = 1; j <= b.length; j++) {
			dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
		}
	}
	return dp[a.length][b.length];
}

export type BrandTextVerdict =
	| { status: "skipped"; lines: unknown[] }
	| { status: "found"; term: string; lines: unknown[] }
	| { status: "misspelled"; term: string; read: string; lines: unknown[] }
	| { status: "missing"; lines: unknown[] };

/**
 * OCR verdict for a beat window: `found` when a required term is read exactly,
 * `misspelled` when a line is one or two characters off a brand term, else
 * `missing`. `lines` is what was read, for the issue text.
 */
export function brandTextVerdict(
	lines: Array<{ text?: string } | string>,
	wanted: string[] | undefined,
	brandTerms: string[] = [],
): BrandTextVerdict {
	const terms = [...new Set([...(wanted ?? []), ...(brandTerms ?? [])].map(String).filter(Boolean))];
	if (terms.length === 0) return { status: "skipped", lines };
	const read = lines.map((l) => normText(typeof l === "string" ? l : l.text));
	for (const term of terms) {
		const t = normText(term);
		if (t && read.some((r) => r.includes(t))) return { status: "found", term, lines };
	}
	for (const term of terms) {
		const t = normText(term);
		if (t.length < 4) continue;
		for (const r of read) {
			for (let i = 0; i + t.length - 1 <= r.length && i < 200; i++) {
				const window = r.slice(i, i + t.length);
				if (window && editDistance(window, t) <= Math.max(1, Math.floor(t.length / 5))) {
					return { status: "misspelled", term, read: window, lines };
				}
			}
		}
	}
	return { status: "missing", lines };
}

/**
 * On the check queued by itself after a pipeline's render, when it goes to the person's own machine
 * and that has no graphics card (lib/mcp/vision-tab-route.ts): the file and the nudity check only.
 * The picture model takes about a minute a picture there (a free Hugging Face Space, 2026-12-25),
 * and the machine's page does one such job at a time, while the quick check takes seconds. The
 * verdict says `quick`, so nothing posts by itself on it (lib/pipeline/agent/dispatch.ts). A check
 * asked for by name looks at the pictures.
 */
export const QC_QUICK_ARG = "__quickCheck";

export const LAYOUT_SYSTEM = `You are a visual QC reviewer for short social videos.
Look only at the still frames. Reply with a single JSON object, no markdown:
{"text":string,"cutoff":boolean,"subjectCropped":boolean,"safeArea":boolean,"unreadable":boolean,"notes":string}
Rules:
- text: the written words on screen (titles, captions, CTAs, lower thirds) exactly as they read; "" when the frame shows no written words. Faces, people, hands and objects are not text.
- cutoff: true only if a word from text is clipped by the frame edge or cut mid-word. A face, head, hand, body or object cut by the edge is not a cutoff.
- subjectCropped: true if a person's face or head, or the main subject, is cut by the frame edge.
- safeArea: true when the text sits in the vertical center ~80% (leave ~10–15% at the top and ~15–20% at the bottom clear for platform UI), and true when there is no text. false only if text is in those bands or off-screen.
- unreadable: true if text is too small, low-contrast, or motion-blurred to read; false when there is no text.
- notes: one short sentence.`;

/**
 * The grammar the tab's small model decodes the layout verdict under; the
 * box's Qwen3-VL answers the prose prompt alone. `text` comes first so the
 * model names the words before it judges them. `onScreen` is optional: it is
 * only asked for with a question.
 */
export const LAYOUT_SCHEMA = {
	type: "object",
	properties: {
		text: { type: "string" },
		cutoff: { type: "boolean" },
		subjectCropped: { type: "boolean" },
		safeArea: { type: "boolean" },
		unreadable: { type: "boolean" },
		onScreen: { type: "boolean" },
		notes: { type: "string" },
	},
	required: ["text", "cutoff", "subjectCropped", "safeArea", "unreadable", "notes"],
	additionalProperties: false,
} as const;

export function parseLayout(text: unknown): QcLayout {
	const raw = String(text ?? "").trim();
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	const slice = start >= 0 && end > start ? raw.slice(start, end + 1) : raw;
	try {
		const obj = JSON.parse(slice) as Record<string, unknown>;
		return {
			text: typeof obj.text === "string" ? obj.text.trim().slice(0, 200) : null,
			cutoff: obj.cutoff === true,
			subjectCropped: obj.subjectCropped === true,
			safeArea: obj.safeArea !== false,
			unreadable: obj.unreadable === true,
			onScreen: obj.onScreen === false ? false : obj.onScreen === true ? true : null,
			notes: typeof obj.notes === "string" ? obj.notes.slice(0, 280) : "",
		};
	} catch {
		return { text: null, cutoff: true, subjectCropped: false, safeArea: false, unreadable: true, invalid: true, notes: "layout model returned non-JSON" };
	}
}

/** Answers that mean "no words" when a model fills the text field anyway. */
const NO_TEXT = /^(?:none|no text|n\/a|na|null|nothing|-+|\.+|"+|'+)$/i;

/**
 * The words the layout model says are on screen: its `text` field, or (for an
 * answer without the field) a quoted phrase in its notes, as in "The text
 * 'Follow for more' is clipped". Empty when it named none.
 */
export function layoutText(layout: QcLayout): string {
	if (typeof layout.text === "string") {
		const own = layout.text.trim();
		return own && !NO_TEXT.test(own) ? own : "";
	}
	// An answer without the field: a phrase in quotes, not the apostrophes of "speaker's ... isn't".
	const quoted = /(?:^|[\s(])["'\u2018\u201c]([^"'\u2019\u201d]{2,80})["'\u2019\u201d](?=$|[\s.,;:!?)])/.exec(layout.notes ?? "");
	return quoted ? quoted[1].trim() : "";
}

/** A line the text detector found, in the pixels of a `width` × `height` frame. */
export interface QcTextLine {
	x: number;
	y: number;
	width: number;
	height: number;
	text?: string;
}

/** What PP-OCR read on a reviewed still; absent when OCR did not run. */
export interface QcOcrRead {
	lines: QcTextLine[];
	width: number;
	height: number;
}

/** A line within this fraction of the frame edge is touching it. */
export const TEXT_EDGE_FRACTION = 0.02;
/** The platform-UI bands: text reaching into the top 10% or the bottom 15% is outside the safe area. */
export const SAFE_TOP_FRACTION = 0.1;
export const SAFE_BOTTOM_FRACTION = 0.15;

export function ocrTextAtEdge(ocr: QcOcrRead): boolean {
	const ex = ocr.width * TEXT_EDGE_FRACTION;
	const ey = ocr.height * TEXT_EDGE_FRACTION;
	return ocr.lines.some((l) => l.x <= ex || l.y <= ey || l.x + l.width >= ocr.width - ex || l.y + l.height >= ocr.height - ey);
}

export function ocrTextOutsideSafeArea(ocr: QcOcrRead): boolean {
	const top = ocr.height * SAFE_TOP_FRACTION;
	const bottom = ocr.height * (1 - SAFE_BOTTOM_FRACTION);
	return ocr.lines.some((l) => l.y < top || l.y + l.height > bottom);
}

/** Whether a verdict makes a text claim worth checking against OCR: words named and a cutoff or safe-area flag. */
export function layoutNeedsOcr(layout: QcLayout): boolean {
	return !layout.invalid && layoutText(layout) !== "" && (layout.cutoff || !layout.safeArea);
}

/**
 * What one layout verdict adds to the QC result. Text issues need words: a
 * cutoff, safe-area or unreadable flag on a frame where the model named no
 * text is a cropped face or a hand (the 2026-11-09 QA clip), reported as a
 * note, not an issue. When PP-OCR read the still (`ocr`), a cutoff also needs
 * a line touching the frame edge and a safe-area flag a line in the UI bands.
 * A cropped subject is a note, never an issue.
 */
export function layoutIssues(
	layout: QcLayout,
	t: number,
	question: string,
	ocr?: QcOcrRead | null,
): { onScreenMissing: boolean; issues: string[]; notes: string[] } {
	const at = `t=${t.toFixed(2)}`;
	const issues: string[] = [];
	const notes: string[] = [];
	if (layout.invalid) {
		issues.push(`${at}: layout review failed (the model did not answer in JSON)`);
	} else {
		const words = layoutText(layout);
		if (words) {
			const label = `"${words.length > 40 ? `${words.slice(0, 40)}…` : words}"`;
			if (layout.cutoff) {
				if (!ocr || ocrTextAtEdge(ocr)) issues.push(`${at}: text cutoff (${label})`);
				else notes.push(`${at}: text cutoff flagged for ${label}, but no text line reaches the frame edge`);
			}
			if (!layout.safeArea) {
				if (!ocr || ocrTextOutsideSafeArea(ocr)) issues.push(`${at}: text outside 9:16 safe area (${label})`);
				else notes.push(`${at}: safe area flagged for ${label}, but no text line is in the top or bottom band`);
			}
			if (layout.unreadable) issues.push(`${at}: unreadable text (${label})`);
		} else if (layout.cutoff || !layout.safeArea || layout.unreadable) {
			notes.push(`${at}: text flags ignored, the model named no text on screen${layout.notes ? ` (${layout.notes})` : ""}`);
		}
		if (layout.subjectCropped || (layout.cutoff && !words)) notes.push(`${at}: subject cut by the frame edge`);
	}
	const onScreenMissing = Boolean(question) && layout.onScreen === false;
	if (onScreenMissing) issues.push(`${at}: on-screen CTA missing`);
	return { onScreenMissing, issues, notes };
}

/** The three stills the layout model reviews: first, middle, last of the sample. */
export function layoutTimes(times: number[], durationSec: number): number[] {
	return [times[0] ?? 0, times[Math.floor(times.length / 2)] ?? durationSec / 2, times[times.length - 1] ?? durationSec];
}
