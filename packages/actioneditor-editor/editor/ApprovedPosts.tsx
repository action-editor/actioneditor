"use client";

/**
 * Publish → Approved: a pipeline's posts between Approve and Past posts (lib/pipeline/approved-list.ts),
 * what needs a person first. A post waits here when the pipeline has no posting times, and an account
 * that did not get one says why here. Post now and the time are on each row; the row opens the post in
 * the review window. Data from GET /api/pipeline-queue/approved.
 */

import { AlertTriangle, CheckCheck, ChevronRight, Loader2, Send } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { LinkedText } from "@/components/linked-text";
import { type ReviewQueueItem, sendPostNow, setPostTime, type SocialAccount } from "@/lib/clip/review-actions";
import { useVisiblePoll } from "@/lib/hooks/use-visible-poll";
import { type PostWords, usePostWords } from "@/lib/i18n/use-post-words";
import type { PipelineRole } from "@/lib/pipeline/access";
import { type ApprovedState, approvedPosts } from "@/lib/pipeline/approved-list";
import { onPostsChanged } from "@/lib/pipeline/posts-changed";
import { cannotScheduleAmong } from "@/lib/posting/can-schedule";
import { QueueItemThumb, useQueueItemTitle } from "./QueueItemThumb";

interface Approved {
	items: ReviewQueueItem[];
	role: PipelineRole;
	hasPostingTimes: boolean;
}

/** The open part of Publish: the rest of the column, or, where that is too little for a list, enough of it to scroll to. */
export const OPEN_PANEL = "flex-[1_0_18rem]";
/** The headers under it stay in view at the column's lower edge. */
export const PARKED_BELOW =
	"sticky z-10 shrink-0 flex items-center justify-between gap-2 px-3 py-2 border-t border-border bg-background-secondary text-left hover:bg-background-tertiary transition-colors";

const POLL_MS = 30_000;
const button = "rounded border border-border px-2 py-0.5 text-10px font-medium text-text-primary hover:bg-background-tertiary disabled:opacity-50";

/** Read when Publish is on screen, again when a post changes here, and now and then while the list is open. */
function useApproved(pipelineId: string, shown: boolean, open: boolean) {
	const [data, setData] = useState<Approved | null>(null);
	const [failed, setFailed] = useState(false);
	const asked = useRef(0);
	const load = useCallback(async () => {
		const mine = ++asked.current;
		const answer = await fetch(`/api/pipeline-queue/approved?${new URLSearchParams({ pipelineId })}`, { credentials: "same-origin" })
			.then(async (r) => (r.ok ? ((await r.json()) as Approved) : null))
			.catch(() => null);
		if (mine !== asked.current) return;
		if (answer) setData(answer);
		setFailed(!answer);
	}, [pipelineId]);
	useEffect(() => {
		if (!shown) return;
		void load();
		return onPostsChanged(() => void load());
	}, [shown, load]);
	useVisiblePoll(() => void load(), POLL_MS, shown && open);
	return { data, failed };
}

