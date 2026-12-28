"use client";

/**
 * upcoming-list.tsx — what will run, under what is running in the bottom bar.
 *
 * Grouped by day, then by time, in the viewer's timezone: scheduled posts
 * (change time, accounts and copy, post now, unschedule) and the Auto
 * generation / Auto post wakes projected from each pipeline's settings (skip
 * one, or undo the skip), and Run later tool calls (scheduled-call-row.tsx).
 * Each can be paused: a post keeps the time it was due and waits under Paused
 * (lib/pipeline/queue-pause.ts), a pipeline's Auto generation or Auto post is
 * held as a whole (POST /api/upcoming/pause), and a wake row's Settings opens
 * the pipeline's settings where its schedule lives. A post can be deleted
 * (asked twice), and the posts waiting for a time are dragged, or moved up and
 * down, into the order they take the next free times
 * (lib/pipeline/waiting-order.ts). Data from GET /api/upcoming.
 */

import { writeCopy } from "@/lib/posting/copy";
import { type DragEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CalendarClock, GripVertical, Loader2, Pause, Send, Sparkles } from "lucide-react";
import { useLocale, useTranslations } from "use-intl";
import { useWorkLabels } from "@/lib/i18n/use-work-labels";
import ReviewCard from "./media/components/review-card";
import { accountLabel, type PipelineQueueItem, useSocialAccounts } from "./media/components/pipeline-queue-hooks";
import { canScheduleFlag } from "@/lib/posting/can-schedule";
import { POST_STILL_LIVE } from "@/lib/posting/held-post";
import {
	fetchReviewPipelineSettings,
	NO_PIPELINE_SETTINGS,
	queueItemToEditablePost,
	type ReviewQueueItem,
} from "@/lib/clip/review-actions";
import { fitOutcome } from "@/lib/pipeline/fit-outcome";
import { queuePauseOf } from "@/lib/pipeline/queue-pause";
import { moveBefore, moveBy } from "@/lib/pipeline/waiting-order";
import { ScheduledCallRow, type ScheduledCallView } from "./scheduled-call-row";
import { LinkedText } from "@/components/linked-text";

/** The caller's role on the row's pipeline: an editor cannot Post now, a viewer changes nothing. */
export type UpcomingRole = "owner" | "editor" | "viewer";

export type UpcomingPost = PipelineQueueItem & {
	pipeline_id: string | null;
	pipelineName: string | null;
	role?: UpcomingRole;
};

export interface UpcomingWakeRow {
	pipelineId: string;
	pipelineName: string;
	kind: "generate" | "post";
	reason: "auto_generation" | "before_post" | "auto_post" | string;
	at: string;
	skipped: boolean;
	role?: UpcomingRole;
}

/** A pipeline's Auto generation or Auto post that is paused as a whole. */
export interface UpcomingPausedAuto {
	pipelineId: string;
	pipelineName: string;
	kind: "generate" | "post";
	role?: UpcomingRole;
}

export interface UpcomingData {
	posts: UpcomingPost[];
	wakes: UpcomingWakeRow[];
	calls: ScheduledCallView[];
	/** Approved posts with no time yet, in queue order; a paused one carries social_meta.paused. */
	waiting: Array<UpcomingPost & { hasPostingTimes?: boolean }>;
	pausedAuto: UpcomingPausedAuto[];
}

/**
 * Ask the editor to open a pipeline's settings where a schedule lives: Auto
 * generation on Generate, Auto post under Publish → Publish settings. False
 * when no editor on this page took it (EditorInterface listens).
 */
export function openPipelineSchedule(pipelineId: string, kind: "generate" | "post"): boolean {
	const event = new CustomEvent("ae:open-pipeline-settings", {
		cancelable: true,
		detail:
			kind === "post"
				? { pipelineId, tab: "publish", publishPanel: "settings" }
				: { pipelineId, tab: "generate" },
	});
	window.dispatchEvent(event);
	return event.defaultPrevented;
}

type Entry =
	| { type: "post"; at: Date; post: UpcomingPost }
	| { type: "wake"; at: Date; wake: UpcomingWakeRow }
	| { type: "call"; at: Date; call: ScheduledCallView };

const OPEN_POLL_MS = 60_000;
/** The same name RunLater.tsx dispatches. */
export const UPCOMING_CHANGED_EVENT = "ae:upcoming-changed";
const CLOSED_POLL_MS = 5 * 60_000;

