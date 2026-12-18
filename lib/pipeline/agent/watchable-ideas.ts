/**
 * Turn chapter slices into watchable video ideas (single or combo).
 * Fingerprints are additive — old file#i ids stay consumed.
 */

import { comboHasThread, isBannedPresetTitle } from "./critique-deck";

export type ChapterUnit = {
	/** Today's plannedItemIds key, e.g. file#0 */
	chapterId: string;
	sourceId: string;
	index: number;
	title: string;
	text: string;
	imageUrls?: string[];
	kind: "pdf" | "text" | "photos";
};

export type WatchableIdea = {
	/** New fingerprint stored in plannedItemIds (additive). */
	id: string;
	groupName: string;
	title: string;
	text: string;
	chapterIds: string[];
	imageUrls?: string[];
	kind: ChapterUnit["kind"];
	angle: "single" | "combo";
};

const BANNED_LEAD = /^(introduction|background|overview|preface|foreword)\b/i;

function shortHash(value: string): string {
	let h = 0;
	for (let i = 0; i < value.length; i += 1) {
		h = (Math.imul(31, h) + value.charCodeAt(i)) | 0;
	}
	return Math.abs(h).toString(36);
}

export function ideaFingerprint(chapterIds: string[], angle: string): string {
	const key = [...chapterIds].sort().join("+");
	return `idea:${shortHash(`${key}|${angle}`)}`;
}

function scoreChapter(ch: ChapterUnit): number {
	let score = 10;
	const title = ch.title.trim();
	if (isBannedPresetTitle(title) || BANNED_LEAD.test(title)) score -= 8;
	if (/\d/.test(ch.text)) score += 2;
	if (/\b(how to|why|secret|mistake|instead)\b/i.test(ch.text)) score += 3;
	if (/\?/.test(ch.text.slice(0, 400))) score += 2;
	if (ch.text.length > 80) score += 1;
	if (ch.text.length < 40) score -= 6;
	return score;
}

function nearDupe(a: string, b: string): boolean {
	const norm = (s: string) =>
		s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 160);
	return norm(a) === norm(b) || (norm(a).length > 20 && norm(b).includes(norm(a).slice(0, 40)));
}

export function pickWatchableIdeas(opts: {
	chapters: ChapterUnit[];
	cap: number;
	plannedItemIds?: readonly string[];
	existingGroupIds?: readonly string[];
	groupIdFor?: (ideaId: string) => string;
}): { ideas: WatchableIdea[]; nextPlannedIds: string[] } {
	const planned = new Set(opts.plannedItemIds ?? []);
	const existing = new Set(opts.existingGroupIds ?? []);
	const cap = Math.max(0, opts.cap);
	const ideas: WatchableIdea[] = [];
	const usedFingerprints = new Set<string>();

	const ranked = [...opts.chapters].sort((a, b) => scoreChapter(b) - scoreChapter(a));

	const tryPush = (idea: WatchableIdea): boolean => {
		if (ideas.length >= cap) return false;
		if (planned.has(idea.id) || usedFingerprints.has(idea.id)) return false;
		const groupId = opts.groupIdFor?.(idea.id) ?? idea.id;
		if (existing.has(groupId)) return false;
		if (ideas.some((x) => nearDupe(x.title + x.text, idea.title + idea.text))) {
			return false;
		}
		usedFingerprints.add(idea.id);
		ideas.push(idea);
		return true;
	};

	for (const ch of ranked) {
		if (ideas.length >= cap) break;
		if (planned.has(ch.chapterId)) continue;
		if (scoreChapter(ch) < 6) continue;
		if (isBannedPresetTitle(ch.title) && ranked.length > 1) continue;
		const id = ideaFingerprint([ch.chapterId], "single");
		tryPush({
			id,
			groupName: ch.title.slice(0, 120),
			title: ch.title.slice(0, 120),
			text: ch.text,
			chapterIds: [ch.chapterId],
			imageUrls: ch.imageUrls,
			kind: ch.kind,
			angle: "single",
		});
	}

	for (let i = 0; i < ranked.length && ideas.length < cap; i += 1) {
		const a = ranked[i];
		for (let j = i + 1; j < ranked.length && ideas.length < cap; j += 1) {
			const b = ranked[j];
			if (a.sourceId !== b.sourceId && !comboHasThread(a.text, b.text)) continue;
			if (!comboHasThread(a.title + " " + a.text, b.title + " " + b.text)) {
				if (a.sourceId !== b.sourceId) continue;
				if (Math.abs(a.index - b.index) > 3) continue;
			}
			if (planned.has(a.chapterId) || planned.has(b.chapterId)) continue;
			const chapterIds = [a.chapterId, b.chapterId];
			const id = ideaFingerprint(chapterIds, "combo");
			const title = `${a.title} + ${b.title}`.slice(0, 120);
			tryPush({
				id,
				groupName: title,
				title,
				text: `${a.text.trim()}\n\n${b.text.trim()}`,
				chapterIds,
				imageUrls: [...(a.imageUrls ?? []), ...(b.imageUrls ?? [])].filter(Boolean),
				kind: a.kind,
				angle: "combo",
			});
		}
	}

	if (ideas.length === 0 && ranked[0] && !planned.has(ranked[0].chapterId)) {
		const ch = ranked[0];
		const id = ideaFingerprint([ch.chapterId], "single");
		tryPush({
			id,
			groupName: ch.title.slice(0, 120),
			title: ch.title.slice(0, 120),
			text: ch.text,
			chapterIds: [ch.chapterId],
			imageUrls: ch.imageUrls,
			kind: ch.kind,
			angle: "single",
		});
	}

	const nextPlannedIds = [...planned];
	for (const idea of ideas) {
		if (!nextPlannedIds.includes(idea.id)) nextPlannedIds.push(idea.id);
		for (const chapterId of idea.chapterIds) {
			if (!nextPlannedIds.includes(chapterId)) nextPlannedIds.push(chapterId);
		}
	}
	return { ideas, nextPlannedIds };
}
