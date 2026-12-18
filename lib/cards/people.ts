/**
 * Naming the people in a user's footage with their avatars.
 *
 * The vision index writes a person signpost for every name it reads on
 * screen, and the speakers pass one for every voice of a file. Neither knows
 * that "Marco" and "Marco from Foldhome.com" are one person, or which
 * voice is theirs. An avatar is the person: this suggests the names and
 * voices that look like it, a user links or rejects them in the avatar
 * panel, and from then on every card under a linked name or voice is filed
 * under the avatar. One card can be taken out on its own.
 *
 * Links are the user's own (source_person_links); nothing about the file's
 * shared rows changes. Server-side.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { noteId } from "@/lib/clip/links/types";
import { isUnnamedVoice } from "@/lib/linking/registry";
import { recentReachableKeys } from "@/lib/media/search/reachable";
import { nameMatch, selfIntroduction } from "./people-match";
import { cardsById, signpostRows } from "./store";
import type { PersonAlias } from "./types";

const LINKS = "source_person_links";

export type PersonLinkState = "linked" | "rejected";

export const cardRejectKey = (card: { provider: string; fileId: string; t0: number; t1: number }) => `card:${noteId(card)}`;

interface LinkRow {
	avatar_id: string;
	key: string;
	label: string;
	state: PersonLinkState;
}

async function userLinks(supabase: SupabaseClient, userId: string): Promise<LinkRow[]> {
	const { data } = await supabase.from(LINKS).select("avatar_id, key, label, state").eq("user_id", userId).limit(1000);
	return (Array.isArray(data) ? data : []) as LinkRow[];
}

/** Signpost key → the avatar this user linked it to. Empty for a user who linked nothing. */
export async function personAliases(supabase: SupabaseClient, userId: string): Promise<Map<string, PersonAlias>> {
	const out = new Map<string, PersonAlias>();
	try {
		const linked = (await userLinks(supabase, userId)).filter((r) => r.state === "linked" && !r.key.startsWith("card:"));
		if (linked.length === 0) return out;
		const { data } = await supabase.from("user_avatars").select("id, name").in("id", [...new Set(linked.map((r) => r.avatar_id))]);
		const names = new Map(((Array.isArray(data) ? data : []) as Array<{ id: string; name: string }>).map((a) => [a.id, a.name]));
		for (const row of linked) {
			const name = names.get(row.avatar_id);
			if (name) out.set(row.key, { avatarId: row.avatar_id, name });
		}
	} catch {
		// No links is a safe answer: signposts read as the index wrote them.
	}
	return out;
}

/**
 * Link a name or voice to an avatar, reject it, or (state null) forget the
 * choice. A signpost is one person, so linking it here unlinks it from the
 * user's other avatars.
 */
export async function setPersonLink(
	supabase: SupabaseClient,
	userId: string,
	avatarId: string,
	key: string,
	label: string,
	state: PersonLinkState | null,
): Promise<void> {
	const k = key.trim().slice(0, 300);
	if (!k) throw new Error("key is required");
	if (state === null) {
		await supabase.from(LINKS).delete().eq("user_id", userId).eq("avatar_id", avatarId).eq("key", k);
		return;
	}
	if (state === "linked" && !k.startsWith("card:")) {
		await supabase.from(LINKS).delete().eq("user_id", userId).eq("key", k).eq("state", "linked").neq("avatar_id", avatarId);
	}
	const { error } = await supabase
		.from(LINKS)
		.upsert({ user_id: userId, avatar_id: avatarId, key: k, ...(label.trim() ? { label: label.trim().slice(0, 120) } : {}), state }, { onConflict: "user_id,avatar_id,key" });
	if (error) throw new Error(error.message);
}

export interface PersonGroup {
	key: string;
	label: string;
	type: "name" | "voice";
	cards: number;
	files: number;
	fileName?: string;
	/** Why it is suggested; empty for a linked one. */
	why: string;
	samples: Array<{ id: string; provider: string; fileId: string; fileName?: string; t0: number; t1: number; text: string }>;
}

export interface AvatarPeople {
	linked: PersonGroup[];
	suggested: PersonGroup[];
	/** Files looked through. */
	files: number;
}

const voiceFile = (key: string): string | null => {
	// voice:<provider>:<file id>:<n>; a file id may hold colons, the provider and the number do not.
	const m = /^voice:([^:]+):(.+):\d+$/.exec(key);
	return m ? `${m[1]}\u0000${m[2]}` : null;
};

/**
 * The names and voices in a user's footage that are, or may be, this avatar.
 * Suggested: a name that matches the avatar's, and the voices of the files
 * such a name (or the avatar's face) is in, the one that says the name first.
 */