/** Fetch /api/upcoming now and then: every minute while the bar is open, every five otherwise. */
export function useUpcoming(open: boolean, enabled = true) {
	const [data, setData] = useState<UpcomingData | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const gen = useRef(0);
	const t = useTranslations("pipelinePublish.upcoming");

	const refresh = useCallback(async () => {
		if (!enabled) return;
		const mine = ++gen.current;
		setLoading(true);
		try {
			const res = await fetch("/api/upcoming?days=7", { credentials: "same-origin" });
			const body = await res.json().catch(() => null);
			if (mine !== gen.current) return;
			if (!res.ok) {
				// Signed out or no account: show nothing rather than an error.
				if (res.status === 401) setData(null);
				else setError(body?.error || t("loadFailed"));
				return;
			}
			setError(null);
			setData({
				posts: body?.posts ?? [],
				wakes: body?.wakes ?? [],
				calls: body?.calls ?? [],
				waiting: body?.waiting ?? [],
				pausedAuto: body?.pausedAuto ?? [],
			});
		} catch {
			if (mine === gen.current) setError(t("loadFailed"));
		} finally {
			if (mine === gen.current) setLoading(false);
		}
	}, [enabled, t]);

	useEffect(() => {
		if (!enabled) return;
		void refresh();
		const timer = setInterval(() => void refresh(), open ? OPEN_POLL_MS : CLOSED_POLL_MS);
		// A Run later control scheduled something (packages/actioneditor-editor/editor/RunLater.tsx).
		const onChanged = () => void refresh();
		window.addEventListener(UPCOMING_CHANGED_EVENT, onChanged);
		return () => {
			clearInterval(timer);
			window.removeEventListener(UPCOMING_CHANGED_EVENT, onChanged);
		};
	}, [open, enabled, refresh]);

	return { data, loading, error, refresh };
}

function entriesOf(data: UpcomingData | null): Entry[] {
	if (!data) return [];
	const out: Entry[] = [];
	for (const post of data.posts) {
		if (post.scheduled_for) out.push({ type: "post", at: new Date(post.scheduled_for), post });
	}
	for (const wake of data.wakes) out.push({ type: "wake", at: new Date(wake.at), wake });
	for (const call of data.calls ?? []) out.push({ type: "call", at: new Date(call.scheduledFor), call });
	return out
		.filter((e) => Number.isFinite(e.at.getTime()))
		.sort((a, b) => a.at.getTime() - b.at.getTime());
}

