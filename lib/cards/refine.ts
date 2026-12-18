/**
 * Checking the cuts between speech cards with a model, once per transcript.
 *
 * The rules in chunk.ts cut at voices, pauses, questions and length. They
 * cannot tell that "And that's why we moved." finishes the thought before
 * it. Here every cut inside one speaker's say is shown to the model with the
 * sentences on both sides, and it answers with the sentence the second card
 * should start at, or says the two are one thought. A change of voice is
 * never moved, a cut is never moved back across a question, and where no
 * voices are known the cut after a question is not asked about at all.
 *
 * The answers are numbers, so a browser tab can ask its own model and post
 * them: the server cuts the same seams from the same transcript and applies
 * them (app/api/cards/seams).
 */

import { completeStructuredWith, type StructuredCompleteFn, StructuredOutputError } from "@/lib/ai-director/structured";
import type { SpeechGroups } from "./chunk";

/** Sentences shown on each side of a cut. */
export const SEAM_WINDOW = 2;
export const SEAM_BATCH = 16;
/** Two cards are joined only when the result is no longer than this. */
export const JOIN_MAX_SEC = 60;
/** A cut with a longer silence than this is left alone. */
const SEAM_MAX_GAP_SEC = 6;
/** A card of this few words that does not end a sentence is a scrap. */
const SCRAP_MAX_WORDS = 3;

export interface Seam {
	/** Index into `starts` of the card the cut opens (never 0). */
	group: number;
	/** The sentences shown, in order, by sentence index. */
	shown: number[];
	/** Position in `shown` of the sentence the second card starts at now. */
	cut: number;
	lines: string[];
}

export interface SeamAnswer {
	/** 1-based seam number, as the model saw it. */
	seam: number;
	/** 1-based line the second card should start at; 0 joins the two cards. */
	start: number;
}

function sentenceText(groups: SpeechGroups, i: number): string {
	const s = groups.sentences[i];
	return groups.words
		.slice(s.i0, s.i1)
		.map((w) => w.text.trim())
		.join(" ")
		.slice(0, 260);
}

/** The cuts worth a look: both sides one voice, and no long silence between. */
export function seamsToCheck(groups: SpeechGroups): Seam[] {
	const { sentences, starts } = groups;
	const out: Seam[] = [];
	for (let g = 1; g < starts.length; g++) {
		const at = starts[g];
		const before = sentences[at - 1];
		const after = sentences[at];
		if (!before || !after) continue;
		if (before.voice !== after.voice) continue;
		if (after.t0 - before.t1 > SEAM_MAX_GAP_SEC) continue;
		// A cut the rules made after a question, with no voices known: the reply is most likely someone else's, and the two stay two cards.
		if (before.voice == null && before.question && !after.question) continue;
		const from = Math.max(starts[g - 1], at - SEAM_WINDOW);
		const to = Math.min(starts[g + 1] ?? sentences.length, at + SEAM_WINDOW);
		const shown: number[] = [];
		for (let i = from; i < to; i++) shown.push(i);
		out.push({ group: g, shown, cut: at - from, lines: shown.map((i) => sentenceText(groups, i)) });
	}
	return out;
}

export const SEAM_SYSTEM =
	"You check where a transcript was cut into cards. A card holds one complete thought of one speaker: it starts where the thought starts and ends where it ends. " +
	"For each seam you get the sentences just before and just after the cut, numbered. Answer with the number of the sentence the second card should start with. " +
	"Leave the cut where it is unless a sentence clearly belongs on the other side: it finishes the thought before it, or it sets up the thought after it. " +
	"Answer 0 only when both sides are a single thought that makes no sense split. Transcripts come from speech-to-text, so punctuation can be wrong.";

export function seamPrompt(seams: ReadonlyArray<Pick<Seam, "lines" | "cut">>): string {
	const blocks = seams.map((seam, n) => {
		const lines = seam.lines.map((line, i) => `${i === seam.cut ? "--- cut ---\n" : ""}${i + 1}. ${line}`);
		return `Seam ${n + 1} (the second card starts at ${seam.cut + 1} now)\n${lines.join("\n")}`;
	});
	return `${blocks.join("\n\n")}\n\nFor every seam, give the number the second card should start with, or 0 to join the two.`;
}

export function seamSchema(count: number): Record<string, unknown> {
	return {
		type: "object",
		properties: {
			seams: {
				type: "array",
				minItems: count,
				maxItems: count,
				items: {
					type: "object",
					properties: {
						seam: { type: "integer", minimum: 1, maximum: count },
						start: { type: "integer", minimum: 0, maximum: SEAM_WINDOW * 2 },
					},
					required: ["seam", "start"],
				},
			},
		},
		required: ["seams"],
	};
}

export function seamAnswersFromReply(raw: unknown, count: number): SeamAnswer[] {
	const list = (raw as { seams?: unknown } | null)?.seams;
	if (!Array.isArray(list)) throw new Error('reply needs a "seams" array');
	const out = new Map<number, SeamAnswer>();
	for (const item of list) {
		const seam = Number((item as { seam?: unknown })?.seam);
		const start = Number((item as { start?: unknown })?.start);
		if (!Number.isInteger(seam) || seam < 1 || seam > count) continue;
		if (!Number.isInteger(start) || start < 0) continue;
		if (!out.has(seam)) out.set(seam, { seam, start });
	}
	if (out.size === 0 && count > 0) throw new Error("no seam was answered");
	return [...out.values()];
}

