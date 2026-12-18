/**
 * One critic rubric for Auto slideshow decks and storyline hops. Max two rewrites. Deterministic gates always run.
 */

export const AUTO_MAX_BULLETS = 4;
export const AUTO_MAX_HEADING_WORDS = 6;
export const AUTO_MAX_LINE_CHARS = 50;
export const AUTO_BRAND_MAX_SEC = 45;
export const AUTO_BRAND_MIN_SEC = 20;
const SECONDS_PER_LINE = 2;

const BANNED_TITLES = new Set([
	"introduction",
	"background",
	"key points",
	"takeaways",
	"thanks for watching",
	"thanks for watching.",
]);

export type CritiqueSlide = {
	heading: string;
	/** On-screen labels (one per line). */
	bullets: string[];
	/** Spoken copy; empty when Narrate slides is off. */
	narration?: string;
	kind?: "title" | "content" | "cta" | "outro";
};

export type CritiqueHop = {
	motionPrompt: string;
	script?: string;
};

export type CritiqueResult<T> = {
	value: T;
	rewrites: number;
	issues: string[];
	ok: boolean;
};

export function isBannedPresetTitle(heading: string): boolean {
	return BANNED_TITLES.has(heading.trim().toLowerCase());
}

export function wordCount(s: string): number {
	return s.trim().split(/\s+/).filter(Boolean).length;
}

export function estimateDeckSeconds(slides: CritiqueSlide[]): number {
	return slides.reduce((sum, s) => {
		const lines = Math.max(1, s.bullets.filter(Boolean).length);
		return sum + 1 + lines * SECONDS_PER_LINE;
	}, 0);
}

function sharedTokens(a: string, b: string): string[] {
	const tokens = (s: string) =>
		new Set(
			s
				.toLowerCase()
				.replace(/[^a-z0-9\s]/g, " ")
				.split(/\s+/)
				.filter((w) => w.length >= 4),
		);
	const A = tokens(a);
	const out: string[] = [];
	for (const t of tokens(b)) if (A.has(t)) out.push(t);
	return out;
}

export function comboHasThread(a: string, b: string): boolean {
	return sharedTokens(a, b).length >= 2;
}

function groundedInSource(line: string, source: string): boolean {
	const src = source.toLowerCase();
	const words = line
		.toLowerCase()
		.replace(/[^a-z0-9\s]/g, " ")
		.split(/\s+/)
		.filter((w) => w.length >= 5);
	if (words.length === 0) return true;
	const hits = words.filter((w) => src.includes(w)).length;
	return hits >= Math.min(1, words.length);
}

export function deterministicDeckIssues(
	slides: CritiqueSlide[],
	opts?: {
		source?: string;
		ctaLine?: string;
		narrate?: boolean;
	},
): string[] {
	const issues: string[] = [];
	if (slides.length === 0) {
		issues.push("empty_deck");
		return issues;
	}
	const first = slides[0];
	if (first && isBannedPresetTitle(first.heading)) issues.push("banned_title");
	if (first && wordCount(first.heading) > AUTO_MAX_HEADING_WORDS) {
		issues.push("long_heading");
	}
	const seen = new Set<string>();
	for (const slide of slides) {
		if (slide.bullets.length > AUTO_MAX_BULLETS) issues.push("crowded");
		for (const line of slide.bullets) {
			if (line.length > AUTO_MAX_LINE_CHARS) issues.push("long_bullet");
			const key = line.trim().toLowerCase();
			if (key && seen.has(key)) issues.push("repeat_bullet");
			if (key) seen.add(key);
			if (opts?.source && !groundedInSource(line, opts.source)) {
				issues.push("ungrounded");
			}
		}
		if (
			opts?.narrate &&
			slide.narration &&
			slide.bullets.length > 0 &&
			slide.narration.trim() === slide.bullets.join("\n").trim()
		) {
			issues.push("narration_dump");
		}
	}
	const last = slides[slides.length - 1];
	const cta = (opts?.ctaLine ?? "").trim();
	if (cta && last) {
		const lastBlob = `${last.heading} ${last.bullets.join(" ")}`.toLowerCase();
		if (!lastBlob.includes(cta.slice(0, 12).toLowerCase()) && last.kind !== "cta") {
			issues.push("cta_missing");
		}
		const stuffed = slides.filter((s) =>
			`${s.heading} ${s.bullets.join(" ")}`.toLowerCase().includes(cta.slice(0, 12).toLowerCase()),
		);
		if (stuffed.length > 2) issues.push("cta_stuffing");
	}
	const sec = estimateDeckSeconds(slides);
	if (sec > AUTO_BRAND_MAX_SEC) issues.push("too_long");
	return [...new Set(issues)];
}

