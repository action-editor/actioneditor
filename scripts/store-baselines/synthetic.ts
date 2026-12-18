/**
 * Synthetic files for the trial and the tests: the records test's seeded
 * 30-minute talk (test/helpers/source-store-fixture.ts) made into N files of
 * different lengths, each with its own brand, guest, platform and product,
 * its own address and its own row ids. No user content: safe to run anywhere
 * and to describe in the plan.
 */

import { type FileRows, LINK_LIMITS, ms } from "../../lib/source/store/records";
import { ADDRESS, fixture, OPTS, rowsOf } from "../../test/helpers/source-store-fixture";
import { type FileDump, trialCanonical } from "./dump";

type Row = Record<string, unknown>;

const BRANDS = ["Acme", "Northwind", "Globex", "Initech", "Umbrella", "Hooli", "Vandelay", "Wonka", "Soylent", "Tyrell", "Cyberdyne", "Massive", "Gringotts", "Dunder", "Wayne", "Stark", "Oscorp", "Aperture", "Monarch", "Contoso"];
const GUESTS = ["Jane Doe", "Maria Lopez", "Sam Patel", "Lena Kim", "Omar Haddad", "Ivy Chen", "Noah Berg", "Ada Mensah", "Luis Ortega", "Mia Novak"];
const PLATFORMS = ["Shopify", "Etsy", "Amazon", "Squarespace", "Gumroad"];
const PRODUCTS = ["Mug", "Bottle", "Notebook", "Candle", "Tote", "Lamp"];
/** Seconds of the 30-minute talk each file keeps: short clips to whole episodes. */
const LENGTHS = [1800, 240, 600, 1200, 420, 900, 300, 1500, 180, 720, 1020, 360, 1650, 480, 840, 270, 1380, 540, 960, 150];

const cases = (from: string, to: string): Array<[string, string]> => [
	[from, to],
	[from.toUpperCase(), to.toUpperCase()],
	[from.toLowerCase(), to.toLowerCase()],
];

function swap(json: string, pairs: ReadonlyArray<[string, string]>): string {
	let out = json;
	for (const [from, to] of pairs) if (from !== to) out = out.split(from).join(to);
	return out;
}

/** The talk cut at `sec`: rows that start before it, whole cards and links inside it. */
function cut(rows: FileRows, sec: number): FileRows {
	const endMs = ms(sec);
	const before = (r: Row, key = "t_sec") => Number(r[key]) < sec;
	const clamp = (r: Row, key: string) => (r[key] == null ? r : { ...r, [key]: Math.min(Number(r[key]), sec) });
	const words = ((rows.transcript?.words ?? []) as Row[]).filter((w) => Number(w.start) < sec);
	const transcript = rows.transcript ? { ...rows.transcript, words, text: words.map((w) => w.text ?? w.word).join(" ") } : rows.transcript;
	const cards = ((rows.cards?.cards ?? []) as unknown as Row[]).filter((c) => Number(c.t1_ms) <= endMs);
	const kept = new Set(cards.map((c) => String(c.id)));
	const lastEnd = words.length ? Number(words[words.length - 1].end) : 0;
	const build = rows.cards?.build
		? { ...rows.cards.build, transcript_stamp: `${words.length}:${ms(lastEnd)}:${String(rows.cards.build.transcript_stamp ?? "").split(":")[2] ?? ""}`, cards: cards.length }
		: rows.cards?.build;
	const vision = rows.vision ?? {};
	const list = (xs: readonly unknown[] | undefined) => (xs ?? []) as Row[];
	const ideas = Array.isArray(rows.ideas)
		? (rows.ideas as Row[]).filter((i) => Number(i.end_sec) <= sec && !(i.spans as Row[] | undefined)?.some((s) => !s.provider && Number(s.endSec) > sec))
		: rows.ideas;
	return {
		...rows,
		facts: { ...rows.facts, index: rows.facts?.index ? { ...rows.facts.index, duration_sec: sec } : rows.facts?.index, transcript, cardBuild: build },
		transcript,
		turns: list(rows.turns as unknown[])
			.filter((t) => before(t, "start_sec"))
			.map((t) => clamp(t, "end_sec")) as unknown as FileRows["turns"],
		vision: {
			moments: list(vision.moments as unknown[])
				.filter((r) => before(r))
				.map((r) => clamp(r, "t_end_sec")) as unknown as NonNullable<FileRows["vision"]>["moments"],
			textRegions: list(vision.textRegions as unknown[])
				.filter((r) => before(r))
				.map((r) => clamp(r, "t_end_sec")) as unknown as NonNullable<FileRows["vision"]>["textRegions"],
			objectTags: list(vision.objectTags as unknown[]).filter((r) => before(r)) as unknown as NonNullable<FileRows["vision"]>["objectTags"],
			entityTags: list(vision.entityTags as unknown[]).filter((r) => before(r)) as unknown as NonNullable<FileRows["vision"]>["entityTags"],
			faces: list(vision.faces as unknown[]).filter((r) => before(r)) as unknown as NonNullable<FileRows["vision"]>["faces"],
			appearance: list(vision.appearance as unknown[]).filter((r) => before(r)) as unknown as NonNullable<FileRows["vision"]>["appearance"],
		},
		people: {
			...rows.people,
			facePeople: list(rows.people?.facePeople as unknown[]).filter((p) => Number(p.t_ms) < endMs) as unknown as NonNullable<FileRows["people"]>["facePeople"],
			appearancePeople: list(rows.people?.appearancePeople as unknown[]).filter((p) => Number(p.t_ms) < endMs) as unknown as NonNullable<FileRows["people"]>["appearancePeople"],
		},
		cards: rows.cards
			? {
					...rows.cards,
					cards: cards as unknown as NonNullable<FileRows["cards"]>["cards"],
					signposts: list(rows.cards.signposts as unknown[]).filter((s) => kept.has(String(s.card_id))) as unknown as NonNullable<FileRows["cards"]>["signposts"],
					build,
				}
			: rows.cards,
		links: list(rows.links as unknown[]).filter(
			(l) => Number(l.a_t1_ms) <= endMs && (l.b_provider !== ADDRESS.provider || l.b_file_id !== ADDRESS.fileId || Number(l.b_t1_ms) <= endMs),
		) as unknown as FileRows["links"],
		ideas,
	};
}