/** Whether sentences [from, to) are only a few words that end at a pause, not at a full stop: the start of a sentence, not a thought. */
function isScrap(groups: SpeechGroups, from: number, to: number): boolean {
	const first = groups.sentences[from];
	const last = groups.sentences[to - 1];
	if (!first || !last) return false;
	const closed = /[.?!…]["')\]]?$/.test(groups.words[last.i1 - 1]?.text.trim() ?? "");
	return !closed && last.i1 - first.i0 <= SCRAP_MAX_WORDS;
}

export interface SeamOutcome {
	groups: SpeechGroups;
	moved: number;
	joined: number;
}

/**
 * The cuts after the answers. An answer is kept only when it leaves a
 * sentence on each side, stays inside the two cards it was asked about, and
 * (for a join) does not make a card longer than the limit.
 */
export function applySeamAnswers(groups: SpeechGroups, seams: readonly Seam[], answers: readonly SeamAnswer[], maxJoinSec = JOIN_MAX_SEC): SeamOutcome {
	const { sentences } = groups;
	const starts = [...groups.starts];
	const drop = new Set<number>();
	let moved = 0;
	let joined = 0;
	const byGroup = new Map<number, SeamAnswer>();
	answers.forEach((a) => {
		const seam = seams[a.seam - 1];
		if (seam) byGroup.set(seam.group, a);
	});
	for (const seam of seams) {
		const answer = byGroup.get(seam.group);
		if (!answer) continue;
		const g = seam.group;
		// The card before may itself have moved or gone; the one after has not been touched yet.
		let prev = g - 1;
		while (prev > 0 && drop.has(prev)) prev -= 1;
		const floor = starts[prev];
		const ceiling = starts[g + 1] ?? sentences.length;
		if (answer.start === 0) {
			const length = sentences[ceiling - 1].t1 - sentences[floor].t0;
			if (length > maxJoinSec) continue;
			drop.add(g);
			joined += 1;
			continue;
		}
		const to = seam.shown[answer.start - 1];
		if (to == null || to === starts[g]) continue;
		if (to <= floor || to >= ceiling) continue;
		// A sentence is never handed to another voice.
		const voice = sentences[starts[g]].voice;
		const span = to < starts[g] ? sentences.slice(to, starts[g]) : sentences.slice(starts[g], to);
		if (span.some((s) => s.voice !== voice)) continue;
		if (to < starts[g]) {
			// A question stays whole on its own side of the cut: moved back, the cut would open the second card with the question, or with its end.
			if (sentences[starts[g] - 1].question && !sentences[starts[g]].question) continue;
			// Speech-to-text can time one word far from the next, which closes a sentence after it. A move back never leaves the first card as such a scrap.
			if (isScrap(groups, floor, to)) continue;
		}
		starts[g] = to;
		moved += 1;
	}
	return { groups: { ...groups, starts: starts.filter((_, g) => !drop.has(g)) }, moved, joined };
}

export interface RefineResult extends SeamOutcome {
	checked: number;
	/** Seams whose batch the model answered unreadably; their cuts stay. */
	skipped: number;
	answers: SeamAnswer[];
}

/** Ask the model about seams, a batch at a time. Usable where only the seams' lines are known (a browser tab). */
export async function askSeams(
	seams: ReadonlyArray<Pick<Seam, "lines" | "cut">>,
	complete: StructuredCompleteFn,
	opts: { signal?: AbortSignal } = {},
): Promise<{ answers: SeamAnswer[]; skipped: number }> {
	const answers: SeamAnswer[] = [];
	let skipped = 0;
	for (let at = 0; at < seams.length; at += SEAM_BATCH) {
		if (opts.signal?.aborted) break;
		const batch = seams.slice(at, at + SEAM_BATCH);
		try {
			const got = await completeStructuredWith(complete, {
				prompt: seamPrompt(batch),
				systemPrompt: SEAM_SYSTEM,
				maxTokens: 80 + batch.length * 24,
				temperature: 0.1,
				schema: seamSchema(batch.length),
				signal: opts.signal,
				validate: (raw) => seamAnswersFromReply(raw, batch.length),
			});
			for (const a of got) answers.push({ seam: at + a.seam, start: a.start });
		} catch (err) {
			if (opts.signal?.aborted || !(err instanceof StructuredOutputError)) throw err;
			skipped += batch.length;
		}
	}
	return { answers, skipped };
}

/** Ask the model about every seam of a transcript and apply what it said. */
export async function refineSpeechGroups(
	groups: SpeechGroups,
	complete: StructuredCompleteFn,
	opts: { signal?: AbortSignal; maxSeams?: number } = {},
): Promise<RefineResult> {
	const seams = seamsToCheck(groups).slice(0, opts.maxSeams ?? 400);
	const { answers, skipped } = await askSeams(seams, complete, opts);
	return { ...applySeamAnswers(groups, seams, answers), checked: seams.length, skipped, answers };
}