function localDayKey(d: Date): string {
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** "today", "tomorrow" or null for a later day (then the date is shown). */
function relativeDay(d: Date, now: Date): "today" | "tomorrow" | null {
	const key = localDayKey(d);
	if (key === localDayKey(now)) return "today";
	const tomorrow = new Date(now);
	tomorrow.setDate(now.getDate() + 1);
	if (key === localDayKey(tomorrow)) return "tomorrow";
	return null;
}

/** Day heading in the viewer's language; `words` names today and tomorrow. */
function dayLabel(
	d: Date,
	now: Date,
	locale?: string,
	words: { today: string; tomorrow: string } = { today: "Today", tomorrow: "Tomorrow" },
): string {
	const rel = relativeDay(d, now);
	if (rel) return words[rel];
	return d.toLocaleDateString(locale, { weekday: "short", day: "numeric", month: "short" });
}

function timeLabel(d: Date, locale?: string): string {
	return d.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
}

/** `datetime-local` value for a Date, in the viewer's timezone. */
function toLocalInput(d: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Wake reasons with their own label (keys under upcoming.wake.*). */
const WAKE_REASONS = new Set(["auto_generation", "before_post", "auto_post"]);

/** The next thing coming up, or null when nothing is. */
function nextUpcomingEntry(data: UpcomingData | null, now: Date): Entry | null {
	return (
		entriesOf(data).find(
			(e) =>
				e.at.getTime() > now.getTime() &&
				!(e.type === "wake" && e.wake.skipped) &&
				!(e.type === "call" && e.call.status !== "scheduled"),
		) ?? null
	);
}

/** "next: 3:00 PM post" for the bar's subtitle, or null when nothing is coming. English; the bar uses useNextUpcomingSubtitle. */
export function nextUpcomingSubtitle(data: UpcomingData | null, now = new Date()): string | null {
	const next = nextUpcomingEntry(data, now);
	if (!next) return null;
	const what =
		next.type === "post"
			? "post"
			: next.type === "call"
				? next.call.label.toLowerCase()
				: next.wake.kind === "post"
					? "auto post"
					: "auto generation";
	const day = dayLabel(next.at, now);
	return `Next: ${day === "Today" ? "" : `${day} `}${timeLabel(next.at)} ${what}`;
}

/** nextUpcomingSubtitle in the viewer's language. */
export function useNextUpcomingSubtitle(data: UpcomingData | null): string | null {
	const t = useTranslations("pipelinePublish.upcoming");
	const labels = useWorkLabels();
	const locale = useLocale();
	const now = new Date();
	const next = nextUpcomingEntry(data, now);
	if (!next) return null;
	const time = timeLabel(next.at, locale);
	const rel = relativeDay(next.at, now);
	const when =
		rel === "today"
			? time
			: rel === "tomorrow"
				? t("nextTomorrow", { time })
				: t("nextOnDay", { day: dayLabel(next.at, now, locale), time });
	if (next.type === "call") return t("nextCall", { when, label: labels.tool(next.call.tool, next.call.label) });
	if (next.type === "post") return t("nextPost", { when });
	return next.wake.kind === "post" ? t("nextAutoPost", { when }) : t("nextAutoGeneration", { when });
}

export function UpcomingList({
	data,
	loading,
	error,
	refresh,
	onEditingChange,
}: {
	data: UpcomingData | null;
	loading: boolean;
	error: string | null;
	refresh: () => Promise<void> | void;
	/** True while a post's accounts and copy are open, so the bar can widen. */
	onEditingChange?: (editing: boolean) => void;
}) {
	const t = useTranslations("pipelinePublish.upcoming");
	const locale = useLocale();
	const entries = useMemo(() => entriesOf(data), [data]);
	const [notice, setNotice] = useState<{ text: string; tone: "error" | "info" } | null>(null);
	const [busyId, setBusyId] = useState<string | null>(null);
	const [timeFor, setTimeFor] = useState<{ id: string; value: string } | null>(null);
	const [editingId, setEditingId] = useState<string | null>(null);
	const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
	/** The post whose delete was refused because the service named still has it. */
	const [deleteHeld, setDeleteHeld] = useState<{ id: string; text: string } | null>(null);
	/** The waiting post being dragged, and the row it is over. */
	const [drag, setDrag] = useState<{ id: string; pipelineId: string; overId: string | null } | null>(null);
	/** The settings of the pipeline of the post being edited. */
	const [pipelineSettings, setPipelineSettings] = useState(NO_PIPELINE_SETTINGS);
	/** The post whose card was opened last: an answer that was asked for an earlier one is not shown on it. */
	const openedId = useRef<string | null>(null);
	const { accounts } = useSocialAccounts("/api/social-connections");
	const reviewAccounts = useMemo(
		() =>
			accounts.map((a) => ({
				id: a.id,
				name: accountLabel(a, t("platformAccount", { platform: a.platform })),
				platform: a.platform,
				canSchedule: canScheduleFlag(a),
			})),
		[accounts, t],
	);
	const accountName = useMemo(() => {
		const m = new Map<string, string>();
		for (const a of reviewAccounts) m.set(a.id, a.name);
		return m;
	}, [reviewAccounts]);

	useEffect(() => {
		onEditingChange?.(editingId !== null);
	}, [editingId, onEditingChange]);
	useEffect(() => () => onEditingChange?.(false), [onEditingChange]);

	const patchPost = async (
		id: string,
		updates: Record<string, unknown>,
		done?: string,
		onNeedsTime?: () => void,
	) => {
		setBusyId(id);
		try {
			const res = await fetch("/api/pipeline-queue", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				credentials: "same-origin",
				body: JSON.stringify({ id, ...updates }),
			});
			const body = await res.json().catch(() => null);
			if (!res.ok) {
				setNotice({ text: body?.error || t("updateFailed"), tone: "error" });
				if (body?.needsTime) onNeedsTime?.();
			} else if (body?.ghlSync?.ok === false)
				setNotice({ text: body.ghlSync.error || t("highLevelRejected"), tone: "error" });
			else if (body?.ghlSync?.postedImmediately)
				setNotice({ text: t("postedImmediately"), tone: "info" });
			else setNotice(done ? { text: done, tone: "info" } : null);
			return res.ok;
		} catch {
			setNotice({ text: t("updateFailed"), tone: "error" });
			return false;
		} finally {
			setBusyId(null);
			await refresh();
		}
	};

	const postNow = async (id: string) => {
		setBusyId(id);
		try {
			const res = await fetch("/api/pipeline-queue/post", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				credentials: "same-origin",
				body: JSON.stringify({ id }),
			});
			const body = await res.json().catch(() => null);
			setNotice(
				res.ok && body?.ok
					? { text: t("postingNow"), tone: "info" }
					: { text: typeof body?.error === "string" ? body.error : t("postNowFailed"), tone: "error" },
			);
		} catch {
			setNotice({ text: t("postNowFailed"), tone: "error" });
		} finally {
			setBusyId(null);
			await refresh();
		}
	};

	/** `anyway`: also when the post could not be taken back, which the first try says (deleteHeld). */
	const deletePost = async (id: string, anyway = false) => {
		setBusyId(id);
		let held = false;
		try {
			const res = await fetch(`/api/pipeline-queue?id=${encodeURIComponent(id)}${anyway ? "&anyway=1" : ""}`, {
				method: "DELETE",
				credentials: "same-origin",
			});
			const body = await res.json().catch(() => null);
			held = body?.code === POST_STILL_LIVE;
			const why = [t("deleteHeld", { service: body?.heldBy || t("deleteHeldService") }), ...(body?.takenBack ? [t("deleteHeldRest")] : [])];
			setDeleteHeld(held ? { id, text: why.join(" ") } : null);
			setNotice(
				held
					? null
					: res.ok
						? { text: t("postDeleted"), tone: "info" }
						: { text: body?.error || t("deleteFailed"), tone: "error" },
			);
			if (res.ok && editingId === id) setEditingId(null);
		} catch {
			setNotice({ text: t("deleteFailed"), tone: "error" });
		} finally {
			setBusyId(null);
			if (!held) setConfirmDeleteId(null);
			await refresh();
		}
	};

	/** Save a pipeline's waiting posts in this order; no time is given or moved. */
	const saveWaitingOrder = async (pipelineId: string, orderedIds: string[]) => {
		setBusyId(`order:${pipelineId}`);
		try {
			const res = await fetch("/api/pipeline-queue/reorder", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				credentials: "same-origin",
				body: JSON.stringify({ pipelineId, orderedIds, positionsOnly: true }),
			});
			const body = await res.json().catch(() => null);
			setNotice(res.ok ? null : { text: body?.error || t("orderFailed"), tone: "error" });
		} catch {
			setNotice({ text: t("orderFailed"), tone: "error" });
		} finally {
			setBusyId(null);
			await refresh();
		}
	};

	const setSkip = async (wake: UpcomingWakeRow, skip: boolean) => {
		const id = `${wake.pipelineId}:${wake.kind}:${wake.at}`;
		setBusyId(id);
		try {
			const res = await fetch("/api/upcoming/skip", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				credentials: "same-origin",
				body: JSON.stringify({ pipelineId: wake.pipelineId, kind: wake.kind, at: wake.at, skip }),
			});
			const body = await res.json().catch(() => null);
			setNotice(res.ok ? null : { text: body?.error || t("changeFailed"), tone: "error" });
		} catch {
			setNotice({ text: t("changeFailed"), tone: "error" });
		} finally {
			setBusyId(null);
			await refresh();
		}
	};

	const setAutoPaused = async (pipelineId: string, kind: "generate" | "post", paused: boolean) => {
		const id = `auto:${pipelineId}:${kind}`;
		setBusyId(id);
		try {
			const res = await fetch("/api/upcoming/pause", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				credentials: "same-origin",
				body: JSON.stringify({ pipelineId, kind, paused }),
			});
			const body = await res.json().catch(() => null);
			setNotice(
				res.ok
					? { text: paused ? t(kind === "post" ? "autoPostPaused" : "autoGenerationPaused") : t("resumed"), tone: "info" }
					: { text: body?.error || t("changeFailed"), tone: "error" },
			);
		} catch {
			setNotice({ text: t("changeFailed"), tone: "error" });
		} finally {
			setBusyId(null);
			await refresh();
		}
	};

	const openSettings = (pipelineId: string, kind: "generate" | "post") => {
		if (!openPipelineSchedule(pipelineId, kind)) setNotice({ text: t("settingsNeedEditor"), tone: "info" });
		else setNotice(null);
	};

	const openEdit = async (post: UpcomingPost) => {
		if (editingId === post.id) {
			setEditingId(null);
			return;
		}
		setEditingId(post.id);
		openedId.current = post.id;
		setPipelineSettings(NO_PIPELINE_SETTINGS);
		const settings = await fetchReviewPipelineSettings(post.pipeline_id);
		if (openedId.current === post.id) setPipelineSettings(settings);
	};

	/** `order`, for a post waiting for a time: its place among its pipeline's waiting posts. */
	const renderPost = (
		p: UpcomingPost,
		at: Date | null,
		order?: { pipelineId: string; ids: string[]; index: number },
	) => {
							const editable = queueItemToEditablePost(p as unknown as ReviewQueueItem);
							const names = (p.selected_account_ids ?? []).map((a) => accountName.get(a) ?? t("accountFallback"));
							const posting = p.status === "posting";
							const pause = at ? null : queuePauseOf(p.social_meta);
							const wasDue = pause?.at ? new Date(pause.at) : null;
							const role: UpcomingRole = p.role ?? "owner";
							const busy = busyId === p.id;
							const held = deleteHeld?.id === p.id ? deleteHeld.text : null;
							const ordering = order ? busyId === `order:${order.pipelineId}` : false;
							const dropHere = Boolean(order && drag && drag.pipelineId === order.pipelineId && drag.overId === p.id && drag.id !== p.id);
							return (
								<div
									key={p.id}
									className={`px-3 py-1 text-1 ${dropHere ? "bg-gray-a3" : ""} ${drag?.id === p.id ? "opacity-50" : ""}`}
									data-upcoming-post={p.id}
									{...(order
										? {
												onDragOver: (ev: DragEvent) => {
													if (!drag || drag.pipelineId !== order.pipelineId) return;
													ev.preventDefault();
													if (drag.overId !== p.id) setDrag({ ...drag, overId: p.id });
												},
												onDrop: (ev: DragEvent) => {
													if (!drag || drag.pipelineId !== order.pipelineId) return;
													ev.preventDefault();
													const next = moveBefore(order.ids, drag.id, p.id);
													setDrag(null);
													if (next.join() !== order.ids.join()) void saveWaitingOrder(order.pipelineId, next);
												},
											}
										: {})}
								>
									<div className="flex items-center gap-2">
										{order ? (
											<span className="w-14 shrink-0 flex items-center gap-1 text-gray-11">
												<span
													draggable={!ordering && order.ids.length > 1}
													onDragStart={(ev) => {
														ev.dataTransfer.effectAllowed = "move";
														ev.dataTransfer.setData("text/plain", p.id);
														setDrag({ id: p.id, pipelineId: order.pipelineId, overId: null });
													}}
													onDragEnd={() => setDrag(null)}
													title={t("dragTitle")}
													aria-hidden="true"
													className={order.ids.length > 1 ? "cursor-grab text-gray-9 hover:text-gray-11" : "text-gray-7"}
													data-waiting-grip
												>
													<GripVertical size={12} />
												</span>
												<span className="tabular-nums">{order.index + 1}</span>
											</span>
										) : (
											<span className="w-14 shrink-0 tabular-nums text-gray-11">{at ? timeLabel(at, locale) : "—"}</span>
										)}
										{pause ? (
											<Pause size={12} className="shrink-0 text-gray-10" />
										) : (
											<Send size={12} className="shrink-0 text-gray-11" />
										)}
										<span className="min-w-0 flex-1 truncate text-gray-12" title={editable.title}>
											{t("postTitle", { title: editable.title })}
										</span>
										{posting ? <span className="text-gray-11">{t("posting")}</span> : null}
										{busy || ordering ? <Loader2 size={12} className="animate-spin text-gray-11" /> : null}
									</div>
									<div className="pl-16 text-gray-11 truncate">
										{names.length ? `→ ${names.join(", ")}` : t("noAccount")}
										{p.pipelineName ? ` · ${p.pipelineName}` : ""}
									</div>
									{pause ? (
										<div className="pl-16 text-gray-10" data-post-paused>
											{wasDue
												? t("pausedWasDue", {
														when: `${dayLabel(wasDue, new Date(), locale, { today: t("today"), tomorrow: t("tomorrow") })} ${timeLabel(wasDue, locale)}`,
													})
												: t("pausedNoTime")}
										</div>
									) : null}
									{!posting && role !== "viewer" ? (
										<div className="pl-16 pt-0.5 flex flex-wrap gap-1">
											{pause ? (
												<button
													type="button"
													disabled={busy}
													onClick={() =>
														void patchPost(p.id, { paused: false }, t("resumed"), () =>
															setTimeFor({ id: p.id, value: toLocalInput(new Date(Date.now() + 3_600_000)) }),
														)
													}
													className={button}
													title={t("resumePostTitle")}
												>
													{t("resume")}
												</button>
											) : null}
											<button type="button" disabled={busy} onClick={() => void openEdit(p)} className={button}>
												{editingId === p.id ? t("close") : t("accountsAndCopy")}
											</button>
											<button
												type="button"
												disabled={busy}
												onClick={() =>
													setTimeFor(timeFor?.id === p.id ? null : { id: p.id, value: toLocalInput(at ?? new Date(Date.now() + 3_600_000)) })
												}
												className={button}
											>
												{at ? t("changeTime") : t("pickTime")}
											</button>
											{role === "owner" ? (
												<button type="button" disabled={busy} onClick={() => void postNow(p.id)} className={button}>
													{t("postNow")}
												</button>
											) : null}
											{at ? (
											<>
											<button
												type="button"
												disabled={busy}
												onClick={() => void patchPost(p.id, { paused: true }, t("postPaused"))}
												className={button}
												title={t("pausePostTitle")}
											>
												{t("pause")}
											</button>
											<button
												type="button"
												disabled={busy}
												onClick={() =>
													void patchPost(
														p.id,
														{ status: "approved", scheduled_for: null, autoSchedule: false },
														t("unscheduled"),
													)
												}
												className={button}
											>
												{t("unschedule")}
											</button>
											</>
											) : null}
											{order && order.ids.length > 1 ? (
												<>
													<button
														type="button"
														disabled={busy || ordering || order.index === 0}
														onClick={() => void saveWaitingOrder(order.pipelineId, moveBy(order.ids, p.id, -1))}
														className={button}
														title={t("moveUpTitle")}
													>
														{t("moveUp")}
													</button>
													<button
														type="button"
														disabled={busy || ordering || order.index === order.ids.length - 1}
														onClick={() => void saveWaitingOrder(order.pipelineId, moveBy(order.ids, p.id, 1))}
														className={button}
														title={t("moveDownTitle")}
													>
														{t("moveDown")}
													</button>
												</>
											) : null}
											<button
												type="button"
												disabled={busy}
												onClick={() => {
													setDeleteHeld(null);
													setConfirmDeleteId(confirmDeleteId === p.id ? null : p.id);
												}}
												className={button}
												title={t("deletePostTitle")}
											>
												{t("delete")}
											</button>
										</div>
									) : null}
									{confirmDeleteId === p.id && !posting && role !== "viewer" ? (
										<div className="pl-16 pt-1 flex flex-wrap items-center gap-1" data-confirm-delete>
											<span className="text-gray-11" role={held ? "alert" : undefined}>
												{held ?? (at ? t("deleteAskScheduled") : t("deleteAsk"))}
											</span>
											{held ? (
												<button type="button" disabled={busy} onClick={() => void deletePost(p.id)} className={button}>
													{t("deleteRetry")}
												</button>
											) : null}
											<button
												type="button"
												disabled={busy}
												onClick={() => void deletePost(p.id, Boolean(held))}
												className="rounded border border-red-a7 px-1.5 py-0.5 text-1 text-red-11 hover:bg-red-a3 disabled:opacity-50"
											>
												{held ? t("deleteAnyway") : t("deleteConfirm")}
											</button>
											<button type="button" disabled={busy} onClick={() => setConfirmDeleteId(null)} className={button}>
												{t("keep")}
											</button>
										</div>
									) : null}
									{timeFor?.id === p.id ? (
										<div className="pl-16 pt-1 flex items-center gap-1">
											<input
												type="datetime-local"
												value={timeFor.value}
												onChange={(ev) => setTimeFor({ id: p.id, value: ev.target.value })}
												className="rounded border border-gray-a5 bg-gray-1 px-1 py-0.5 text-1 text-gray-12"
											/>
											<button
												type="button"
												disabled={busy || !timeFor.value}
												onClick={async () => {
													const at = new Date(timeFor.value);
													if (!Number.isFinite(at.getTime())) return;
													const ok = await patchPost(p.id, { status: "scheduled", scheduled_for: at.toISOString() });
													if (ok) setTimeFor(null);
												}}
												className={button}
											>
												{t("save")}
											</button>
										</div>
									) : null}
									{editingId === p.id ? (
										<div className="mt-1">
											<ReviewCard
												post={editable}
												mode="update"
												hideEditVideoLink
												socialAccounts={reviewAccounts}
												initialAccountIds={p.selected_account_ids}
												defaultPublishingProfiles={pipelineSettings.profiles}
												publishSettings={pipelineSettings.publishSettings}
												requiredTextRules={pipelineSettings.requiredTextRules}
												writing={pipelineSettings.writing}
												onAction={async (id, action, accountIds, perAccountContent, copy) => {
													if (action === "reject") {
														setEditingId(null);
														return;
													}
													const updates: Record<string, unknown> = { selected_account_ids: accountIds };
													if (copy) {
														updates.social_meta = writeCopy(p.social_meta as Record<string, unknown> | undefined, copy);
													} else if (perAccountContent) {
														updates.social_meta = { ...(p.social_meta || {}), per_account: perAccountContent };
													}
													const ok = await patchPost(id, updates, t("saved"));
													if (ok) setEditingId(null);
												}}
											/>
										</div>
									) : null}
								</div>
							);
	};

	const allWaiting = data?.waiting ?? [];
	// A paused post waits until it is resumed: it is listed apart and never fitted into posting times.
	const waiting = allWaiting.filter((w) => !queuePauseOf(w.social_meta));
	const pausedPosts = allWaiting.filter((w) => queuePauseOf(w.social_meta));
	const pausedAuto = data?.pausedAuto ?? [];
	// Per pipeline, the waiting posts that "Fit into posting times" can place, in order.
	const waitingPipelines = (() => {
		const byId = new Map<string, { id: string; name: string; ids: string[]; canFit: boolean; canOrder: boolean }>();
		for (const w of waiting) {
			if (!w.pipeline_id) continue;
			const entry = byId.get(w.pipeline_id) ?? {
				id: w.pipeline_id,
				name: w.pipelineName ?? t("pipelineFallback"),
				ids: [],
				canFit: Boolean(w.hasPostingTimes) && (w.role ?? "owner") !== "viewer",
				canOrder: (w.role ?? "owner") !== "viewer",
			};
			entry.ids.push(w.id);
			byId.set(w.pipeline_id, entry);
		}
		return [...byId.values()];
	})();

	const fitIntoTimes = async (pipelineId: string, orderedIds: string[]) => {
		setBusyId(`fit:${pipelineId}`);
		try {
			const res = await fetch("/api/pipeline-queue/reorder", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				credentials: "same-origin",
				body: JSON.stringify({ pipelineId, orderedIds }),
			});
			const body = await res.json().catch(() => null);
			if (!res.ok) {
				setNotice({ text: body?.error || t("placeFailed"), tone: "error" });
				return;
			}
			const { placed, total, reason } = fitOutcome(body);
			if (total > 0 && placed === total) {
				setNotice({ text: t("placed"), tone: "info" });
				return;
			}
			const text = placed > 0 ? t("placedSome", { placed, total }) : t("placeFailed");
			setNotice({ text: reason ? `${text} ${reason}` : text, tone: "error" });
		} catch {
			setNotice({ text: t("placeFailed"), tone: "error" });
		} finally {
			setBusyId(null);
			await refresh();
		}
	};

	const now = new Date();
	const groups: { label: string; items: Entry[] }[] = [];
	for (const e of entries) {
		const label = dayLabel(e.at, now, locale, { today: t("today"), tomorrow: t("tomorrow") });
		const last = groups[groups.length - 1];
		if (last && last.label === label) last.items.push(e);
		else groups.push({ label, items: [e] });
	}

	const button =
		"rounded border border-gray-a5 px-1.5 py-0.5 text-1 text-gray-12 hover:bg-gray-a3 disabled:opacity-50";

	return (
		<div className="border-b border-gray-a4" data-tour="upcoming">
			<div className="px-3 pt-2 pb-1 flex items-center gap-1.5 text-1 font-medium uppercase tracking-wide text-gray-11">
				<CalendarClock size={12} />
				{t("title")}
				{loading && !data ? <Loader2 size={12} className="animate-spin" /> : null}
			</div>
			{notice ? (
				<p className={`px-3 pb-1 text-1 ${notice.tone === "error" ? "text-red-11" : "text-gray-11"}`}>
					<LinkedText text={notice.text} />
				</p>
			) : null}
			{error ? <p className="px-3 pb-2 text-1 text-red-11"><LinkedText text={error} /></p> : null}
			{data && entries.length === 0 && allWaiting.length === 0 && pausedAuto.length === 0 ? (
				<p className="px-3 pb-2 text-1 text-gray-11">{t("empty", { days: 7 })}</p>
			) : null}
			<div className="max-h-[45vh] overflow-y-auto pb-1">
				{groups.map((g) => (
					<div key={g.label}>
						<div className="px-3 pt-1.5 pb-0.5 text-1 font-medium text-gray-11">{g.label}</div>
						{g.items.map((e) => {
							if (e.type === "call") {
								return (
									<ScheduledCallRow
										key={e.call.id}
										call={e.call}
										timeLabel={timeLabel(e.at, locale)}
										onChanged={refresh}
										onNotice={setNotice}
									/>
								);
							}
							if (e.type === "wake") {
								const w = e.wake;
								const id = `${w.pipelineId}:${w.kind}:${w.at}`;
								return (
									<div key={id} className="px-3 py-1 text-1" data-upcoming-wake={w.kind}>
										<div className="flex items-center gap-2">
											<span className="w-14 shrink-0 tabular-nums text-gray-11">{timeLabel(e.at, locale)}</span>
											<Sparkles size={12} className="shrink-0 text-gray-11" />
											<span className={`min-w-0 flex-1 truncate ${w.skipped ? "line-through text-gray-11" : "text-gray-12"}`}>
												{WAKE_REASONS.has(w.reason) ? t(`wake.${w.reason}` as never) : t("wake.other")} · {w.pipelineName}
												<span className="ml-1 text-gray-11 no-underline">{w.skipped ? t("skipped") : t("projected")}</span>
											</span>
											{busyId === id || busyId === `auto:${w.pipelineId}:${w.kind}` ? (
												<Loader2 size={12} className="animate-spin text-gray-10" />
											) : null}
										</div>
										{w.role === "viewer" ? null : (
											<div className="pl-16 pt-0.5 flex flex-wrap gap-1">
												<button
													type="button"
													disabled={busyId === id}
													onClick={() => void setSkip(w, !w.skipped)}
													className={button}
													title={w.skipped ? t("undoSkipTitle") : t("skipTitle")}
												>
													{w.skipped ? t("undoSkip") : t("skip")}
												</button>
												<button
													type="button"
													disabled={busyId === `auto:${w.pipelineId}:${w.kind}`}
													onClick={() => void setAutoPaused(w.pipelineId, w.kind, true)}
													className={button}
													title={t(w.kind === "post" ? "pauseAutoPostTitle" : "pauseAutoGenerationTitle")}
												>
													{t(w.kind === "post" ? "pauseAutoPost" : "pauseAutoGeneration")}
												</button>
												<button
													type="button"
													onClick={() => openSettings(w.pipelineId, w.kind)}
													className={button}
													title={t(w.kind === "post" ? "settingsPostTitle" : "settingsGenerateTitle")}
												>
													{t("settings")}
												</button>
											</div>
										)}
									</div>
								);
							}
							return renderPost(e.post, e.at);
						})}
					</div>
				))}
				{pausedAuto.length || pausedPosts.length ? (
					<div data-upcoming-paused>
						<div className="px-3 pt-1.5 pb-0.5 text-1 font-medium text-gray-11">{t("pausedTitle")}</div>
						{pausedAuto.map((a) => {
							const id = `auto:${a.pipelineId}:${a.kind}`;
							return (
								<div key={id} className="px-3 py-1 text-1" data-upcoming-paused-auto={a.kind}>
									<div className="flex items-center gap-2">
										<span className="w-14 shrink-0 text-gray-11">—</span>
										<Pause size={12} className="shrink-0 text-gray-10" />
										<span className="min-w-0 flex-1 truncate text-gray-12">
											{t(a.kind === "post" ? "wake.auto_post" : "wake.auto_generation")} · {a.pipelineName}
										</span>
										{busyId === id ? <Loader2 size={12} className="animate-spin text-gray-10" /> : null}
									</div>
									<div className="pl-16 text-gray-10">
										{t(a.kind === "post" ? "autoPostPausedNote" : "autoGenerationPausedNote")}
									</div>
									{a.role === "viewer" ? null : (
										<div className="pl-16 pt-0.5 flex flex-wrap gap-1">
											<button
												type="button"
												disabled={busyId === id}
												onClick={() => void setAutoPaused(a.pipelineId, a.kind, false)}
												className={button}
											>
												{t("resume")}
											</button>
											<button type="button" onClick={() => openSettings(a.pipelineId, a.kind)} className={button}>
												{t("settings")}
											</button>
										</div>
									)}
								</div>
							);
						})}
						{pausedPosts.map((p) => renderPost(p, null))}
					</div>
				) : null}
				{waiting.length ? (
					<div data-upcoming-waiting>
						<div className="px-3 pt-1.5 pb-0.5 text-1 font-medium text-gray-11">{t("waitingTitle")}</div>
						{waitingPipelines.some((wp) => wp.canOrder && wp.ids.length > 1) ? (
							<p className="px-3 pb-0.5 text-1 text-gray-10">{t("orderHint")}</p>
						) : null}
						{waitingPipelines.map((wp) => (
							<div key={wp.id} data-waiting-pipeline={wp.id}>
								{wp.canFit ? (
									<div className="px-3 pb-0.5 flex items-center gap-2 text-1 text-gray-11">
										<span className="min-w-0 flex-1 truncate">{wp.name}</span>
										<button
											type="button"
											disabled={busyId === `fit:${wp.id}`}
											onClick={() => void fitIntoTimes(wp.id, wp.ids)}
											className={button}
											title={t("fitTitle")}
										>
											{t("fit", { count: wp.ids.length })}
										</button>
									</div>
								) : null}
								{waiting
									.filter((p) => p.pipeline_id === wp.id)
									.map((p, index) =>
										renderPost(p, null, wp.canOrder ? { pipelineId: wp.id, ids: wp.ids, index } : undefined),
									)}
							</div>
						))}
						{waiting.filter((p) => !p.pipeline_id).map((p) => renderPost(p, null))}
					</div>
				) : null}
			</div>
		</div>
	);
}
