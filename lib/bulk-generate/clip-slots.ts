/**
 * The slots of a joined clip: what each stretch is for, and the other
 * moments that could take its place.
 *
 * A joined idea plays its `spans` in order (clip-spans.ts). `slots` sits
 * beside them, one per stretch: its role, the moment in play, and the
 * alternates, like the options of a merge field. Swapping an alternate in
 * rewrites the spans, so the next render uses it; nothing is regenerated.
 *
 * Pure and client-safe.
 */

import { type ClipSpan, MAX_CLIP_SPANS, normalizeClipSpans } from "./clip-spans";

/** One moment a slot can play. */
export interface ClipSlotOption {
	startSec: number;
	endSec: number;
	/** What is said in it. */
	text?: string;
	/** Why it suits the slot. */
	why?: string;
	/** Set when the moment is in another file than the idea's own (a linked moment). */
	provider?: string;
	fileId?: string;
	sourceId?: string;
	sourceUrl?: string;
	fileName?: string;
}

function ownFile(o: ClipSlotOption): string {
	return o.provider && o.fileId ? `${o.provider}\u0000${o.fileId}` : "";
}

export interface ClipSlot {
	/** "hook", "body", "payoff", or a recipe's role. */
	role: string;
	/** Index into `options` of the moment in play. */
	chosen: number;
	options: ClipSlotOption[];
}

export const MAX_SLOT_OPTIONS = 6;

function option(raw: unknown): ClipSlotOption | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	const startSec = Number(r.startSec ?? r.fromSec);
	const endSec = Number(r.endSec ?? r.toSec);
	if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || endSec - startSec < 0.5) return null;
	const out: ClipSlotOption = {
		startSec: Math.round(startSec * 1000) / 1000,
		endSec: Math.round(endSec * 1000) / 1000,
	};
	if (typeof r.text === "string" && r.text.trim()) out.text = r.text.trim().slice(0, 600);
	if (typeof r.why === "string" && r.why.trim()) out.why = r.why.trim().slice(0, 160);
	if (typeof r.provider === "string" && r.provider && typeof r.fileId === "string" && r.fileId) {
		out.provider = r.provider;
		out.fileId = r.fileId;
		if (typeof r.sourceId === "string" && r.sourceId) out.sourceId = r.sourceId;
		if (typeof r.sourceUrl === "string" && r.sourceUrl) out.sourceUrl = r.sourceUrl;
		if (typeof r.fileName === "string" && r.fileName) out.fileName = r.fileName.slice(0, 160);
	}
	return out;
}

/** Slots as stored, cleaned. A slot with no usable option is dropped. */
export function normalizeClipSlots(raw: unknown): ClipSlot[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: ClipSlot[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const r = item as Record<string, unknown>;
		const role = typeof r.role === "string" ? r.role.trim().toLowerCase().slice(0, 40) : "";
		const options = (Array.isArray(r.options) ? r.options : [])
			.map(option)
			.filter((o): o is ClipSlotOption => !!o)
			.slice(0, MAX_SLOT_OPTIONS);
		if (!role || options.length === 0) continue;
		const chosen = Number.isInteger(r.chosen) && (r.chosen as number) >= 0 && (r.chosen as number) < options.length ? (r.chosen as number) : 0;
		out.push({ role, chosen, options });
		if (out.length >= MAX_CLIP_SPANS) break;
	}
	return out.length >= 2 ? out : undefined;
}

/** The stretches the slots play, in order. */
export function spansFromSlots(slots: readonly ClipSlot[]): ClipSpan[] {
	return slots.map((s) => {
		const o = s.options[s.chosen] ?? s.options[0];
		return {
			startSec: o.startSec,
			endSec: o.endSec,
			...(o.provider && o.fileId
				? {
						provider: o.provider,
						providerFileId: o.fileId,
						...(o.sourceId ? { sourceId: o.sourceId } : {}),
						...(o.sourceUrl ? { sourceUrl: o.sourceUrl } : {}),
					}
				: {}),
		};
	});
}

/** The slot `startSec`/`endSec` describe: the one named body, else the longest in play. */
export function bodySlotIndex(slots: readonly ClipSlot[]): number {
	const named = slots.findIndex((s) => s.role === "body");
	if (named >= 0) return named;
	let best = 0;
	let bestLen = -1;
	slots.forEach((s, i) => {
		const o = s.options[s.chosen] ?? s.options[0];
		if (o.endSec - o.startSec > bestLen) {
			best = i;
			bestLen = o.endSec - o.startSec;
		}
	});
	return best;
}

function touches(a: ClipSlotOption, b: ClipSlotOption): boolean {
	return ownFile(a) === ownFile(b) && a.startSec < b.endSec && b.startSec < a.endSec;
}

/** How many alternates each slot has besides the one in play. */
export function slotAlternateCount(slots: readonly ClipSlot[] | undefined): number {
	return (slots ?? []).reduce((n, s) => n + Math.max(0, s.options.length - 1), 0);
}

export interface SwapResult<T> {
	idea: T;
	/** Set when the swap was refused, in words for the caller. */
	error?: string;
}