/**
 * A swapped-in name can make a link's texts longer than its writers keep
 * them (lib/clip/links/store.ts rowOf, lib/cards/store.ts rowOfLink): cut
 * again where they cut, so the rows are ones a writer could have made.
 */
function writerCut(rows: FileRows): FileRows {
	const at = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : v);
	const links = ((rows.links ?? []) as unknown as Row[]).map((l) => ({
		...l,
		a_title: at(l.a_title, LINK_LIMITS.title),
		a_text: at(l.a_text, LINK_LIMITS.text),
		b_title: at(l.b_title, LINK_LIMITS.title),
		b_text: at(l.b_text, LINK_LIMITS.text),
		why: at(l.why, LINK_LIMITS.why),
	}));
	return { ...rows, links: links as unknown as FileRows["links"] };
}

/** The i-th file's address: the fixture's own for the first. */
export const syntheticAddress = (i: number) => ({ provider: ADDRESS.provider, fileId: i === 0 ? ADDRESS.fileId : `${ADDRESS.fileId.slice(0, 20)}${(0x1000 + i).toString(16)}` });

/** `n` synthetic files (at most 20 differ in length; past that the lengths repeat). */
export async function syntheticFiles(n = 20): Promise<FileDump[]> {
	const { fx } = await fixture();
	const base = rowsOf(fx);
	const out: FileDump[] = [];
	for (let i = 0; i < n; i++) {
		const sec = LENGTHS[i % LENGTHS.length];
		const brand = BRANDS[i % BRANDS.length];
		const guest = GUESTS[i % GUESTS.length];
		const address = syntheticAddress(i);
		const pairs: Array<[string, string]> = [
			[ADDRESS.fileId, address.fileId],
			...cases("Jane Doe", guest),
			...cases("Jane", guest.split(" ")[0]),
			...cases("Acme", brand),
			...cases("Shopify", PLATFORMS[i % PLATFORMS.length]),
			...cases("Mug", PRODUCTS[i % PRODUCTS.length]),
		];
		// Row ids are uuids; each file gets its own, so a table holding every file has no repeats.
		const prefix = (0x10000000 + i).toString(16);
		const json = swap(JSON.stringify(cut(base, sec)), pairs).replace(/"[0-9a-f]{8}-([0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12})"/g, `"${prefix}-$1"`);
		const rows = writerCut(JSON.parse(json) as FileRows);
		out.push({
			address,
			name: `${brand} podcast, episode ${i + 1}`,
			canonical: trialCanonical(address),
			rows,
			opts: {
				address,
				durationMs: ms(sec),
				...(OPTS.speakersModel ? { speakersModel: OPTS.speakersModel } : {}),
				voicesWithVector: [...(OPTS.voicesWithVector ?? [])],
			},
		});
	}
	return out;
}