function rewriteDeckOnce(
	slides: CritiqueSlide[],
	issues: string[],
	opts?: { ctaLine?: string; narrate?: boolean },
): CritiqueSlide[] {
	let next = slides.map((s) => ({
		...s,
		heading: s.heading.trim(),
		bullets: [...s.bullets],
	}));
	if (issues.includes("banned_title") && next[0]) {
		const hook = next[0].bullets[0] || next[1]?.heading || "The claim";
		next[0] = { ...next[0], heading: hook.slice(0, 50), kind: "content" };
	}
	next = next.map((s) => ({
		...s,
		heading: s.heading.split(/\s+/).slice(0, AUTO_MAX_HEADING_WORDS).join(" "),
		bullets: s.bullets
			.map((b) => b.trim().slice(0, AUTO_MAX_LINE_CHARS))
			.filter(Boolean)
			.slice(0, AUTO_MAX_BULLETS),
	}));
	const seen = new Set<string>();
	next = next.map((s) => ({
		...s,
		bullets: s.bullets.filter((b) => {
			const k = b.toLowerCase();
			if (seen.has(k)) return false;
			seen.add(k);
			return true;
		}),
	}));
	if (issues.includes("too_long") && next.length > 3) {
		next = [next[0], ...next.slice(2)];
	}
	if (issues.includes("crowded")) {
		const expanded: CritiqueSlide[] = [];
		for (const s of next) {
			if (s.bullets.length <= AUTO_MAX_BULLETS) {
				expanded.push(s);
				continue;
			}
			expanded.push({ ...s, bullets: s.bullets.slice(0, 3) });
			expanded.push({
				...s,
				heading: s.heading,
				bullets: s.bullets.slice(3, 6),
			});
		}
		next = expanded;
	}
	const cta = opts?.ctaLine?.trim();
	if (cta && next.length > 0) {
		const last = next[next.length - 1];
		next[next.length - 1] = {
			...last,
			kind: "cta",
			heading: last.heading || cta.slice(0, 50),
			bullets: last.bullets.length ? last.bullets : [cta.slice(0, AUTO_MAX_LINE_CHARS)],
		};
	}
	if (opts?.narrate) {
		next = next.map((s) => ({
			...s,
			narration:
				s.narration && s.narration.trim() !== s.bullets.join("\n")
					? s.narration
					: s.bullets.join(". ") || s.heading,
		}));
	}
	return next.filter((s) => s.heading || s.bullets.length);
}

export function critiqueDeck(
	slides: CritiqueSlide[],
	opts?: {
		source?: string;
		ctaLine?: string;
		narrate?: boolean;
	},
): CritiqueResult<CritiqueSlide[]> {
	let value = slides;
	let rewrites = 0;
	let issues = deterministicDeckIssues(value, opts);
	while (rewrites < 2 && issues.length > 0) {
		value = rewriteDeckOnce(value, issues, opts);
		rewrites += 1;
		issues = deterministicDeckIssues(value, opts);
	}
	if (issues.includes("crowded") || issues.includes("banned_title")) {
		value = heuristicThreeLineDeck(opts?.source ?? "", opts?.ctaLine ?? "Follow for more");
		issues = deterministicDeckIssues(value, opts);
	}
	return { value, rewrites, issues, ok: issues.length === 0 };
}

export function heuristicThreeLineDeck(
	source: string,
	ctaLine: string,
): CritiqueSlide[] {
	const sentences = source
		.replace(/\s+/g, " ")
		.split(/(?<=[.!?])\s+/)
		.map((s) => s.trim())
		.filter((s) => s.length > 20);
	const hook = sentences[0] || source.slice(0, 80) || "Key claim";
	const mid = sentences[1] || sentences[0] || hook;
	const cta = ctaLine.trim() || "Follow for more";
	const clip = (s: string) => s.slice(0, AUTO_MAX_LINE_CHARS);
	return [
		{
			kind: "content",
			heading: clip(hook.split(/\s+/).slice(0, AUTO_MAX_HEADING_WORDS).join(" ")),
			bullets: [clip(hook), clip(mid)].filter(Boolean).slice(0, 3),
			narration: hook,
		},
		{
			kind: "cta",
			heading: clip(cta),
			bullets: [clip(cta)],
			narration: cta,
		},
	];
}

export function critiqueHops(
	hops: CritiqueHop[],
	opts?: { source?: string; ctaLine?: string },
): CritiqueResult<CritiqueHop[]> {
	let value = hops.slice(0, 5);
	if (value.length < 3 && opts?.source) {
		const parts = opts.source.split(/(?<=[.!?])\s+/).filter((s) => s.trim().length > 20);
		value = parts.slice(0, 4).map((script) => ({
			motionPrompt: script.slice(0, 180),
			script: script.slice(0, 200),
		}));
	}
	if (value.length > 5) value = value.slice(0, 5);
	const cta = opts?.ctaLine?.trim();
	if (value.length === 0) {
		value = [
			{ motionPrompt: (opts?.source ?? "Open").slice(0, 180) },
			{ motionPrompt: (opts?.source ?? "Continue").slice(0, 180) },
			{ motionPrompt: cta || "Follow for more" },
		];
	} else if (cta) {
		value[value.length - 1] = {
			motionPrompt: cta,
			script: cta,
		};
	}
	const issues: string[] = [];
	if (value.length < 3) issues.push("few_hops");
	if (value.length > 5) issues.push("many_hops");
	return { value, rewrites: 0, issues, ok: issues.length === 0 };
}
