import type { SupabaseClient } from "@supabase/supabase-js";
import { insertAvatarClip } from "./clips";
import { parsePipelineAvatars } from "./types";
import { evaluateAvatarUniqueness, type AvatarPostLedgerRow } from "./uniqueness";

export async function loadAvatarLedger(
	supabase: SupabaseClient,
	avatarIds: string[],
): Promise<AvatarPostLedgerRow[]> {
	if (avatarIds.length === 0) return [];
	const { data: clips } = await supabase
		.from("avatar_clips")
		.select("id, url, posts:avatar_content_posts(social_connection_id)")
		.in("avatar_id", avatarIds);
	const rows: AvatarPostLedgerRow[] = [];
	for (const clip of clips ?? []) {
		const posts = Array.isArray(clip.posts) ? clip.posts : [];
		for (const p of posts) {
			rows.push({
				clipUrl: String(clip.url ?? ""),
				socialConnectionId: String(p.social_connection_id ?? ""),
			});
		}
	}
	return rows;
}

export async function assertPipelineAvatarUniqueness(opts: {
	supabase: SupabaseClient;
	pipelineId: string | null | undefined;
	outputUrl: string;
	accountIds: string[];
}): Promise<void> {
	if (!opts.pipelineId || !opts.outputUrl || opts.accountIds.length === 0) return;
	const { data: pipeline } = await opts.supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", opts.pipelineId)
		.maybeSingle();
	const settings = parsePipelineAvatars(
		(pipeline?.generation_settings as Record<string, unknown> | undefined)?.avatars,
	);
	if (settings.uniqueness === "off" || settings.avatarIds.length === 0) return;

	const ledger = await loadAvatarLedger(opts.supabase, settings.avatarIds);
	for (const dest of opts.accountIds) {
		const decision = evaluateAvatarUniqueness({
			uniqueness: settings.uniqueness,
			outputUrl: opts.outputUrl,
			destinationConnectionId: dest,
			ledger,
		});
		if (!decision.ok) {
			const err = new Error(decision.reason);
			(err as Error & { status: number }).status = 409;
			throw err;
		}
	}
}

export async function recordAvatarQueuePosts(opts: {
	supabase: SupabaseClient;
	pipelineId: string | null | undefined;
	queueId: string;
	outputUrl: string;
	sourceUrl?: string | null;
	accountIds: string[];
	okAccountIds: string[];
}): Promise<void> {
	if (!opts.pipelineId || !opts.outputUrl || opts.okAccountIds.length === 0) return;
	const { data: pipeline } = await opts.supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", opts.pipelineId)
		.maybeSingle();
	const settings = parsePipelineAvatars(
		(pipeline?.generation_settings as Record<string, unknown> | undefined)?.avatars,
	);
	if (settings.avatarIds.length === 0) return;

	const { data: knownClips } = await opts.supabase
		.from("avatar_clips")
		.select("id, url, avatar_id, kind")
		.in("avatar_id", settings.avatarIds);

	for (const avatarId of settings.avatarIds) {
		const existing = (knownClips ?? []).find(
			(c) => c.avatar_id === avatarId && c.url === opts.outputUrl,
		);
		let clipId = existing?.id as string | undefined;
		const sourceUrl = opts.sourceUrl?.trim() || "";
		const usedClipIds = (knownClips ?? [])
			.filter(
				(c) =>
					c.avatar_id === avatarId &&
					c.kind === "source" &&
					sourceUrl &&
					c.url === sourceUrl,
			)
			.map((c) => c.id as string);
		if (!clipId) {
			const inserted = await insertAvatarClip(opts.supabase, {
				avatarId,
				kind: "output",
				url: opts.outputUrl,
				origin: "generated",
				usedClipIds,
			}).catch(() => null);
			clipId = typeof inserted?.id === "string" ? inserted.id : undefined;
		}
		if (!clipId) continue;
		for (const socialConnectionId of opts.okAccountIds) {
			await opts.supabase.from("avatar_content_posts").upsert(
				{
					clip_id: clipId,
					social_connection_id: socialConnectionId,
					pipeline_id: opts.pipelineId,
					pipeline_queue_id: opts.queueId,
					source: "queue",
					posted_at: new Date().toISOString(),
				},
				{ onConflict: "clip_id,social_connection_id" },
			);
		}
	}
}