const toLocalInput = (d: Date) => {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

function ApprovedRow({
	item,
	state,
	role,
	active,
	accounts,
	words,
	onOpen,
}: {
	item: ReviewQueueItem;
	state: ApprovedState;
	role: PipelineRole;
	active: boolean;
	accounts: SocialAccount[];
	words: PostWords;
	onOpen: (item: ReviewQueueItem) => void;
}) {
	const t = useTranslations("pipelinePublish.approvedPosts");
	const tQueue = useTranslations("pipelinePublish.upcoming");
	const tCard = useTranslations("pipelinePublish.reviewCard");
	const title = useQueueItemTitle()(item);
	/** What the row asks under its text. */
	const [asking, setAsking] = useState<"post" | "time" | null>(null);
	const [at, setAt] = useState("");
	const [busy, setBusy] = useState<"post" | "time" | null>(null);
	const [note, setNote] = useState<{ ok: boolean; lines: string[] } | null>(null);
	const keep = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (asking === "post") keep.current?.focus();
	}, [asking]);

	const ids = item.selected_account_ids ?? [];
	const nowOnly = cannotScheduleAmong(accounts, ids);
	const reasons = state === "posting" ? [] : words.reasons(item);
	const due = typeof item.scheduled_for === "string" ? Date.parse(item.scheduled_for) : Number.NaN;

	const postNow = async () => {
		setBusy("post");
		setNote(null);
		const { outcome } = await sendPostNow(item.id);
		setBusy(null);
		setAsking(null);
		// What each account answered is on the row, which is read again.
		if (outcome.refused !== undefined || outcome.noAnswer) setNote(words.outcome(outcome));
	};
	const setTime = async () => {
		const time = new Date(at);
		if (!Number.isFinite(time.getTime()) || time.getTime() < Date.now() + 60_000) {
			setNote({ ok: false, lines: [tCard("postLater.tooSoon")] });
			return;
		}
		setBusy("time");
		setNote(null);
		const done = await setPostTime(item.id, time);
		setBusy(null);
		if (done.ok) setAsking(null);
		else setNote({ ok: false, lines: [done.error] });
	};

	return (
		<li className={`rounded-lg p-1.5 ${active ? "bg-primary/15 ring-1 ring-primary/40" : "bg-background-secondary/50"}`} data-approved-post={item.id} data-state={state}>
			<button type="button" onClick={() => onOpen(item)} title={title} className="flex w-full items-start gap-2.5 rounded-md text-left hover:bg-background-tertiary">
				<QueueItemThumb item={item} />
				<span className="min-w-0 flex-1 flex flex-col gap-0.5">
					<span className="text-1 font-medium leading-tight line-clamp-2 text-text-primary">{title}</span>
					<span className={`text-10px break-words ${ids.length > 0 ? "text-text-secondary" : "text-amber-12"}`}>{ids.length > 0 ? words.accounts(ids) : tQueue("noAccount")}</span>
					<span className={`flex items-center gap-1 text-10px font-medium ${state === "failed" || state === "stuck" ? "text-red-11" : "text-text-primary"}`}>
						{state === "posting" ? <Loader2 size={10} aria-hidden className="shrink-0 animate-spin" /> : null}
						{words.brief(item, state)}
					</span>
				</span>
			</button>
			{reasons.map((line) => (
				<p key={line} className="mt-1 break-words text-10px text-red-11">
					<LinkedText text={line} />
				</p>
			))}
			{state === "stuck" ? <p className="mt-1 text-10px text-text-secondary">{t("state.stuck")}</p> : null}
			{role === "viewer" || state === "posting" ? null : asking === "post" ? (
				<div className="mt-1.5 space-y-1" data-post-now-ask>
					<p className="break-words text-10px text-text-primary">{t("ask", { accounts: words.accounts(ids) })}</p>
					<div className="flex gap-1">
						{/* The second click of a double-click is no answer. */}
						<button type="button" disabled={busy !== null} onClick={(e) => (e.detail > 1 ? undefined : void postNow())} className="flex items-center gap-1 rounded bg-indigo-9 px-2 py-0.5 text-10px font-medium text-white hover:bg-indigo-10 dark:hover:bg-indigo-8 disabled:opacity-60">
							{busy === "post" ? <Loader2 size={10} aria-hidden className="animate-spin" /> : <Send size={10} aria-hidden />}
							{tQueue(busy === "post" ? "posting" : "postNow")}
						</button>
						<button ref={keep} type="button" disabled={busy !== null} onClick={() => setAsking(null)} className={button}>
							{t("cancel")}
						</button>
					</div>
				</div>
			) : (
				<div className="mt-1.5 flex flex-wrap items-center gap-1">
					{role === "owner" ? (
						<button type="button" disabled={busy !== null || ids.length === 0} onClick={() => setAsking("post")} className={`${button} flex items-center gap-1`}>
							<Send size={10} aria-hidden /> {tQueue("postNow")}
						</button>
					) : null}
					{state === "stuck" ? null : (
						<button
							type="button"
							disabled={busy !== null || ids.length === 0 || nowOnly.length > 0}
							title={nowOnly.length > 0 ? tCard("postLater.cannotSchedule", { accounts: nowOnly.map((a) => a.name).join(", ") }) : undefined}
							onClick={() => {
								setAt(toLocalInput(new Date(due > Date.now() ? due : Date.now() + 3_600_000)));
								setAsking(asking === "time" ? null : "time");
							}}
							className={button}
						>
							{tQueue(state === "scheduled" ? "changeTime" : "pickTime")}
						</button>
					)}
					{asking === "time" ? (
						<div className="flex basis-full items-center gap-1">
							<input
								type="datetime-local"
								aria-label={tQueue("pickTime")}
								value={at}
								onChange={(e) => setAt(e.target.value)}
								className="min-w-0 flex-1 rounded border border-border bg-background-tertiary px-1.5 py-0.5 text-10px text-text-primary"
							/>
							<button type="button" disabled={busy !== null || !at} onClick={() => void setTime()} className={`${button} flex items-center gap-1`}>
								{busy === "time" ? <Loader2 size={10} aria-hidden className="animate-spin" /> : null}
								{tQueue("save")}
							</button>
						</div>
					) : null}
				</div>
			)}
			{note?.lines.filter((line) => !reasons.includes(line)).map((line) => (
				<p key={line} role="alert" className="mt-1 break-words text-10px text-red-11">
					<LinkedText text={line} />
				</p>
			))}
		</li>
	);
}

