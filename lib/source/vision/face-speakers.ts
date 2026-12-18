/**
 * Which voice a saved face belongs to. The face rows carry the label
 * (`speaker`), so the previewer follows whoever is talking from the rows it
 * already reads. The likeness is measured in the source store, where the
 * face vectors live (lib/source/store/people.ts), and a voice's own face
 * vector is read from there too.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { detectionsLike } from "@/lib/source/store/people";
import { storedSpeakers } from "./people-copy";

const PAGE_ROWS = 1000;
const UPDATE_IDS = 200;

type FileRef = { provider: string; fileId: string };

/**
 * Label one file's face rows with the closest matched voice at or above
 * `min` cosine similarity, and clear the rest. Only rows whose label changes
 * are written. Returns how many rows have a voice. A file with no voices has
 * its labels cleared.
 *
 * Labels are written only when a file's voices or its faces are saved, and
 * nothing labels the file again until its next save. So a save passes
 * `failFast: false`: the store reads are sent even while the store's breaker
 * holds reads after failed searches elsewhere. A store that really does not
 * answer still fails them, and this throws before any label is written.
 * `like` stands in for the likeness search in tests.
 */
export async function labelFaceSpeakers(
	supabase: SupabaseClient,
	file: FileRef,
	min: number,
	opts: { failFast?: boolean; like?: typeof detectionsLike } = {},
): Promise<number> {
	const read = { failFast: opts.failFast };
	const match = { provider: file.provider, provider_file_id: file.fileId };
	const rows: Array<{ id: string; t_sec: number; speaker: number | null }> = [];
	for (let from = 0; ; from += PAGE_ROWS) {
		const { data, error } = await supabase
			.from("source_face_embeddings")
			.select("id, t_sec, speaker")
			.match(match)
			.order("t_sec")
			.order("id")
			.range(from, from + PAGE_ROWS - 1);
		if (error) throw new Error(error.message);
		const page = (data ?? []) as Array<{ id: string; t_sec: number; speaker: number | null }>;
		rows.push(...page);
		if (page.length < PAGE_ROWS) break;
	}
	if (!rows.length) return 0;

	// The voices that have a face, from the store.
	const known = (await storedSpeakers(supabase, file, read)).filter((v) => Number.isInteger(v.voice) && v.embedding.length > 0);

	// The closest voice for each face that is like one at all.
	const best = new Map<string, { voice: number; score: number }>();
	if (known.length) {
		const like = await (opts.like ?? detectionsLike)(
			"face",
			file,
			known.map((v) => v.embedding),
			min,
			rows.map((r) => Number(r.t_sec) || 0),
			read,
		);
		like.forEach((faces, i) => {
			for (const f of faces) {
				const had = best.get(f.rowId);
				if (!had || f.score > had.score) best.set(f.rowId, { voice: known[i].voice, score: f.score });
			}
		});
	}

	const changes = new Map<number | null, string[]>();
	let labelled = 0;
	for (const row of rows) {
		const want = best.get(row.id)?.voice ?? null;
		if (want !== null) labelled += 1;
		const has = Number.isInteger(row.speaker) ? Number(row.speaker) : null;
		if (want === has) continue;
		changes.set(want, [...(changes.get(want) ?? []), row.id]);
	}
	for (const [voice, ids] of changes) {
		for (let i = 0; i < ids.length; i += UPDATE_IDS) {
			const { error } = await supabase
				.from("source_face_embeddings")
				.update({ speaker: voice })
				.in("id", ids.slice(i, i + UPDATE_IDS));
			if (error) throw new Error(error.message);
		}
	}
	return labelled;
}

/**
 * Take every voice label off a file's face rows. For a file whose voices were
 * just replaced and could not be labelled again: a label names a voice of the
 * run before, and the same number can now be someone else. A face with no
 * label is one the previewer shows beside no voice and Reframe does not follow
 * (lib/source/vision/speaker-shots.ts); a wrong one frames and pictures the
 * wrong person.
 */
export async function clearFaceSpeakers(supabase: SupabaseClient, file: FileRef): Promise<void> {
	const { error } = await supabase
		.from("source_face_embeddings")
		.update({ speaker: null })
		.eq("provider", file.provider)
		.eq("provider_file_id", file.fileId)
		.not("speaker", "is", null);
	if (error) throw new Error(error.message);
}
