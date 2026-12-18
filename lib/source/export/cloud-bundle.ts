/**
 * A cloud file's saved data (the sections of lib/source/export/cloud-file.ts)
 * as the entries of the same zip a file on This computer exports
 * (lib/source/bundle/format.ts), cards included, plus what only a cloud file has: named
 * people, logos and products, who is talking, and the
 * people matched in other files.
 *
 * Pure: no fetch, no zip library. packages/actioneditor-editor/services/
 * cloud-source-bundle.ts reads the sections and zips the entries.
 */

import { cardsStamp, type SavedCards } from "@/lib/cards/tab-run";
import type { Card } from "@/lib/cards/types";
import {
	BUNDLE_PATHS,
	type BundleCardList,
	type BuiltBundle,
	type BundleData,
	type BundleVision,
	type BundleWord,
	buildBundleEntries,
	bundleBaseName,
	bundleWords,
	toCsv,
} from "@/lib/source/bundle/format";

type Row = Record<string, unknown>;

export interface CloudFileSections {
	file?: Row | null;
	transcript?: Row | null;
	cards?: { cards?: unknown[]; links?: unknown[]; refined?: boolean } | null;
	speakers?: Row[] | null;
	/** Row sections by name: faces, appearance, objects, text, tags, moments, turns, matches. */
	rows?: Record<string, Row[]>;
}

export const CLOUD_PATHS = {
	source: "cloud/source.json",
	tags: "vision/tags.json",
	speakers: "vision/speakers.json",
	matches: "vision/people-in-other-files.json",
	clipAnalysis: "ideas/clip-analysis.json",
} as const;

const rowsOf = (v: unknown): Row[] => (Array.isArray(v) ? v.filter((r): r is Row => !!r && typeof r === "object") : []);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const number = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** Clip ideas are saved as a list or as an object holding one. */
function ideasList(saved: unknown): unknown[] | null {
	if (Array.isArray(saved)) return saved;
	if (saved && typeof saved === "object") {
		for (const key of ["ideas", "clips", "segments", "suggestions"]) {
			const list = (saved as Row)[key];
			if (Array.isArray(list)) return list;
		}
	}
	return null;
}

type Ends = { provider?: unknown; fileId?: unknown; t0?: unknown; t1?: unknown };
const span = (end: Ends) => ({ t0: Number(end.t0), t1: Number(end.t1) });
const sameFile = (a: Ends, b: Ends) => a.provider === b.provider && a.fileId === b.fileId;

/**
 * A cloud file's cards in the two shapes a file on This computer exports:
 * `saved`, the speech cards with what a model wrote on them, which an import
 * puts back; and `list`, every card as shown.
 *
 * The saved cards carry the stamp This computer works out from the same
 * transcript (it has no voice turns of its own), so an import keeps them. A
 * person's own word edits are left out of the stamp: the cards were cut from
 * the transcript as transcribed, and an edit that moved the words has them
 * cut again there.
 */
export function cloudCards(sections: CloudFileSections, now: Date = new Date()): { saved: SavedCards | null; list: BundleCardList | null } {
	const cards = rowsOf(sections.cards?.cards).map(({ id: _id, ...card }) => card);
	const links = rowsOf(sections.cards?.links).filter((l) => l.a && l.b) as Array<Row & { a: Ends; b: Ends }>;
	if (!cards.length) return { saved: null, list: null };
	const list: BundleCardList = {
		cards,
		links: links.map((l) => ({
			a: span(l.a),
			b: sameFile(l.a, l.b) ? span(l.b) : { ...span(l.b), provider: l.b.provider, fileId: l.b.fileId },
			kind: l.kind,
			...(l.why ? { why: l.why } : {}),
			...(typeof l.strength === "number" ? { strength: l.strength } : {}),
		})),
	};
	const words = bundleWords({ transcript: (sections.transcript?.transcript ?? null) as Record<string, unknown> | null });
	const speech = cards.filter((c) => c.kind === "speech") as unknown as Card[];
	if (!speech.length || !words.length) return { saved: null, list };
	const saved: SavedCards = {
		stamp: cardsStamp(words, null),
		// Topics a model wrote stay; people, places and voices are read again from the file's own data.
		speech: speech.map((c) => ({ ...c, signposts: (Array.isArray(c.signposts) ? c.signposts : []).filter((s) => c.labelled && s.kind === "topic") })),
		refined: sections.cards?.refined === true,
		links: links
			.filter((l) => sameFile(l.a, l.b))
			.map((l) => ({ a: span(l.a), b: span(l.b), kind: String(l.kind ?? ""), ...(l.why ? { why: String(l.why) } : {}) })),
		updatedAt: now.getTime(),
	};
	return { saved, list };
}