export async function avatarPeople(
	supabase: SupabaseClient,
	userId: string,
	avatar: { id: string; name: string },
): Promise<AvatarPeople> {
	const reach = await recentReachableKeys(supabase, userId, {});
	const files = [...reach.keys.values()].map((k) => ({ provider: k.provider, fileId: k.fileId, name: k.name }));
	const names = new Map(files.map((f) => [`${f.provider}\u0000${f.fileId}`, f.name]));
	const [rows, links, faces] = await Promise.all([
		signpostRows(supabase, files, ["person"]),
		userLinks(supabase, userId),
		supabase.from("source_character_matches").select("to_provider, to_file_id").eq("avatar_id", avatar.id).eq("kind", "face").limit(500),
	]);
	const faceFiles = new Set(((Array.isArray(faces.data) ? faces.data : []) as Array<{ to_provider: string; to_file_id: string }>).map((r) => `${r.to_provider}\u0000${r.to_file_id}`));

	const groups = new Map<string, { label: string; cards: string[]; files: Set<string> }>();
	for (const row of rows) {
		const g = groups.get(row.key) ?? { label: row.label, cards: [], files: new Set<string>() };
		g.cards.push(row.card_id);
		g.files.add(`${row.provider}\u0000${row.fileId}`);
		groups.set(row.key, g);
	}
	const mine = new Map(links.filter((l) => l.avatar_id === avatar.id).map((l) => [l.key, l]));
	const elsewhere = new Set(links.filter((l) => l.avatar_id !== avatar.id && l.state === "linked").map((l) => l.key));

	// Names first: they say which files to look for a voice in.
	const picked: Array<{ key: string; why: string; rank: number; linked: boolean }> = [];
	const personFiles = new Set<string>(faceFiles);
	for (const [key, g] of groups) {
		if (isUnnamedVoice({ key })) continue;
		const state = mine.get(key)?.state;
		if (state === "linked") {
			picked.push({ key, why: "", rank: 0, linked: true });
			for (const f of g.files) personFiles.add(f);
			continue;
		}
		if (state === "rejected" || elsewhere.has(key)) continue;
		const score = nameMatch(avatar.name, g.label);
		if (score <= 0) continue;
		picked.push({ key, why: "The name matches.", rank: 2 + score, linked: false });
		for (const f of g.files) personFiles.add(f);
	}
	const voices: string[] = [];
	for (const [key, g] of groups) {
		if (!isUnnamedVoice({ key })) continue;
		const state = mine.get(key)?.state;
		if (state === "linked") {
			picked.push({ key, why: "", rank: 0, linked: true });
			continue;
		}
		if (state === "rejected" || elsewhere.has(key)) continue;
		const file = voiceFile(key) ?? [...g.files][0];
		if (!personFiles.has(file)) continue;
		voices.push(key);
		picked.push({ key, why: faceFiles.has(file) ? "A voice in a video this avatar's face is in." : "A voice in a video this name is in.", rank: 1, linked: false });
	}
	// A linked name or voice whose cards are gone (the file was removed) still shows, so it can be unlinked.
	for (const [key, link] of mine) {
		if (link.state === "linked" && !key.startsWith("card:") && !groups.has(key)) {
			groups.set(key, { label: link.label || key, cards: [], files: new Set() });
			picked.push({ key, why: "", rank: 0, linked: true });
		}
	}

	const sampleIds = picked.flatMap((p) => (groups.get(p.key)?.cards ?? []).slice(0, 6)).slice(0, 600);
	const cards = await cardsById(supabase, sampleIds);
	// A voice is told from the others by what it says first: people give their name early.
	const opening = new Map<string, Array<{ provider: string; fileId: string; t0: number; t1: number; text: string }>>();
	await Promise.all(
		picked
			.filter((p) => !p.linked && isUnnamedVoice({ key: p.key }))
			.slice(0, 16)
			.map(async (p) => {
				const m = /^voice:([^:]+):(.+):(\d+)$/.exec(p.key);
				if (!m) return;
				const { data } = await supabase
					.from("source_cards")
					.select("t0_ms, t1_ms, text")
					.eq("provider", m[1])
					.eq("provider_file_id", m[2])
					.eq("kind", "speech")
					.eq("speaker", Number(m[3]))
					.order("t0_ms")
					.limit(12);
				opening.set(
					p.key,
					((Array.isArray(data) ? data : []) as Array<{ t0_ms: number; t1_ms: number; text: string | null }>).map((r) => ({
						provider: m[1],
						fileId: m[2],
						t0: r.t0_ms / 1000,
						t1: r.t1_ms / 1000,
						text: r.text ?? "",
					})),
				);
			}),
	);
	const out: AvatarPeople = { linked: [], suggested: [], files: files.length };
	for (const p of picked) {
		const g = groups.get(p.key);
		if (!g) continue;
		const read: Array<{ provider: string; fileId: string; t0: number; t1: number; text?: string; summary?: string }> =
			opening.get(p.key) ??
			g.cards
				.slice(0, 6)
				.map((id) => cards.get(id))
				.filter((c): c is NonNullable<typeof c> => !!c && c.kind === "speech")
				.sort((a, b) => a.t0 - b.t0);
		let why = p.why;
		let rank = p.rank;
		if (!p.linked && isUnnamedVoice({ key: p.key })) {
			const said = read.map((c) => selfIntroduction(c.text, avatar.name)).find(Boolean);
			if (said) {
				why = `Says the name: "${said}"`;
				rank = 4;
			}
		}
		const only = g.files.size === 1 ? [...g.files][0] : null;
		const group: PersonGroup & { rank: number } = {
			key: p.key,
			label: g.label,
			type: isUnnamedVoice({ key: p.key }) ? "voice" : "name",
			cards: g.cards.length,
			files: g.files.size,
			...(only && names.get(only) ? { fileName: names.get(only) } : {}),
			why,
			rank,
			samples: read.slice(0, 3).map((c) => ({
				id: noteId(c),
				provider: c.provider,
				fileId: c.fileId,
				fileName: names.get(`${c.provider}\u0000${c.fileId}`),
				t0: c.t0,
				t1: c.t1,
				text: (c.summary || c.text || "").slice(0, 180),
			})),
		};
		(p.linked ? out.linked : out.suggested).push(group);
	}
	const byRank = (a: PersonGroup, b: PersonGroup) => (b as PersonGroup & { rank: number }).rank - (a as PersonGroup & { rank: number }).rank || b.cards - a.cards;
	out.linked.sort((a, b) => b.cards - a.cards);
	out.suggested.sort(byRank);
	out.suggested = out.suggested.slice(0, 24);
	return out;
}

