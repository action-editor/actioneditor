/**
 * lib/clip/title-figures.ts — figures in a title, checked against what the clip says.
 *
 * QA 2026-11-09: a crypto webinar clip was titled "40% Monthly Returns? Here's
 * The Proof" while the speaker says the forty percent is an annual yield, and
 * another title said "90M users" over footage that says "75M ARR". The model
 * writes titles from the clip; nothing compared their numbers with it.
 *
 * - `extractFigures` finds the figures in a text: percentages, money, "3x",
 *   scaled counts ("90M", "10,000"), with the period tied to one ("monthly",
 *   "a year", "APY"). Spoken numbers in a transcript ("forty percent",
 *   "one point five million") are read as digits first.
 * - `checkTitleFigures` looks each title figure up in the clip's own words:
 *   found (same period, or no period to compare) passes; found with another
 *   period is misstated; not found is ungrounded.
 * - `groundTitle` asks the model to rewrite a failing title (with the clip's
 *   figure, or without one), checks again, asks once more for no figures, and
 *   finally removes the figure itself. A title that passes costs nothing.
 *
 * Small plain counts ("3 Ways", "Top 5") and years are not checked: they
 * describe the clip, not a claim in it. Client-safe, no imports.
 */

export type FigureUnit = "percent" | "money" | "multiple" | "count";
export type FigurePeriod = "day" | "week" | "month" | "year";

export interface Figure {
	/** The figure as written ("40%", "$5K", "90M"). */
	raw: string;
	value: number;
	unit: FigureUnit;
	period: FigurePeriod | null;
	/** Where `raw` starts in the (number-read) text. */
	index: number;
}

export interface FigureProblem {
	figure: string;
	kind: "ungrounded" | "misstated";
	/** For misstated: the clip's own words around the figure. */
	clipSays?: string;
}

export interface FigureCheck {
	ok: boolean;
	problems: FigureProblem[];
}

// ─── Spoken numbers → digits ────────────────────────────────────────────────

