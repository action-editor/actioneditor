"use client";

/**
 * Shared pipeline-queue data hooks for the in-editor panels (review rail,
 * schedule panel).
 */

import { useState, useEffect, useCallback, useRef } from "react";
import { keepStills } from "@/lib/clip/still";
import { useVisiblePoll } from "@/lib/hooks/use-visible-poll";
import { onPostsChanged } from "@/lib/pipeline/posts-changed";
import { useInternalUserId, usePagePresence } from "./use-page-presence";

/** How often an open queue list re-reads its rows. Two or three lists are open per pipeline. */
const QUEUE_POLL_MS = 60_000;

/* ------------------------------------------------------------------ */
/*  Types                                                             */
/* ------------------------------------------------------------------ */

export interface SocialConnection {
	id: string;
	platform: string;
	display_name: string | null;
	avatar_url: string | null;
	account_type: string | null;
	/** The service that posts for it (HighLevel, Upload-Post). */
	source?: string;
	/** False when it cannot be posted to here; the list leaves those out. */
	can_post?: boolean;
	/** False when someone else shared it with you. */
	is_owner?: boolean;
	/** False: its service only posts now (the publisher's `scheduling.supported`), so no later time can be set. */
	can_schedule?: boolean;
}

/**
 * One list whatever service holds an account, the person's own and those
 * shared with them (owner, 2026-12-01). An account that cannot post here (a
 * service this site lacks, our shared HighLevel location once that ended) is
 * left out, so it cannot be picked for a post that would fail.
 */
export function postableAccounts(list: readonly SocialConnection[]): SocialConnection[] {
	return list.filter((a) => a.can_post !== false);
}

/** An account's name with the service that posts for it, so two services' accounts can be told apart. */
export function accountLabel(a: Pick<SocialConnection, "display_name" | "platform" | "source">, fallback?: string): string {
	const name = a.display_name || fallback || a.platform;
	return a.source ? `${name} · ${a.source}` : name;
}

export interface PipelineQueueItem {
	id: string;
	user_id: string;
	status: string;
	source_video_url: string;
	source_video_name: string | null;
	start_sec: number;
	end_sec: number;
	clip_title: string | null;
	clip_score: number | null;
	clip_reason: string | null;
	suggested_platform: string;
	trimmed_video_url: string | null;
	/** A still of that video (lib/clip/still.ts). */
	still_url?: string | null;
	template_id: string | null;
	social_meta: Record<string, unknown>;
	selected_account_ids: string[];
	scheduled_for: string | null;
	/** The last queue_qc_render verdict (lib/pipeline/queue-qc.ts QueueQcRecord), null until one ran. */
	qc?: Record<string, unknown> | null;
	queue_position: number | null;
	post_result: Record<string, unknown> | null;
	error: string | null;
	created_at: string;
	updated_at: string;
	/** Post-engagement metrics stored on the clip. */
	engagement_likes?: number | null;
	engagement_comments?: number | null;
	engagement_shares?: number | null;
	engagement_views?: number | null;
	/** Approximate account-level impressions (supplementary, not per-post). */
	engagement_views_approx?: number | null;
	preview_link?: string | null;
	engagement_synced_at?: string | null;
}

/** A past (posted) clip. */
export type PostedPipelineItem = PipelineQueueItem;

/**
 * Fetch past/posted clips (status 'posted' or scheduled with a past time) with
 * engagement for the Schedule panel's history views.
 * `enabled` is false where there is no signed-in account to read (a guest).
 */
export function usePostedItems(enabled: boolean, pipelineId?: string) {
	const [items, setItems] = useState<PostedPipelineItem[]>([]);
	const [loading, setLoading] = useState(false);
	const fetchRef = useRef(0);

	const refresh = useCallback(() => {
		if (!enabled) return;
		const gen = ++fetchRef.current;
		setLoading(true);
		const params = new URLSearchParams();
		if (pipelineId) params.set("pipelineId", pipelineId);
		fetch(`/api/pipeline-queue/posted?${params}`, { credentials: "same-origin" })
			.then((r) => r.json())
			.then((d) => {
				if (gen === fetchRef.current) setItems(d.items ?? []);
			})
			.catch(() => {})
			.finally(() => {
				if (gen === fetchRef.current) setLoading(false);
			});
	}, [enabled, pipelineId]);

	useEffect(() => { refresh(); }, [refresh]);

	return { items, loading, refresh };
}