export interface PersonCard {
	id: string;
	provider: string;
	fileId: string;
	fileName?: string;
	kind: string;
	t0: number;
	t1: number;
	text: string;
	role?: string;
	/** The linked name or voice the card is under. */
	under: string;
}

/** The cards filed under an avatar: everything under its linked names and voices, less the cards taken out. */
export async function avatarCards(
	supabase: SupabaseClient,
	userId: string,
	avatarId: string,
	opts: { key?: string; limit?: number } = {},
): Promise<{ cards: PersonCard[]; total: number }> {
	const links = (await userLinks(supabase, userId)).filter((l) => l.avatar_id === avatarId);
	const keys = links.filter((l) => l.state === "linked" && !l.key.startsWith("card:") && (!opts.key || l.key === opts.key)).map((l) => l.key);
	if (keys.length === 0) return { cards: [], total: 0 };
	const out = new Set(links.filter((l) => l.state === "rejected" && l.key.startsWith("card:")).map((l) => l.key));
	const reach = await recentReachableKeys(supabase, userId, {});
	const files = [...reach.keys.values()].map((k) => ({ provider: k.provider, fileId: k.fileId, name: k.name }));
	const names = new Map(files.map((f) => [`${f.provider}\u0000${f.fileId}`, f.name]));
	const rows = await signpostRows(supabase, files, ["person"], keys);
	const under = new Map<string, string>();
	for (const row of rows) if (!under.has(row.card_id)) under.set(row.card_id, row.label);
	const limit = Math.min(400, Math.max(1, opts.limit ?? 200));
	const cards = await cardsById(supabase, [...under.keys()].slice(0, 1200));
	// A name on screen covers everyone talking while it shows. Where one of a
	// file's voices is linked too, only that voice's cards are the person's.
	const voicesOf = new Map<string, Set<number>>();
	for (const key of keys) {
		const m = /^voice:([^:]+):(.+):(\d+)$/.exec(key);
		if (!m) continue;
		const file = `${m[1]}\u0000${m[2]}`;
		voicesOf.set(file, (voicesOf.get(file) ?? new Set<number>()).add(Number(m[3])));
	}
	const list: PersonCard[] = [];
	for (const [id, card] of cards) {
		// What a person says is theirs; a scene they stand in is not a card about them.
		if (card.kind !== "speech") continue;
		const voices = opts.key ? undefined : voicesOf.get(`${card.provider}\u0000${card.fileId}`);
		if (voices && card.speaker != null && !voices.has(card.speaker)) continue;
		if (out.has(cardRejectKey(card))) continue;
		list.push({
			id: noteId(card),
			provider: card.provider,
			fileId: card.fileId,
			fileName: names.get(`${card.provider}\u0000${card.fileId}`),
			kind: card.kind,
			t0: card.t0,
			t1: card.t1,
			text: (card.summary || card.text || "").slice(0, 220),
			...(card.role ? { role: card.role } : {}),
			under: under.get(id) ?? "",
		});
	}
	list.sort((a, b) => (a.fileName ?? a.fileId).localeCompare(b.fileName ?? b.fileId) || a.t0 - b.t0);
	return { cards: list.slice(0, limit), total: list.length };
}
