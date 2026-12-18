/**
 * The cards of every file on this computer in one index
 * (lib/cards/signpost-index.ts), so a card's related cards and the hubs
 * across files are answered in this tab, in the shapes the server gives a
 * signed-in library. Nothing here talks to a server: a guest's files, and
 * what is worked out from them, stay on the device. Guests and accounts share
 * it; a library file's links are the account's (GET /api/clip-links/related).
 *
 * Built on first use from each file's saved bundle (its transcript, its
 * vision index and the cards a model saved), cut as the Cards view cuts them
 * (services/cards-work.ts readLocalCardsOf), so rebuilding is a re-read.
 * Kept in step without one: every write to a file's record marks that file
 * (subscribeLocalSourceChanges; quiet writes such as a model's summaries and
 * re-checked cuts included), and the next question re-reads only the marked
 * files, cutting one again only when its stamp says what its cards come from
 * changed. A removed file leaves the index. A write made in another tab is
 * not told to this one, so a tab shown again re-checks every file's stamp.
 */

import type { LinkNote } from "@/lib/clip/links/types";
import {
	type HubOptions,
	type HubsAnswer,
	hubsAnswer,
	type RelatedAnswer,
	relatedAnswer,
	type RelatedOptions,
	SignpostIndex,
} from "@/lib/cards/signpost-index";
import type { Card } from "@/lib/cards/types";
import {
	listLocalSourceIds,
	type LocalSourceRecord,
	localSourceUrl,
	localTranscriptWords,
	readLocalSource,
	subscribeLocalSourceChanges,
} from "./local-sources";

/** The provider files on this computer are listed under (services/local-vision.ts LOCAL_PROVIDER). */
const LOCAL = "Local";

/** A question waits for at most this many passes over files written meanwhile; the rest wait for the next one. */
const PASSES = 2;

export interface LocalCardIndexDeps {
	/** Every file's id; null when the store cannot be read. */
	listIds(): Promise<string[] | null>;
	readRecord(id: string): Promise<LocalSourceRecord | null>;
	/** The file's cards as the Cards view shows them. */
	cardsOf(row: LocalSourceRecord): Promise<{ cards: Card[] }>;
	/** Told which files were written, added or removed; null when any may have been. */
	subscribe(listener: (ids: readonly string[] | null) => void): () => void;
	/** Told when the tab is shown again. */
	onShown?(listener: () => void): () => void;
}

/** FNV-1a over a string, carried on from `h`. */
function fnv(h: number, s: string): number {
	let x = h;
	for (let i = 0; i < s.length; i++) {
		x ^= s.charCodeAt(i);
		x = Math.imul(x, 0x01000193) >>> 0;
	}
	return x;
}

type Row = Record<string, unknown> | null | undefined;
const field = (row: unknown, key: string) => {
	const v = (row as Row)?.[key];
	return typeof v === "string" || typeof v === "number" ? v : "";
};

/**
 * What the vision overview cards are cut from (cards-work.ts reads it through
 * buildVisionOverview): the times and words of its rows, never their vectors
 * or boxes. Its own updatedAt is in too, though a moments write leaves it.
 */
function visionStamp(v: LocalSourceRecord["vision"]): string {
	if (!v) return "-";
	let h = 0x811c9dc5;
	for (const m of v.moments ?? []) h = fnv(h, `${m.tSec}|${m.tEndSec ?? ""}|${m.kind}|${m.caption ?? ""}|${m.setting ?? ""}|${m.action ?? ""}|${m.mood ?? ""}|${m.camera ?? ""}\u0001`);
	for (const r of v.text ?? []) h = fnv(h, `${field(r, "tSec")}|${field(r, "tEndSec")}|${field(r, "text")}\u0002`);
	for (const o of v.objects ?? []) h = fnv(h, `${field(o, "tSec")}|${field(o, "label")}\u0003`);
	for (const f of v.faces ?? []) h = fnv(h, `${field(f, "tSec")}\u0004`);
	for (const a of v.appearance ?? []) h = fnv(h, `${field(a, "tSec")}\u0005`);
	return [v.status, v.momentsStatus ?? "", v.durationSec ?? "", v.updatedAt, h.toString(36)].join(",");
}

/**
 * What a file's cards are cut from, as one string: its words as read (edits
 * first), its vision index, what a model saved on its cards, and its name,
 * which answers show. Equal stamps cut equal cards.
 */
export function sourceStamp(row: LocalSourceRecord): string {
	let h = 0x811c9dc5;
	const words = localTranscriptWords(row);
	for (const w of words) h = fnv(h, `${w.text}\u0000${Math.round(w.start * 1000)}\u0000${Math.round(w.end * 1000)}\u0001`);
	const saved = row.cards ? [row.cards.stamp, row.cards.updatedAt, row.cards.refined ? 1 : 0, row.cards.speech.length] : ["-"];
	return [row.name, words.length, h.toString(36), visionStamp(row.vision), saved.join(",")].join("|");
}

export class LocalCardIndex {
	private readonly index = new SignpostIndex();
	/** Every file on this computer, with cards or not: the scope's size. */
	private readonly ids = new Set<string>();
	private marked: Set<string> | "all" = "all";
	private syncing: Promise<void> | null = null;
	private stopListening: (() => void) | null = null;