/**
 * The idea with one slot playing another of its options. The spans, the
 * body's range and the text follow. Refused when the option does not exist or
 * would play a moment another slot is already playing.
 */
export function swapClipSlot<T extends Record<string, unknown>>(
	idea: T,
	slot: number | string,
	optionIndex: number,
): SwapResult<T> {
	const slots = normalizeClipSlots(idea.slots);
	if (!slots) return { idea, error: "This idea has no slots to swap." };
	const at = typeof slot === "number" ? slot : slots.findIndex((s) => s.role === slot.trim().toLowerCase());
	const target = slots[at];
	if (!target) {
		return { idea, error: `No slot "${slot}". Slots: ${slots.map((s) => s.role).join(", ")}.` };
	}
	const next = target.options[optionIndex];
	if (!Number.isInteger(optionIndex) || !next) {
		return { idea, error: `Slot "${target.role}" has options 0–${target.options.length - 1}.` };
	}
	for (let i = 0; i < slots.length; i++) {
		if (i === at) continue;
		const other = slots[i].options[slots[i].chosen];
		if (other && touches(other, next)) {
			return { idea, error: `That moment overlaps the ${slots[i].role}; swap the ${slots[i].role} first.` };
		}
	}
	const swapped = slots.map((s, i) => (i === at ? { ...s, chosen: optionIndex } : s));
	if (ownFile(next) && at === bodySlotIndex(swapped)) {
		return { idea, error: "The body stays in this video; a moment from another file can be the hook or the payoff." };
	}
	const spans = normalizeClipSpans(spansFromSlots(swapped));
	if (!spans) return { idea, error: "The swap left fewer than two stretches." };
	const body = swapped[bodySlotIndex(swapped)];
	const bodyOption = body.options[body.chosen];
	const text = swapped
		.map((s) => s.options[s.chosen]?.text ?? "")
		.filter(Boolean)
		.join(" … ");
	const out: Record<string, unknown> = {
		...idea,
		slots: swapped,
		spans,
		start_sec: bodyOption.startSec,
		end_sec: bodyOption.endSec,
	};
	if (text) {
		out.text = text;
		out.word_count = text.split(/\s+/).filter(Boolean).length;
	}
	// Word edits and word indices described the stretches before the swap.
	delete out.editedWords;
	delete out.startWordIdx;
	delete out.endWordIdx;
	return { idea: out as T };
}

/**
 * The idea with a moment added to one of its slots and put in play: how a
 * related moment (lib/clip/links), from this file or another, becomes the
 * hook or the payoff. An ordinary idea becomes a joined one: its own stretch
 * is the body, and the new moment plays before it ("hook") or after
 * ("payoff"). Refused for the body, and when the moment overlaps what plays.
 */
export function addSlotOption<T extends Record<string, unknown>>(idea: T, role: string, raw: ClipSlotOption): SwapResult<T> {
	const added = option(raw);
	const want = role.trim().toLowerCase();
	if (!added) return { idea, error: "That moment has no usable time range." };
	if (!want || want === "body") return { idea, error: "A related moment can be the hook or the payoff; the body stays." };
	let slots = normalizeClipSlots(idea.slots);
	if (!slots) {
		const startSec = Number(idea.start_sec);
		const endSec = Number(idea.end_sec);
		const body = option({ startSec, endSec, text: typeof idea.text === "string" ? idea.text : undefined });
		if (!body) return { idea, error: "This idea has no stretch of its own to build on." };
		const bodySlot: ClipSlot = { role: "body", chosen: 0, options: [body] };
		const made: ClipSlot = { role: want, chosen: 0, options: [added] };
		slots = want === "payoff" ? [bodySlot, made] : [made, bodySlot];
		return swapClipSlot({ ...idea, slots } as T, want, 0);
	}
	let at = slots.findIndex((s) => s.role === want);
	if (at < 0) {
		if (slots.length >= MAX_CLIP_SPANS) return { idea, error: `A joined clip has at most ${MAX_CLIP_SPANS} stretches.` };
		const made: ClipSlot = { role: want, chosen: 0, options: [added] };
		slots = want === "payoff" ? [...slots, made] : [made, ...slots];
		return swapClipSlot({ ...idea, slots } as T, want, 0);
	}
	const target = slots[at];
	let index = target.options.findIndex(
		(o) => ownFile(o) === ownFile(added) && Math.abs(o.startSec - added.startSec) < 0.2 && Math.abs(o.endSec - added.endSec) < 0.2,
	);
	let options = target.options;
	if (index < 0) {
		// Full: the last alternate that is not in play makes room.
		if (options.length >= MAX_SLOT_OPTIONS) {
			const drop = options.length - 1 === target.chosen ? options.length - 2 : options.length - 1;
			options = options.filter((_o, i) => i !== drop);
		}
		const chosen = options.indexOf(target.options[target.chosen]);
		options = [...options, added];
		index = options.length - 1;
		slots = slots.map((s, i) => (i === at ? { ...s, options, chosen: Math.max(0, chosen) } : s));
	}
	at = slots.findIndex((s) => s.role === want);
	return swapClipSlot({ ...idea, slots } as T, at, index);
}