const ONES: Record<string, number> = {
	zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
	ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
	seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = {
	twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const SCALES: Record<string, number> = { hundred: 100, thousand: 1e3, million: 1e6, billion: 1e9 };
const NUMBER_WORD = new RegExp(
	`^(?:${[...Object.keys(ONES), ...Object.keys(TENS), ...Object.keys(SCALES), "a", "and", "point", "half"].join("|")})$`,
	"i",
);

/** "forty percent" → "40 percent", "one point five million" → "1500000". */
export function spokenNumbersToDigits(text: string): string {
	const tokens = text.split(/(\s+|-)/);
	const out: string[] = [];
	let i = 0;
	while (i < tokens.length) {
		const word = tokens[i].toLowerCase().replace(/[.,!?;:]+$/, "");
		const isStart = word in ONES || word in TENS;
		if (!isStart) {
			out.push(tokens[i]);
			i += 1;
			continue;
		}
		// Gather the run of number words (and the separators between them).
		let j = i;
		const run: string[] = [];
		let trailing = "";
		while (j < tokens.length) {
			const t = tokens[j];
			if (/^(\s+|-)$/.test(t)) {
				j += 1;
				continue;
			}
			const w = t.toLowerCase().replace(/[.,!?;:]+$/, "");
			if (!NUMBER_WORD.test(w)) break;
			// "and" only after a scale ("two hundred and five"), never between two numbers.
			const prev = run[run.length - 1];
			if (w === "and" && !(prev && prev in SCALES)) break;
			if (w === "a" && run.length > 0) break;
			run.push(w);
			trailing = t.slice(w.length);
			j += 1;
			if (trailing) break;
		}
		while (run.length && (run[run.length - 1] === "and" || run[run.length - 1] === "a" || run[run.length - 1] === "point")) {
			run.pop();
		}
		const value = wordsToNumber(run);
		if (value == null) {
			out.push(tokens[i]);
			i += 1;
			continue;
		}
		out.push(`${formatNumber(value)}${trailing}`);
		// Keep the separator after the run, if any.
		i = j;
		if (i < tokens.length && /^\s+$/.test(tokens[i - 1] ?? "") && out[out.length - 1] !== " ") out.push(" ");
	}
	return out.join("").replace(/\s{2,}/g, " ");
}

function wordsToNumber(words: string[]): number | null {
	if (words.length === 0) return null;
	let total = 0;
	let current = 0;
	let fraction = "";
	let inFraction = false;
	let any = false;
	for (const w of words) {
		if (w === "and" || w === "a") continue;
		if (w === "point") {
			inFraction = true;
			continue;
		}
		if (inFraction) {
			if (w in ONES && ONES[w] < 10) {
				fraction += String(ONES[w]);
				continue;
			}
			if (!(w in SCALES)) break;
		}
		if (w === "half") {
			current += 0.5;
			any = true;
		} else if (w in ONES) {
			current += ONES[w];
			any = true;
		} else if (w in TENS) {
			current += TENS[w];
			any = true;
		} else if (w === "hundred") {
			current = (current || 1) * 100;
		} else if (w in SCALES) {
			const base = (current || 1) + (fraction ? Number(`0.${fraction}`) : 0);
			total += base * SCALES[w];
			current = 0;
			fraction = "";
			inFraction = false;
		}
	}
	if (!any) return null;
	return total + current + (fraction ? Number(`0.${fraction}`) : 0);
}

function formatNumber(n: number): string {
	return Number.isInteger(n) ? String(n) : String(Math.round(n * 1000) / 1000);
}

// ─── Figures ────────────────────────────────────────────────────────────────

const PERIOD_WORDS: Array<[string, FigurePeriod]> = [
	["daily|a day|per day|each day|every day|/day", "day"],
	["weekly|a week|per week|each week|every week|/wk", "week"],
	["monthly|a month|per month|each month|every month|/mo", "month"],
	["annual(?:ly|ized)?|yearly|a year|per year|each year|every year|per annum|/yr|apy|apr", "year"],
];
const PERIOD_PATTERNS: Array<[RegExp, FigurePeriod]> = PERIOD_WORDS.map(([w, p]) => [
	new RegExp(`(?:^|[^a-z])(?:${w})(?![a-z])`, "i"),
	p,
]);
const ANY_PERIOD = PERIOD_WORDS.map(([w]) => w).join("|");

/** The period word closest to the figure: the first one after it, or the last one before it. */
function nearestPeriod(text: string, which: "first" | "last"): FigurePeriod | null {
	let best: { at: number; period: FigurePeriod } | null = null;
	for (const [w, period] of PERIOD_WORDS) {
		for (const m of text.matchAll(new RegExp(`(?:^|[^a-z])(?:${w})(?![a-z])`, "gi"))) {
			const at = m.index ?? 0;
			if (!best || (which === "first" ? at < best.at : at > best.at)) best = { at, period };
		}
	}
	return best?.period ?? null;
}

function periodsIn(text: string): Set<FigurePeriod> {
	const out = new Set<FigurePeriod>();
	for (const [re, period] of PERIOD_PATTERNS) if (re.test(text)) out.add(period);
	return out;
}

const SCALE_SUFFIX: Record<string, number> = {
	k: 1e3, thousand: 1e3, m: 1e6, mm: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9,
};

const FIGURE_RE =
	/(?<cur>[$€£])?\s?(?<num>\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)(?:\s?(?<suf>%|percent\b|per cent\b|x\b|times\b|k\b|mm\b|m\b|bn\b|b\b|thousand\b|million\b|billion\b))?(?:\s?(?<cur2>dollars?\b|usd\b|euros?\b|bucks\b))?/gi;

/** Every checkable figure in a text (spoken numbers read as digits first). */
export function extractFigures(text: string): Figure[] {
	const src = spokenNumbersToDigits(text);
	const out: Figure[] = [];
	for (const m of src.matchAll(FIGURE_RE)) {
		const g = m.groups ?? {};
		const num = Number((g.num ?? "").replace(/,/g, ""));
		if (!Number.isFinite(num)) continue;
		const suf = (g.suf ?? "").toLowerCase().replace(/\s+/g, " ");
		let unit: FigureUnit = "count";
		let value = num;
		if (suf === "%" || suf === "percent" || suf === "per cent") unit = "percent";
		else if (suf === "x" || suf === "times") unit = "multiple";
		else if (suf in SCALE_SUFFIX) value = num * SCALE_SUFFIX[suf];
		if (g.cur || g.cur2) unit = unit === "count" ? "money" : unit;
		// Plain small counts and years describe the clip, not a claim in it.
		if (unit === "count") {
			const plain = !suf;
			if (plain && value < 100) continue;
			if (plain && Number.isInteger(value) && value >= 1900 && value <= 2100 && !/,/.test(g.num ?? "")) continue;
		}
		const index = m.index ?? 0;
		const after = src.slice(index + m[0].length, index + m[0].length + 28);
		const before = src.slice(Math.max(0, index - 14), index);
		const period = nearestPeriod(after, "first") ?? nearestPeriod(before, "last");
		out.push({ raw: m[0].trim(), value, unit, period, index });
	}
	return out;
}

function sameValue(a: number, b: number): boolean {
	if (a === b) return true;
	const big = Math.max(Math.abs(a), Math.abs(b));
	return Math.abs(a - b) <= big * 0.05;
}

function unitsAgree(title: FigureUnit, clip: FigureUnit): boolean {
	if (title === clip) return true;
	// The clip may say the number without its unit ("forty, a year").
	if (clip === "count") return true;
	// "90M" in a title, "$90 million" in speech.
	return title === "count" && clip === "money";
}

/** The clip's words around position `index` of its number-read text. */
function around(src: string, index: number, span = 90): string {
	const from = Math.max(0, index - span);
	const to = Math.min(src.length, index + span);
	return `${from > 0 ? "…" : ""}${src.slice(from, to).trim()}${to < src.length ? "…" : ""}`;
}

/**
 * Each title figure looked up in the clip's own words (transcript, and any
 * on-screen text). A title without checkable figures passes.
 */
export function checkTitleFigures(title: string, clipText: string): FigureCheck {
	const figures = extractFigures(title);
	if (figures.length === 0) return { ok: true, problems: [] };
	// A one-figure title's period can sit anywhere in it ("Monthly Returns of 40%").
	const titlePeriods = periodsIn(title);
	const clipSrc = spokenNumbersToDigits(clipText);
	const clipFigures = extractFiguresFromRead(clipSrc);
	const problems: FigureProblem[] = [];
	for (const fig of figures) {
		const matches = clipFigures.filter((c) => unitsAgree(fig.unit, c.unit) && sameValue(fig.value, c.value));
		if (matches.length === 0) {
			problems.push({ figure: fig.raw, kind: "ungrounded" });
			continue;
		}
		const wanted = fig.period ?? (figures.length === 1 && titlePeriods.size === 1 ? [...titlePeriods][0] : null);
		if (!wanted) continue;
		// The period the clip ties to the figure ("forty percent a year") decides;
		// a period elsewhere in the sentence ("paid out monthly") does not.
		const tied = matches.filter((c) => c.period);
		let disagree: boolean;
		let shown = matches[0];
		if (tied.length > 0) {
			disagree = !tied.some((c) => c.period === wanted);
			shown = tied[0];
			// Said, then corrected: "even 40% per month … those are annual
			// percentage yields, returns per year" (QA 2026-11-09, Igor webinar).
			if (!disagree) {
				const corrected = tied.find((c) => c.period === wanted && correctedPeriod(clipSrc, c) !== null);
				if (corrected && tied.every((c) => c.period !== wanted || correctedPeriod(clipSrc, c) !== null)) {
					// Show the figure and the correction after it.
					const from = Math.max(0, corrected.index - 40);
					const to = Math.min(clipSrc.length, corrected.index + corrected.raw.length + 300);
					problems.push({
						figure: fig.raw,
						kind: "misstated",
						clipSays: `${from > 0 ? "…" : ""}${clipSrc.slice(from, to).trim()}${to < clipSrc.length ? "…" : ""}`,
					});
					continue;
				}
			}
		} else {
			// No mention carries its own period: look wider, and a match with no
			// period nearby cannot disagree.
			disagree = matches.every((c) => {
				const near = periodsIn(clipSrc.slice(Math.max(0, c.index - 120), c.index + c.raw.length + 160));
				return near.size > 0 && !near.has(wanted);
			});
		}
		if (disagree) {
			problems.push({ figure: fig.raw, kind: "misstated", clipSays: around(clipSrc, shown.index) });
		}
	}
	return { ok: problems.length === 0, problems };
}

const CORRECTION_CUE = /\b(?:actually|to be clear|in fact|correction|sorry|rather|those are|these are|that's|that is|it's really)\b/gi;

/**
 * A different period the speaker gives the figure soon after saying it, behind
 * a correction cue ("…those are annual yields"); null when none.
 */
function correctedPeriod(src: string, fig: Figure): FigurePeriod | null {
	const from = fig.index + fig.raw.length;
	const after = src.slice(from, from + 260);
	for (const cue of after.matchAll(CORRECTION_CUE)) {
		const tail = after.slice((cue.index ?? 0) + cue[0].length, (cue.index ?? 0) + cue[0].length + 60);
		const period = nearestPeriod(tail, "first");
		if (period && period !== fig.period) return period;
	}
	return null;
}

/** extractFigures over text already read as digits (keeps indexes in that text). */
function extractFiguresFromRead(src: string): Figure[] {
	// Already digits: running the reader again is a no-op on digits, so indexes hold.
	return extractFigures(src);
}

// ─── Fixing a title ─────────────────────────────────────────────────────────

/** The figure (and a period word right after it) taken out of the title. */
export function stripFigures(title: string, problems: FigureProblem[]): string {
	let out = title;
	for (const p of problems) {
		const esc = p.figure.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s?");
		out = out.replace(new RegExp(`${esc}(?:\\s+(?:${ANY_PERIOD})(?![a-z]))?`, "i"), " ");
	}
	// A period word left behind once no figure is left ("Monthly Returns").
	if (extractFigures(out).length === 0) {
		out = out.replace(new RegExp(`(^|\\s)(?:${ANY_PERIOD})(?![a-z])\\s*`, "gi"), "$1");
	}
	return out
		.replace(/\s+([?!.,:;])/g, "$1")
		.replace(/^[\s?!.,:;–—-]+/, "")
		.replace(/\(\s*\)/g, "")
		.replace(/\s{2,}/g, " ")
		.trim();
}

function describeProblems(problems: FigureProblem[]): string {
	return problems
		.map((p) =>
			p.kind === "misstated"
				? `"${p.figure}" does not match what the clip says: ${p.clipSays ?? ""}`
				: `"${p.figure}" is not in the clip`,
		)
		.join("\n");
}

export function figureRewritePrompt(opts: {
	title: string;
	problems: FigureProblem[];
	clipText: string;
	maxChars: number;
	noFigures?: boolean;
	claimTone?: string;
	/** "in Hindi" (title-language.ts). Unset for English. */
	language?: string;
}): string {
	const how = opts.noFigures
		? "Rewrite it with no numbers, percentages or amounts at all."
		: "Rewrite it using the figure exactly as the clip states it (same amount, same period), or with no figure.";
	const tone = opts.claimTone?.trim() ? `\n${opts.claimTone.trim()}` : "";
	return `TITLE: "${opts.title}"\n\nPROBLEM:\n${describeProblems(opts.problems)}\n\nCLIP TEXT: "${opts.clipText.slice(0, 700)}"\n\n${how} At most ${opts.maxChars} characters${opts.language ? `, ${opts.language}` : ""}.${tone}\n\nReply with ONLY the title — no quotes, no explanation.`;
}

export interface GroundedTitle {
	title: string;
	/** What happened: unchanged, rewritten by the model, or the figure removed. */
	outcome: "ok" | "rewritten" | "stripped";
	problems: FigureProblem[];
}

function cleanTitle(raw: string, maxChars: number): string {
	return raw.trim().split("\n")[0].trim().replace(/^["']|["']$/g, "").slice(0, maxChars).trim();
}

/**
 * A title whose figures the clip states. Passing titles return untouched with
 * no model call; failing ones get up to two rewrites, then the figure removed.
 */
export async function groundTitle(
	title: string,
	clipText: string,
	ask: (prompt: string) => Promise<string>,
	opts: { maxChars?: number; claimTone?: string; language?: string } = {},
): Promise<GroundedTitle> {
	const first = checkTitleFigures(title, clipText);
	if (first.ok || !clipText.trim()) return { title, outcome: "ok", problems: [] };
	const maxChars = opts.maxChars ?? 80;
	const original = title;
	let problems = first.problems;
	for (const noFigures of [false, true]) {
		// The caller's ask returns "" for a failed call and throws a pause.
		const next = cleanTitle(
			await ask(figureRewritePrompt({ title, problems, clipText, maxChars, noFigures, claimTone: opts.claimTone, language: opts.language })),
			maxChars,
		);
		if (!next) continue;
		const check = checkTitleFigures(next, clipText);
		if (check.ok) return { title: next, outcome: "rewritten", problems: first.problems };
		problems = check.problems;
		title = next;
	}
	// Both rewrites still carried a wrong figure: take it out of the original,
	// which the model wrote with the whole clip in view.
	const stripped = stripFigures(original, first.problems);
	return { title: stripped || "Untitled Clip", outcome: "stripped", problems: first.problems };
}
