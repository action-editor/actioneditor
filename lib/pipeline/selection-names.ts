/**
 * Which files a save may put on a pipeline by their id.
 *
 * Everybody on a pipeline is linked to the others by the files chosen on it
 * (lib/media/named-files.ts), and a person can be added to one without being
 * asked. So an id does not get onto a pipeline just because somebody sent it:
 * one that our records hold for another account, and that nothing links to the
 * person saving, is somebody else's file. Its address is another matter:
 * whoever has that can play the file, so the file is chosen by its address
 * instead, and what is kept under its id stays closed.
 *
 * Asked of what is stored before the save: the saver's own folders and
 * locations, and the pipelines, templates and file shares they already have.
 *
 * A file somebody other than the pipeline's owner puts there keeps their id in
 * `addedBy`: they had the file and gave it, so it stays the pipeline's when
 * they leave. Only the server writes that field; what a browser sends in it is
 * dropped.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { fileStanding } from "@/lib/media/access";
import { PIPELINE_COLUMNS, rewriteSettings, type StoredPipeline } from "@/lib/pipeline/rewrite-settings";
import { selectedFileCompositeKey } from "@/lib/pipeline/selected-files";

type Entry = Record<string, unknown>;

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

function chosenFiles(settings: unknown): Array<[key: string, entry: Entry]> {
	const files = (settings as { selectedFiles?: unknown } | null | undefined)?.selectedFiles;
	if (!files || typeof files !== "object") return [];
	return Object.entries(files as Record<string, unknown>).filter(
		(pair): pair is [string, Entry] => !!pair[1] && typeof pair[1] === "object" && !Array.isArray(pair[1]),
	);
}

/**
 * The ids the next settings choose and the stored ones do not, that are
 * somebody else's file as far as `userId` goes (an entry's address counts as
 * an id too: a file can be kept under it). Throws when that cannot be read.
 */
export async function foreignFileIds(
	supabase: SupabaseClient,
	opts: { userId: string; prevSettings: unknown; nextSettings: unknown },
): Promise<Set<string>> {
	const before = new Set(chosenFiles(opts.prevSettings).map(([, file]) => text(file.fileId)));
	return othersAmong(supabase, opts.userId, namesOf(chosenFiles(opts.nextSettings).filter(([, file]) => !before.has(text(file.fileId)))));
}

function namesOf(files: ReadonlyArray<[key: string, entry: Entry]>): Set<string> {
	return new Set(files.flatMap(([, file]) => (text(file.fileId) ? [text(file.fileId), text(file.url)] : [])).filter(Boolean));
}

async function othersAmong(supabase: SupabaseClient, userId: string, names: ReadonlySet<string>): Promise<Set<string>> {
	if (names.size === 0) return new Set();
	const standing = await fileStanding(supabase, userId, [...names]);
	return new Set([...names].filter((id) => standing.get(id) === "others"));
}

/** The settings with those files chosen by their address; one that has no address of its own is left out. */
export function selectionByAddress<T>(settings: T, foreign: ReadonlySet<string>): T {
	const files = chosenFiles(settings);
	if (foreign.size === 0 || !files.some(([, file]) => foreign.has(text(file.fileId)))) return settings;
	const selectedFiles: Record<string, unknown> = {};
	for (const [key, file] of files) {
		if (!foreign.has(text(file.fileId))) {
			selectedFiles[key] = file;
			continue;
		}
		const url = text(file.url);
		if (!/^https?:\/\//i.test(url) || foreign.has(url)) continue;
		// Its parts have ids of their own; the address is the whole file's, or its first part's.
		const { parts: _parts, totalDurationSec: _total, ...rest } = file;
		selectedFiles[selectedFileCompositeKey(text(file.sourceId), url)] = { ...rest, fileId: url };
	}
	return { ...settings, selectedFiles };
}

/**
 * These chosen files, each one that was not among the `stored` ones with who
 * added it (`adder`; null for the pipeline's owner), the others with what was
 * stored of that.
 */
export function withWhoAdded<T extends Record<string, unknown>>(files: T, stored: unknown, adder: string | null): T {
	const before = new Map(chosenFiles({ selectedFiles: stored }).map(([, file]) => [text(file.fileId), text(file.addedBy)]));
	let changed = false;
	const out: Record<string, unknown> = { ...files };
	for (const [key, { addedBy: sent, ...file }] of chosenFiles({ selectedFiles: files })) {
		const by = before.get(text(file.fileId)) ?? adder ?? "";
		if (by === (sent ?? "")) continue;
		out[key] = by ? { ...file, addedBy: by } : file;
		changed = true;
	}
	return changed ? (out as T) : files;
}

/** `nextSettings` as `userId` may save them on a pipeline of `ownerId`, for a save nobody is there to answer. */
export async function withOwnFileNames<T>(
	supabase: SupabaseClient,
	opts: { userId: string; ownerId: string; prevSettings: unknown; nextSettings: T },
): Promise<T> {
	const settings = selectionByAddress(opts.nextSettings, await foreignFileIds(supabase, opts));
	const files = (settings as { selectedFiles?: unknown } | null | undefined)?.selectedFiles;
	if (!files || typeof files !== "object") return settings;
	const marked = withWhoAdded(
		files as Record<string, unknown>,
		(opts.prevSettings as { selectedFiles?: unknown } | null | undefined)?.selectedFiles,
		opts.userId === opts.ownerId ? null : opts.userId,
	);
	return marked === files ? settings : { ...settings, selectedFiles: marked };
}

/** Pipelines read at once: each brings its whole settings. */
const PIPELINES_PER_READ = 50;

/**
 * Before somebody is put on these pipelines: files on them that are somebody
 * else's, as far as the pipeline's owner goes, are chosen by their address from
 * then on. One was chosen before anybody was on record for it, or before a save
 * was asked, and the person about to be added can be the one it belongs to,
 * who has not been asked anything. Throws when it cannot be read or saved: the
 * person is not added then.
 */
export async function closeForeignNames(supabase: SupabaseClient, pipelineIds: readonly string[]): Promise<void> {
	const ids = [...new Set(pipelineIds.filter(Boolean))];
	for (let i = 0; i < ids.length; i += PIPELINES_PER_READ) {
		const { data, error } = await supabase.from("pipeline_configs").select(PIPELINE_COLUMNS).in("id", ids.slice(i, i + PIPELINES_PER_READ));
		if (error) throw new Error(`pipeline_configs: ${error.message}`);
		const byOwner = new Map<string, StoredPipeline[]>();
		for (const row of (data ?? []) as unknown as StoredPipeline[]) byOwner.set(row.user_id, [...(byOwner.get(row.user_id) ?? []), row]);
		for (const [ownerId, pipelines] of byOwner) {
			const foreign = await othersAmong(supabase, ownerId, namesOf(pipelines.flatMap((row) => chosenFiles(row.generation_settings))));
			for (const row of pipelines) await rewriteSettings(supabase, row, (stored) => selectionByAddress(stored.generation_settings, foreign));
		}
	}
}
