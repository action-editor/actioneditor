/**
 * Every link between two moments, one per reason: the clip_links tool's op
 * why. The links kept in clip_links between them (built by a build, pinned
 * or hidden by this user) and what relate() (lib/linking/relate.ts) finds
 * now from the two moments' words, signposts and look, merged by
 * linkReasons (lib/linking/stored.ts), each with its subject, sentence and
 * evidence.
 *
 * Server-side. The caller checks that the user can reach both files.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { personAliases } from "@/lib/cards/people";
import { loadFileCards } from "@/lib/cards/store";
import { aliasSignpost, type Card, type PersonAliases, type Signpost } from "@/lib/cards/types";
import { LINKS, type LinkKind } from "@/lib/linking/registry";
import { type RelatableCard, rarityOf, relate } from "@/lib/linking/relate";
import { shareOfLonger, shareOfShorter } from "@/lib/linking/spans";
import { hasSentence, kindSentence, type LinkReason, linkReasons, liveReason, NO_SUBJECT, type ReasonOrigin, reasonsSentence } from "@/lib/linking/stored";
import { lookVectorsInRanges } from "@/lib/source/store/look";
import { relatableNote } from "./facts";
import { meanVector } from "./score";
import { loadIdeaNotes } from "./store";
import { LINK_TABLE } from "./table";
import { fileKey, isLinkKind, type LinkNote, type LinkNoteInfo, sameFile } from "./types";

/** A kept link's end is the moment asked about when each covers this much of the longer of the two. */
export const SAME_MOMENT = 0.6;

/** A card is part of a moment when this much of the shorter of the two is shared. */
const PART_OF = 0.5;

/** Kept rows read per direction: far more than two moments ever hold. */
const KEPT_ROWS = 200;

const ms = (sec: number) => Math.round(sec * 1000);

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Whether a stored end and a moment are the same stretch. */
export function sameMoment(end: LinkNote, moment: LinkNote): boolean {
	return sameFile(end, moment) && shareOfLonger(end, moment) >= SAME_MOMENT;
}

function endOf(row: Record<string, unknown>, side: "a" | "b"): LinkNote {
	return {
		provider: String(row[`${side}_provider`] ?? ""),
		fileId: String(row[`${side}_file_id`] ?? ""),
		t0: Number(row[`${side}_t0_ms`]) / 1000,
		t1: Number(row[`${side}_t1_ms`]) / 1000,
	};
}

const ORIGIN: Record<string, ReasonOrigin> = { auto: "built", manual: "pinned", hidden: "hidden" };

/**
 * A kept row between the two moments as a reason; null when it is not
 * between them. A row kept before links had subjects has the neutral one,
 * and no evidence; one kept without a sentence says what its kind says.
 */
export function keptReason(row: Record<string, unknown>, from: LinkNote, to: LinkNote): LinkReason | null {
	if (!isLinkKind(row.kind)) return null;
	const a = endOf(row, "a");
	const b = endOf(row, "b");
	const forward = sameMoment(a, from) && sameMoment(b, to);
	const backward = sameMoment(a, to) && sameMoment(b, from);
	if (!forward && !backward) return null;
	const kind = row.kind;
	const why = typeof row.why === "string" ? row.why.trim() : "";
	const strength = Number(row.strength);
	return {
		kind,
		subject: typeof row.subject === "string" ? row.subject : NO_SUBJECT,
		sentence: hasSentence(why) ? why : kindSentence(kind),
		evidence: isPlainObject(row.evidence) ? row.evidence : null,
		strength: Number.isFinite(strength) ? strength : 0,
		origin: ORIGIN[String(row.origin)] ?? "built",
		...(LINKS[kind].leads ? { leads: forward ? ("from" as const) : ("to" as const) } : {}),
		...(row.basis === "card" || row.basis === "idea" ? { basis: row.basis } : {}),
	};
}

/** The rows kept between two moments, both ways round: built ones and this user's pins and hides. */
async function keptRows(supabase: SupabaseClient, userId: string, x: LinkNote, y: LinkNote): Promise<Array<Record<string, unknown>>> {
	const byId = new Map<string, Record<string, unknown>>();
	for (const [a, b] of [
		[x, y],
		[y, x],
	] as const) {
		// Every column: subject and evidence come back when the table has them, and are left out when it has not.
		const { data, error } = await supabase
			.from(LINK_TABLE)
			.select("*")
			.eq("a_provider", a.provider)
			.eq("a_file_id", a.fileId)
			.eq("b_provider", b.provider)
			.eq("b_file_id", b.fileId)
			.lt("a_t0_ms", ms(a.t1))
			.gt("a_t1_ms", ms(a.t0))
			.lt("b_t0_ms", ms(b.t1))
			.gt("b_t1_ms", ms(b.t0))
			.in("owner_id", ["", userId])
			.limit(KEPT_ROWS);
		if (error) throw new Error(`${LINK_TABLE}: ${error.message}`);
		for (const row of (data ?? []) as Array<Record<string, unknown>>) byId.set(String(row.id ?? byId.size), row);
	}
	return [...byId.values()];
}