	constructor(private readonly deps: LocalCardIndexDeps) {}

	private mark = (ids: readonly string[] | null): void => {
		if (!ids || this.marked === "all") {
			this.marked = "all";
			return;
		}
		for (const id of ids) this.marked.add(id);
	};

	private listen(): void {
		if (this.stopListening) return;
		const offChanges = this.deps.subscribe(this.mark);
		const offShown = this.deps.onShown?.(() => this.mark(null)) ?? (() => {});
		this.stopListening = () => {
			offChanges();
			offShown();
		};
	}

	/** One pass over the files marked since the last. */
	private async pass(): Promise<void> {
		const marked = this.marked;
		this.marked = new Set();
		let ids: readonly string[];
		if (marked === "all") {
			const listed = await this.deps.listIds();
			if (!listed) {
				// The store cannot be read now: answer from what is held, and look again next time.
				this.marked = "all";
				return;
			}
			const present = new Set(listed);
			for (const file of this.index.files()) if (!present.has(file.fileId)) this.index.removeFile(LOCAL, file.fileId);
			this.ids.clear();
			for (const id of listed) this.ids.add(id);
			ids = listed;
		} else {
			ids = [...marked];
		}
		for (const id of ids) {
			let row: LocalSourceRecord | null;
			try {
				row = await this.deps.readRecord(id);
			} catch {
				this.mark([id]);
				continue;
			}
			if (!row) {
				this.ids.delete(id);
				this.index.removeFile(LOCAL, id);
				continue;
			}
			this.ids.add(id);
			const stamp = sourceStamp(row);
			if (this.index.stampOf(LOCAL, id) === stamp) continue;
			try {
				const { cards } = await this.deps.cardsOf(row);
				if (cards.length > 0) this.index.setFile({ provider: LOCAL, fileId: id, name: row.name }, stamp, cards);
				else this.index.removeFile(LOCAL, id);
			} catch (err) {
				console.warn("[local-card-index] a file's cards could not be read:", err);
				this.mark([id]);
			}
		}
	}

	private pending(): boolean {
		return this.marked === "all" || this.marked.size > 0;
	}

	/** The index with every file written before the question in it (up to PASSES passes over later writes). */
	async ready(): Promise<SignpostIndex> {
		this.listen();
		if (!this.syncing) {
			this.syncing = (async () => {
				for (let n = 0; n < PASSES && this.pending(); n++) await this.pass();
			})().finally(() => {
				this.syncing = null;
			});
		}
		await this.syncing;
		return this.index;
	}

	/** What relates to a stretch of a file here, across every file here: GET /api/clip-links/related's body. */
	async related(note: LinkNote, opts: RelatedOptions = {}): Promise<RelatedAnswer> {
		const index = await this.ready();
		return relatedAnswer(index, note, { files: this.ids.size }, opts);
	}

	/** What the files here gather around: GET /api/clip-links/hubs's body. */
	async hubs(opts: HubOptions = {}): Promise<HubsAnswer> {
		const index = await this.ready();
		return hubsAnswer(index, { files: this.ids.size }, opts);
	}

	/** Stop listening; the next question starts over. */
	dispose(): void {
		this.stopListening?.();
		this.stopListening = null;
		this.marked = "all";
	}
}

function whenShown(listener: () => void): () => void {
	if (typeof document === "undefined") return () => {};
	const onChange = () => {
		if (document.visibilityState === "visible") listener();
	};
	document.addEventListener("visibilitychange", onChange);
	return () => document.removeEventListener("visibilitychange", onChange);
}

const LOCAL_DEPS: LocalCardIndexDeps = {
	listIds: listLocalSourceIds,
	readRecord: readLocalSource,
	// cards-work holds the model calls too; it loads when the first question is asked.
	cardsOf: async (row) => (await import("./cards-work")).readLocalCardsOf(row),
	subscribe: subscribeLocalSourceChanges,
	onShown: whenShown,
};

let shared: LocalCardIndex | null = null;

/** The one index of this page's files on this computer. */
export function localCardIndex(): LocalCardIndex {
	shared ??= new LocalCardIndex(LOCAL_DEPS);
	return shared;
}

/** What relates to a stretch of a file on this computer, across every file here. Never asks a server. */
export function localRelated(note: LinkNote, opts?: RelatedOptions): Promise<RelatedAnswer> {
	return localCardIndex().related(note, opts);
}

/** The signposts the files on this computer gather around. Never asks a server. */
export function localHubs(opts?: HubOptions): Promise<HubsAnswer> {
	return localCardIndex().hubs(opts);
}

/** A file on this computer as the previewer opens it (a related card's file). Null when it is gone. */
export async function localPreviewFile(fileId: string): Promise<{ name: string; provider: string; fileId: string; url?: string; contentType?: string } | null> {
	const row = await readLocalSource(fileId);
	if (!row) return null;
	return { name: row.name, provider: LOCAL, fileId, url: (await localSourceUrl(fileId)) ?? undefined, contentType: row.type || undefined };
}
