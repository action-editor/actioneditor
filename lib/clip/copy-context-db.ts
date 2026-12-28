/**
 * Server loader for lib/clip/copy-context.ts: reads the pipeline and the
 * source transcript over the clip's span.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizeBulkGenerate } from "@/lib/bulk-generate/types";
import { listReadableTranscriptFileIds } from "@/lib/media/access";
import {
	type ClipRules,
	type ClipSpanRef,
	clipIdeaForQueueItem,
	clipSpanForQueueItem,
	groupForQueueItem,
	pipelineRulesFromSettings,
	type QueueClipIdea,
} from "@/lib/clip/copy-context";
import { isStaleNoSpeechTranscript } from "@/lib/transcript/no-speech";
import { loadPipelineSourceKit } from "@/lib/source/project-kit-db";
import { transcriptSpanText } from "@/lib/social/copy-text";
import { fileTranscriptRow } from "@/lib/transcript/file";

type Kit = Awaited<ReturnType<typeof loadPipelineSourceKit>>;

export interface ClipCopyContext {
	kit: Kit;
	clip: ClipRules;
	idea: QueueClipIdea | null;
	span: ClipSpanRef | null;
}

/**
 * Everything the copy for one queue item follows. `kit` can be passed when the
 * caller already loaded it.
 */
export async function loadClipCopyContext(
	supabase: SupabaseClient,
	item: Record<string, unknown>,
	kitIn?: Kit,
): Promise<ClipCopyContext> {
	const social = (item.social_meta && typeof item.social_meta === "object" ? item.social_meta : {}) as Record<string, unknown>;
	const pipelineId = String(item.pipeline_id ?? "");
	const kit = kitIn !== undefined ? kitIn : pipelineId ? await loadPipelineSourceKit(supabase, pipelineId) : null;
	const gs = kit?.generationSettings ?? {};
	const bulk = normalizeBulkGenerate(gs.bulkGenerate as never);
	const group = groupForQueueItem(social, bulk.groups as never);
	const idea = clipIdeaForQueueItem(social, group);
	const span = clipSpanForQueueItem(social, idea, item.source_spans);
	const clip: ClipRules = { rules: pipelineRulesFromSettings(gs) };
	return { kit, clip, idea, span };
}

/**
 * Says of each of these spans whether this account may see the words of its
 * file. A span is what was saved with the clip, and that can be any file's id.
 */
export async function readableSpans(
	supabase: SupabaseClient,
	userId: string,
	spans: ReadonlyArray<Pick<ClipSpanRef, "provider" | "providerFileId">>,
): Promise<(span: Pick<ClipSpanRef, "provider" | "providerFileId">) => boolean> {
	const byProvider = new Map<string, Set<string>>();
	for (const span of spans) byProvider.set(span.provider, (byProvider.get(span.provider) ?? new Set<string>()).add(span.providerFileId));
	const readable = new Map(
		await Promise.all(
			[...byProvider].map(async ([provider, ids]) => [provider, await listReadableTranscriptFileIds(supabase, userId, provider, [...ids])] as const),
		),
	);
	return (span) => readable.get(span.provider)?.has(span.providerFileId) === true;
}

/** The source transcript between the span's times, or "". */
export async function loadSpanTranscript(supabase: SupabaseClient, span: ClipSpanRef | null): Promise<string> {
	if (!span) return "";
	const words = (json: unknown): Array<{ text?: unknown; start?: unknown; end?: unknown }> => {
		// "You" saved over music before the no-speech guard grounds nothing.
		if (isStaleNoSpeechTranscript(json)) return [];
		const w = (json as { words?: unknown } | null)?.words;
		return Array.isArray(w) ? (w as Array<{ text?: unknown; start?: unknown; end?: unknown }>) : [];
	};
	const { data } = await fileTranscriptRow(supabase, { provider: span.provider, fileId: span.providerFileId }, "transcript_json");
	return transcriptSpanText(words(data?.transcript_json), span.fromSec, span.toSec);
}

/**
 * Rules for saving an item's text, without the copy context. Never throws; no
 * pipeline means no rules. Posting takes them from the settings it must have
 * (lib/posting/pipeline-settings.ts loadPublishSettings), so a save that could
 * not read them is put right there.
 */
export async function loadRulesForQueueItem(
	supabase: SupabaseClient,
	item: Record<string, unknown>,
): Promise<ClipRules["rules"]> {
	try {
		const ctx = await loadClipCopyContext(supabase, item);
		return ctx.clip.rules;
	} catch (err) {
		console.warn("[required-text] could not load rules for queue item", item.id, err);
		return [];
	}
}