/* ------------------------------------------------------------------ */
/*  Hooks / helpers                                                   */
/* ------------------------------------------------------------------ */

/**
 * Append ?pipelineId=... to the social-connections URL so the API returns the
 * pipeline OWNER's accounts (what actually posts) instead of the caller's. For
 * a pipeline you own this is identical to your own accounts.
 */
export function pipelineScopedUrl(url?: string, pipelineId?: string): string | undefined {
	if (!url || !pipelineId) return url;
	const sep = url.includes("?") ? "&" : "?";
	return `${url}${sep}pipelineId=${encodeURIComponent(pipelineId)}`;
}

export function useSocialAccounts(url?: string) {
	const [accounts, setAccounts] = useState<SocialConnection[]>([]);
	const [loading, setLoading] = useState(false);

	useEffect(() => {
		if (!url) return;
		setLoading(true);
		fetch(url)
			.then((r) => r.json())
			.then((d) => setAccounts(postableAccounts(d.connections ?? [])))
			.catch(() => {})
			.finally(() => setLoading(false));
	}, [url]);

	return { accounts, loading };
}

/**
 * The caller's queue rows (or a shared pipeline's, with pipelineId). `enabled`
 * is false where there is no signed-in account to read (a guest).
 */
export function usePipelineQueue(enabled: boolean, statusFilter?: string, pipelineId?: string) {
	const [items, setItems] = useState<PipelineQueueItem[]>([]);
	const [loading, setLoading] = useState(false);
	const fetchRef = useRef(0);

	const refresh = useCallback(() => {
		if (!enabled) return;
		const gen = ++fetchRef.current;
		setLoading(true);
		const params = new URLSearchParams();
		if (statusFilter) params.set("status", statusFilter);
		if (pipelineId) params.set("pipelineId", pipelineId);
		fetch(`/api/pipeline-queue?${params}`, { credentials: "same-origin" })
			.then((r) => r.json())
			.then((d) => {
				if (gen === fetchRef.current) setItems(d.items ?? []);
			})
			.catch(() => {})
			.finally(() => {
				if (gen === fetchRef.current) setLoading(false);
			});
	}, [enabled, statusFilter, pipelineId]);

	useEffect(() => { refresh(); }, [refresh]);
	// At once when a post is approved, sent, given a time or deleted in this page.
	useEffect(() => onPostsChanged(refresh), [refresh]);

	const userId = useInternalUserId();
	usePagePresence({ userId });
	// Stills are kept with the videos, in their owner's storage.
	useEffect(() => keepStills(items.filter((item) => item.user_id === userId)), [items, userId]);

	// Rows change elsewhere too (another device claims or finishes a clip, a
	// teammate reviews one, a machine renders one): re-read while on screen.
	useVisiblePoll(refresh, QUEUE_POLL_MS, enabled);

	const updateItem = useCallback(async (
		id: string,
		updates: Record<string, unknown>,
	): Promise<{ ok: boolean; error?: string; postedImmediately?: boolean; requiredTextNote?: string }> => {
		const res = await fetch("/api/pipeline-queue", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			credentials: "same-origin",
			body: JSON.stringify({ id, ...updates }),
		});
		const body = await res.json().catch(() => null);
		if (!res.ok) {
			return { ok: false, error: body?.error || "Could not update this clip." };
		}
		refresh();
		// Set when the save was missing required text and the server put it back.
		const requiredTextNote = typeof body?.requiredTextNote === "string" ? body.requiredTextNote : undefined;
		const note = requiredTextNote ? { requiredTextNote } : {};
		if (body?.ghlSync && body.ghlSync.ok === false) {
			return {
				ok: true,
				error: body.ghlSync.error || "HighLevel did not accept this schedule.",
				postedImmediately: body.ghlSync.postedImmediately,
				...note,
			};
		}
		if (body?.ghlSync?.postedImmediately) {
			return { ok: true, postedImmediately: true, ...note };
		}
		return { ok: true, ...note };
	}, [refresh]);

	const deleteItem = useCallback(async (id: string) => {
		const res = await fetch(`/api/pipeline-queue?id=${encodeURIComponent(id)}`, {
			method: "DELETE",
			credentials: "same-origin",
		});
		if (res.ok) refresh();
		return res.ok;
	}, [refresh]);

	return { items, loading, refresh, updateItem, deleteItem };
}