/**
 * A moment as relate() reads it. Its words: the clip idea it is (its title
 * and text, as a build compared them) or else the speech cards in it, and
 * the one card it is (its summary). Its signposts: those of every card in
 * it, as this user sees them (a name or voice linked to an avatar is that
 * avatar). Its look: the mean of the look vectors in it.
 */
export function relatableMoment(
	moment: LinkNote,
	ideas: readonly LinkNoteInfo[],
	cards: readonly Card[],
	aliases: PersonAliases | null,
	embedding?: number[],
): RelatableCard {
	const idea = ideas
		.filter((n) => sameMoment(n, moment))
		.sort((x, y) => shareOfLonger(y, moment) - shareOfLonger(x, moment))[0];
	const inside = cards.filter((c) => shareOfShorter(c, moment) >= PART_OF);
	const speech = inside.filter((c) => c.kind === "speech").sort((x, y) => x.t0 - y.t0);
	const exact = speech.find((c) => ms(c.t0) === ms(moment.t0) && ms(c.t1) === ms(moment.t1));
	const posts = new Map<string, Signpost>();
	for (const c of inside) {
		for (const s of c.signposts) {
			const seen = aliasSignpost(s, aliases);
			posts.set(`${seen.kind}:${seen.key}`, seen);
		}
	}
	const words = idea
		? relatableNote(idea)
		: {
				...(exact?.summary ? { summary: exact.summary } : {}),
				...(speech.length ? { text: speech.map((c) => c.text ?? "").join(" ").trim().slice(0, 4000) } : {}),
			};
	return {
		provider: moment.provider,
		fileId: moment.fileId,
		t0: moment.t0,
		t1: moment.t1,
		...(words.summary ? { summary: words.summary } : {}),
		...(words.text ? { text: words.text } : {}),
		...(posts.size ? { signposts: [...posts.values()] } : {}),
		...(embedding?.length ? { embedding } : {}),
	};
}

export interface LinksBetween {
	/** One per reason: a person's say first, then strongest first. */
	links: LinkReason[];
	/** The reasons as one line. */
	sentence: string;
	/** This user marked the two as not related. */
	hidden: boolean;
	/** Parts that could not be read, so their reasons may be missing. */
	notRead: string[];
}

/**
 * Every link between `from` and `to`, one per reason, each with its subject,
 * sentence and evidence (`kind` narrows them to one kind; a hide is always
 * given). The caller has checked that the user can reach both files and that
 * the two do not overlap.
 */
export async function linksBetween(
	supabase: SupabaseClient,
	userId: string,
	from: LinkNote,
	to: LinkNote,
	opts: { kind?: LinkKind } = {},
): Promise<LinksBetween> {
	const notRead: string[] = [];
	const files = [from, to].filter((m, i, all) => all.findIndex((n) => fileKey(n.provider, n.fileId) === fileKey(m.provider, m.fileId)) === i);
	const [kept, ideas, cards, aliases, looks] = await Promise.all([
		keptRows(supabase, userId, from, to),
		loadIdeaNotes(
			supabase,
			files.map((f) => ({ provider: f.provider, fileId: f.fileId })),
		)
			.then((r) => {
				if (r.failed) notRead.push("clip ideas");
				return r.notes;
			})
			.catch(() => {
				notRead.push("clip ideas");
				return [] as LinkNoteInfo[];
			}),
		Promise.all(
			files.map((f) =>
				loadFileCards(supabase, { provider: f.provider, fileId: f.fileId }).catch(() => {
					notRead.push("cards");
					return [];
				}),
			),
		).then((lists) => new Map(files.map((f, i) => [fileKey(f.provider, f.fileId), lists[i] ?? []]))),
		personAliases(supabase, userId).catch(() => null),
		Promise.all(
			[from, to].map((m) =>
				lookVectorsInRanges(m, [{ t0: m.t0, t1: m.t1 }], 24)
					.then((v) => meanVector(v[0] ?? []) ?? undefined)
					.catch(() => {
						notRead.push("looks");
						return undefined;
					}),
			),
		),
	]);
	const cardsOf = (m: LinkNote) => cards.get(fileKey(m.provider, m.fileId)) ?? [];
	const a = relatableMoment(from, ideas, cardsOf(from), aliases, looks[0]);
	const b = relatableMoment(to, ideas, cardsOf(to), aliases, looks[1]);
	// Words weigh by how rare they are across the two files' ideas and speech cards, as a build weighs them across a scope.
	const pieces: RelatableCard[] = [
		...ideas.map(relatableNote),
		...files.flatMap((f) =>
			cardsOf(f)
				.filter((c) => c.kind === "speech")
				.map((c) => ({ provider: f.provider, fileId: f.fileId, t0: c.t0, t1: c.t1, summary: c.summary, text: c.text })),
		),
		a,
		b,
	];
	const live = relate(a, b, { rarity: rarityOf(pieces) }).map(liveReason);
	const stored = kept.map((row) => keptReason(row, from, to)).filter((r): r is LinkReason => r !== null);
	const links = linkReasons(stored, live, opts);
	return {
		links,
		sentence: reasonsSentence(links),
		hidden: links.some((r) => r.origin === "hidden"),
		notRead: [...new Set(notRead)],
	};
}