export function ApprovedPosts({
	pipelineId,
	shown,
	open,
	accounts,
	activeId,
	onToggle,
	onOpen,
	onSettings,
}: {
	pipelineId: string;
	/** Publish is the tab on screen. */
	shown: boolean;
	open: boolean;
	accounts: SocialAccount[];
	activeId: string | null;
	onToggle: () => void;
	onOpen: (item: ReviewQueueItem) => void;
	/** Opens Publish settings, where the posting times are. */
	onSettings: () => void;
}) {
	const t = useTranslations("pipelinePublish.approvedPosts");
	const { data, failed } = useApproved(pipelineId, shown, open);
	const words = usePostWords(accounts);
	const posts = approvedPosts(data?.items ?? []);
	const wrong = posts.filter((p) => p.state === "failed" || p.state === "stuck").length;
	const role = data?.role ?? "viewer";
	return (
		<>
			<button
				type="button"
				data-tour="publish-panel-approved"
				aria-expanded={open}
				onClick={onToggle}
				className={`${PARKED_BELOW} bottom-8`}
			>
				<span className="flex items-center gap-1.5 text-11px font-semibold uppercase tracking-wider text-text-secondary">
					<ChevronRight size={13} className={`transition-transform ${open ? "rotate-90" : ""}`} />
					<CheckCheck size={12} />
					{t("title")}
					{posts.length > 0 ? <span className="text-text-muted normal-case tracking-normal font-medium">({posts.length})</span> : null}
				</span>
				{wrong > 0 ? (
					<span className="flex items-center gap-1 text-10px font-medium text-red-11">
						<AlertTriangle size={11} aria-hidden /> {t("brief.failed")}
					</span>
				) : null}
			</button>
			{open ? (
				<div data-publish-open className={`${OPEN_PANEL} overflow-y-auto border-t border-border px-2 py-1.5 space-y-1.5`}>
					{!data ? (
						failed ? (
							<p role="alert" className="px-1 py-2 text-11px text-red-11">{t("loadFailed")}</p>
						) : (
							<p className="flex items-center gap-1.5 px-1 py-2 text-11px text-text-muted">
								<Loader2 size={12} aria-hidden className="animate-spin" /> {t("loading")}
							</p>
						)
					) : (
						<>
							<p className="px-1 text-11px text-text-secondary">
								{posts.length === 0 ? `${t("empty")} ` : null}
								{t(data.hasPostingTimes ? "withTimes" : "noTimes")}
								{role === "editor" ? ` ${t("ownerPosts")}` : null}{" "}
								{role === "viewer" ? null : (
									<button type="button" onClick={onSettings} className="font-medium text-primary underline-offset-2 hover:underline">
										{t("postingTimes")}
									</button>
								)}
							</p>
							{posts.length > 0 ? (
								<ul className="space-y-1">
									{posts.map(({ row, state }) => (
										<ApprovedRow key={row.id} item={row} state={state} role={role} active={row.id === activeId} accounts={accounts} words={words} onOpen={onOpen} />
									))}
								</ul>
							) : null}
						</>
					)}
				</div>
			) : null}
		</>
	);
}