/** The sections as the data a bundle is built from. */
export function cloudBundleData(
	sections: CloudFileSections,
	fallback: { name?: string; size?: number; type?: string } = {},
	now?: Date,
): BundleData {
	const file = sections.file ?? {};
	const rows = sections.rows ?? {};
	const index = (file.vision ?? null) as Row | null;
	const transcript = sections.transcript ?? null;
	const data: BundleData = {
		file: {
			name: fallback.name || text(file.name) || text(file.fileId) || "source",
			size: fallback.size ?? number(file.size) ?? 0,
			type: fallback.type || text(file.type),
			...(number(file.durationSec) ? { durationSec: number(file.durationSec) } : {}),
			fingerprint: null,
		},
	};
	if (transcript?.transcript && typeof transcript.transcript === "object") {
		data.transcript = transcript.transcript as Record<string, unknown>;
	}
	const edits = rowsOf(transcript?.edits).filter(
		(w) => typeof w.text === "string" && typeof w.start === "number" && typeof w.end === "number",
	) as unknown as BundleWord[];
	if (edits.length) data.transcriptEdits = edits;
	const ideas = ideasList(transcript?.clipIdeas);
	if (ideas?.length) data.clipIdeas = ideas;

	const held = ["faces", "appearance", "objects", "text", "moments"].some((k) => rows[k]?.length);
	if (index || held) {
		const status = text(index?.status);
		const stamp = Date.parse(text(index?.indexed_at));
		const vision: BundleVision = {
			// A bundle's index is finished or stopped; one still running in the cloud is saved as stopped.
			status: status === "done" || (!index && held) ? "done" : "failed",
			updatedAt: Number.isFinite(stamp) ? stamp : 0,
			...(number(index?.duration_sec) ? { durationSec: number(index?.duration_sec) } : {}),
			...(status !== "done" && index ? { error: text(index.error) || "The index had not finished when this was exported." } : {}),
			faces: rows.faces ?? [],
			appearance: rows.appearance ?? [],
			objects: rows.objects ?? [],
			text: rows.text ?? [],
			moments: rows.moments ?? [],
			labels: Array.isArray(index?.labels) ? (index?.labels as string[]) : [],
			clip: null,
		};
		const moments = text(index?.moments_status);
		if (moments === "done" || moments === "failed") vision.momentsStatus = moments;
		if (text(index?.moments_model)) vision.momentsModel = text(index?.moments_model);
		if (text(index?.moments_error)) vision.momentsError = text(index?.moments_error);
		data.vision = vision;
	}
	const { saved, list } = cloudCards(sections, now);
	if (saved) data.cards = saved;
	if (list) data.cardList = list;
	return data;
}

const json = (value: unknown): string => JSON.stringify(value);
const boxCells = (row: Row): unknown[] => {
	const box = (row.box ?? {}) as Row;
	return [box.x, box.y, box.w ?? box.width, box.h ?? box.height];
};

/** The zip entries for a cloud file: the shared bundle, then the cloud-only files. */
export function buildCloudBundle(
	sections: CloudFileSections,
	fallback: { name?: string; size?: number; type?: string } = {},
	opts: { includeMedia?: boolean; now?: Date } = {},
): BuiltBundle {
	const data = cloudBundleData(sections, fallback, opts.now);
	const built = buildBundleEntries(data, opts);
	const { entries } = built;
	const base = bundleBaseName(data.file.name);
	const rows = sections.rows ?? {};
	const file = sections.file ?? {};

	entries[CLOUD_PATHS.source] = JSON.stringify(
		{
			provider: file.provider ?? null,
			fileId: file.fileId ?? null,
			url: file.url ?? null,
			vision: file.vision ?? null,
			segments: file.segments ?? null,
			transcriptLanguage: sections.transcript?.language ?? null,
			transcriptModel: sections.transcript?.model ?? null,
		},
		null,
		2,
	);

	const saved = sections.transcript?.clipIdeas;
	if (saved && !Array.isArray(saved)) entries[CLOUD_PATHS.clipAnalysis] = json(saved);

	const tags = rows.tags ?? [];
	if (tags.length) {
		entries[CLOUD_PATHS.tags] = json(tags);
		entries[`vision/${base}.people-logos-products.csv`] = toCsv(
			["time_sec", "kind", "label", "score", "x", "y", "w", "h"],
			tags.map((t) => [t.tSec, t.kind, t.label, t.score, ...boxCells(t)]),
		);
	}

	const speakers = rowsOf(sections.speakers);
	const turns = rows.turns ?? [];
	if (speakers.length || turns.length) {
		entries[CLOUD_PATHS.speakers] = json({ speakers, turns });
		if (turns.length) {
			entries[`vision/${base}.who-is-talking.csv`] = toCsv(
				["start_sec", "end_sec", "voice"],
				turns.map((t) => [t.startSec, t.endSec, t.voice]),
			);
		}
	}

	const matches = rows.matches ?? [];
	if (matches.length) entries[CLOUD_PATHS.matches] = json(matches);

	const notes = [
		"",
		"This export came from a file kept in the cloud.",
		"cloud/source.json says where the file is and how far each index got.",
	];
	if (tags.length) notes.push(`vision/${base}.people-logos-products.csv   named people, logos and products by time`);
	if (turns.length) notes.push(`vision/${base}.who-is-talking.csv         each voice's turns`);
	notes.push(
		"",
		"Face and appearance vectors are not in a cloud export: the rows say where each face is and when, not whose it is.",
		"After an import on This computer, run Vision Index there to search that copy by face or look.",
		"",
	);
	entries[BUNDLE_PATHS.readme] = `${String(entries[BUNDLE_PATHS.readme])}${notes.join("\n")}`;
	return built;
}

/** Whether a cloud file has anything saved besides the video. */
export function cloudSectionsHaveData(sections: CloudFileSections): boolean {
	const t = sections.transcript;
	if (t?.transcript || rowsOf(t?.edits).length || t?.clipIdeas) return true;
	if (sections.file?.vision) return true;
	if (rowsOf(sections.cards?.cards).length || rowsOf(sections.speakers).length) return true;
	return Object.values(sections.rows ?? {}).some((r) => r.length > 0);
}
