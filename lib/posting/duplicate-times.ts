/**
 * The same video never goes out twice at one time on one platform (owner,
 * 2026-12-25). It may take different times, and it may go to different
 * platforms at the same time.
 *
 * Within a pipeline a time holds one post (uq_pipeline_queue_scheduled_slot).
 * These cover the rest: a copy of the clip in another pipeline of the owner.
 * "The same video" is the same rendered file, which a duplicated clip keeps.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { getNextAvailableSlots, type PostingRules } from "./schedule-utils";

export interface DuplicateClip {
	id: string;
	trimmed_video_url?: string | null;
	selected_account_ids?: string[] | null;
}

type OtherPost = DuplicateClip & { scheduled_for?: string | null; updated_at?: string | null };

/** Which of `others` put the clip's video on a platform the clip goes to. */
async function sharingPlatform<T extends DuplicateClip>(
	supabase: SupabaseClient,
	clips: DuplicateClip[],
	others: T[],
): Promise<Map<string, T[]>> {
	const out = new Map<string, T[]>();
	const pairs = clips.map((clip) => ({
		clip,
		copies: clip.trimmed_video_url
			? others.filter((o) => o.id !== clip.id && o.trimmed_video_url === clip.trimmed_video_url)
			: [],
	}));
	const accountIds = new Set(
		pairs.filter((p) => p.copies.length).flatMap((p) => [p.clip, ...p.copies].flatMap((c) => c.selected_account_ids ?? [])),
	);
	if (accountIds.size === 0) return out;
	const { data, error } = await supabase
		.from("user_social_connections")
		.select("id, platform")
		.in("id", [...accountIds]);
	if (error) throw new Error(error.message);
	const platformOf = new Map((data ?? []).map((a) => [String(a.id), String(a.platform ?? "").toLowerCase()]));
	const platforms = (c: DuplicateClip) => new Set((c.selected_account_ids ?? []).map((id) => platformOf.get(id) || id));
	for (const { clip, copies } of pairs) {
		const mine = platforms(clip);
		const same = copies.filter((o) => [...platforms(o)].some((p) => mine.has(p)));
		if (same.length) out.set(clip.id, same);
	}
	return out;
}

/** Per clip, the times its own video already goes out on a platform it goes to. */
export async function loadDuplicateTimes(
	supabase: SupabaseClient,
	ownerUserId: string,
	clips: DuplicateClip[],
): Promise<Map<string, string[]>> {
	if (!clips.some((c) => c.trimmed_video_url)) return new Map();
	const { data, error } = await supabase
		.from("pipeline_queue")
		.select("id, trimmed_video_url, selected_account_ids, scheduled_for")
		.eq("user_id", ownerUserId)
		.in("status", ["scheduled", "posting"])
		.not("scheduled_for", "is", null);
	if (error) throw new Error(error.message);
	const shared = await sharingPlatform(supabase, clips, (data ?? []) as OtherPost[]);
	return new Map([...shared].map(([id, posts]) => [id, posts.flatMap((p) => (p.scheduled_for ? [p.scheduled_for] : []))]));
}

/** The next free time for each clip, in order; null when there is none left. */
export function slotsForClips(
	rules: PostingRules,
	taken: Array<Date | string>,
	clipIds: string[],
	duplicateTimes: ReadonlyMap<string, string[]>,
): Array<Date | null> {
	const used = [...taken];
	return clipIds.map((id) => {
		const slot = getNextAvailableSlots(rules, [...used, ...(duplicateTimes.get(id) ?? [])], 1)[0] ?? null;
		if (slot) used.push(slot);
		return slot;
	});
}

/** Whether the same video went, or goes, to one of the clip's platforms within an hour of `at`. */
export async function duplicateNear(
	supabase: SupabaseClient,
	ownerUserId: string,
	clip: DuplicateClip,
	at: number,
	windowMs = 60 * 60_000,
): Promise<boolean> {
	if (!clip.trimmed_video_url) return false;
	const { data, error } = await supabase
		.from("pipeline_queue")
		.select("id, trimmed_video_url, selected_account_ids, scheduled_for, updated_at")
		.eq("user_id", ownerUserId)
		.eq("trimmed_video_url", clip.trimmed_video_url)
		.in("status", ["scheduled", "posting", "posted"]);
	if (error) throw new Error(error.message);
	const near = ((data ?? []) as OtherPost[]).filter(
		(p) => Math.abs(Date.parse(p.scheduled_for ?? p.updated_at ?? "") - at) < windowMs,
	);
	return (await sharingPlatform(supabase, [clip], near)).size > 0;
}
