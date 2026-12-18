"use client";

/**
 * A board's panel beside the rail: its
 * threads, newest activity or newest thread first with pinned ones on top, a
 * search box, a refresh button and "New thread". Choosing a thread fills the
 * main area (ThreadView); the site's owners can delete one from the list too. A board the member may not read has no panel: its
 * sales page shows instead (BoardSalesPage).
 */

import { Lock, MessageSquarePlus, PanelLeftClose, Pin, RefreshCw, Search, Trash2, X } from "lucide-react";
import { useFormatter, useNow, useTranslations } from "use-intl";
import { useEffect, useState } from "react";
import { type BoardListItem, type PostRefusal, pastTime, type ThreadListItem, type ThreadSort } from "@/lib/community/types";
import { isRemoteLearnSource, remoteLearnSourceHost } from "@/lib/learn/sources";
import { learnApiBase } from "@/lib/learn/types";
import { LinkActionEditor } from "../access/LinkActionEditor";
import { NEW_THREAD, useCommunityStore } from "./community-store";

type Loaded =
	| { state: "loading" }
	| { state: "error" }
	| { state: "ready"; board: BoardListItem; threads: ThreadListItem[]; refusal: PostRefusal | null };

export function CommunityPanel() {
	const t = useTranslations("community");
	const tAccess = useTranslations("access");
	const format = useFormatter();
	const now = useNow({ updateInterval: 60_000 });
	const { boards, activeBoardId, activeThreadId, openThread, selectBoard, setPanelCollapsed, owner: siteOwner, listVersion, refreshList, linked } =
		useCommunityStore();
	const [sort, setSort] = useState<ThreadSort>("activity");
	const [query, setQuery] = useState("");
	const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
	const [deletingId, setDeletingId] = useState<string | null>(null);
	const [deleteBusy, setDeleteBusy] = useState(false);
	const [deleteError, setDeleteError] = useState<string | null>(null);
	const listed = boards.find((b) => b.id === activeBoardId);
	const remote = isRemoteLearnSource(listed?.source);
	const base = learnApiBase(listed?.source);
	// This site's owners moderate their own boards only, not Action Editor's.
	const owner = siteOwner && !remote;
	const relink = () => {
		void useCommunityStore.getState().load(true);
		refreshList();
	};

	useEffect(() => {
		if (!activeBoardId) return;
		const controller = new AbortController();
		const q = query.trim();
		const timer = window.setTimeout(
			() => {
				const params = new URLSearchParams({ sort });
				if (q) params.set("q", q);
				fetch(`${base}/community/boards/${encodeURIComponent(activeBoardId)}?${params}`, { credentials: "same-origin", signal: controller.signal })
					.then(async (res) => {
						const data = (await res.json().catch(() => ({}))) as {
							board?: BoardListItem;
							threads?: ThreadListItem[];
							refusal?: PostRefusal | null;
						};
						if (!res.ok || !data.board) throw new Error(String(res.status));
						// The unlock ended since the boards were read: read them again, and the sales page takes over.
						if (!data.board.open) void useCommunityStore.getState().load(true);
						setLoaded({ state: "ready", board: data.board, threads: data.threads ?? [], refusal: data.refusal ?? null });
					})
					.catch((e: unknown) => {
						if ((e as { name?: string })?.name !== "AbortError") setLoaded({ state: "error" });
					});
			},
			q ? 250 : 0,
		);
		return () => {
			controller.abort();
			window.clearTimeout(timer);
		};
	}, [activeBoardId, sort, query, listVersion, base]);

	// A new board: start from its list, not the last one's.
	useEffect(() => {
		setLoaded({ state: "loading" });
		setQuery("");
		setDeletingId(null);
	}, [activeBoardId]);

	const deleteThread = async (id: string) => {
		setDeleteBusy(true);
		setDeleteError(null);
		try {
			const res = await fetch(`${base}/community/threads/${encodeURIComponent(id)}`, { method: "DELETE", credentials: "same-origin" });
			// Gone already (deleted elsewhere) is what was asked for.
			if (!res.ok && res.status !== 404) {
				const data = (await res.json().catch(() => ({}))) as { error?: string };
				throw new Error(data.error);
			}
			setDeletingId(null);
			if (useCommunityStore.getState().activeThreadId === id) openThread(null);
			refreshList();
		} catch (e) {
			setDeleteError((e instanceof Error && e.message) || t("thread.sendError"));
		} finally {
			setDeleteBusy(false);
		}
	};

	if (!activeBoardId) return null;
	const board = loaded.state === "ready" ? loaded.board : listed;
	const threads = loaded.state === "ready" ? loaded.threads : [];
	const canStart = loaded.state === "ready" && loaded.refusal === null;
	const refusal = loaded.state === "ready" && board?.open ? loaded.refusal : null;

	return (
		<div
			data-tour="community-panel"
			className="w-ui-320 shrink-0 h-full min-h-0 bg-background-secondary border-r border-border flex flex-col"
		>
			<div className="shrink-0 flex items-start gap-1 px-3 pt-3 pb-2 border-b border-border">
				<div className="flex-1 min-w-0">
					<h2 className="text-3 font-semibold text-text-primary truncate">{board?.title ?? ""}</h2>
					{board?.summary ? <p className="text-1 text-text-muted mt-0.5 line-clamp-2">{board.summary}</p> : null}
					{remote ? (
						<div className="mt-2 flex flex-col gap-1">
							<p className="text-1 font-semibold uppercase tracking-wider text-primary">
								{remoteLearnSourceHost(listed?.source) ?? tAccess("fromActionEditor")}
							</p>
							<LinkActionEditor linked={listed?.source ? linked[listed.source] === true : false} source={listed?.source} compact onChanged={relink} />
						</div>
					) : null}
				</div>
				<button
					type="button"
					title={t("panel.refresh")}
					aria-label={t("panel.refresh")}
					onClick={refreshList}
					className="p-1.5 rounded hover:bg-background-elevated text-text-secondary"
				>
					<RefreshCw size={14} aria-hidden="true" />
				</button>
				<button
					type="button"
					title={t("panel.collapse")}
					aria-label={t("panel.collapse")}
					onClick={() => setPanelCollapsed(true)}
					className="p-1.5 rounded hover:bg-background-elevated text-text-secondary"
				>
					<PanelLeftClose size={14} aria-hidden="true" />
				</button>
				<button
					type="button"
					title={t("panel.close")}
					aria-label={t("panel.close")}
					onClick={() => selectBoard(null)}
					className="p-1.5 rounded hover:bg-background-elevated text-text-secondary"
				>
					<X size={14} aria-hidden="true" />
				</button>
			</div>
			<div className="shrink-0 flex flex-col gap-2 px-3 py-2">
				{canStart ? (
					<button
						type="button"
						data-tour="community-new-thread"
						onClick={() => openThread(NEW_THREAD)}
						className="flex items-center justify-center gap-2 rounded-md bg-primary px-3 py-1.5 text-2 font-medium text-primary-foreground hover:bg-primary/80"
					>
						<MessageSquarePlus size={14} aria-hidden="true" />
						{t("panel.newThread")}
					</button>
				) : refusal === "signIn" && remote ? (
					// The message names Action Editor: another remote's link control (by its host) is in the header above.
					remoteLearnSourceHost(listed?.source) ? null : (
						<p className="text-1 text-text-muted">{tAccess("linkToPost")}</p>
					)
				) : refusal === "signIn" ? (
					<a href="/login" className="text-center rounded-md border border-border px-3 py-1.5 text-2 text-text-primary hover:bg-background-tertiary">
						{t("refusal.signIn")}
					</a>
				) : refusal ? (
					<p className="text-1 text-text-muted">{t(`refusal.${refusal}`)}</p>
				) : null}
				<label className="flex items-center gap-2 rounded-md border border-border bg-background px-2 py-1.5">
					<Search size={14} className="text-text-muted shrink-0" aria-hidden="true" />
					<input
						type="search"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={t("panel.search")}
						aria-label={t("panel.search")}
						className="flex-1 min-w-0 bg-transparent text-2 outline-none"
					/>
				</label>
				<div role="radiogroup" aria-label={t("panel.sort")} className="flex gap-1 rounded-md bg-background p-0.5 text-1">
					{(["activity", "new"] as const).map((s) => (
						<button
							key={s}
							type="button"
							role="radio"
							aria-checked={sort === s}
							onClick={() => setSort(s)}
							className={`flex-1 rounded px-2 py-1 ${sort === s ? "bg-background-tertiary text-text-primary font-medium" : "text-text-muted hover:text-text-primary"}`}
						>
							{s === "activity" ? t("panel.sortActivity") : t("panel.sortNew")}
						</button>
					))}
				</div>
			</div>
			<ol className="flex-1 min-h-0 overflow-y-auto px-2 pb-3 flex flex-col gap-0.5" aria-busy={loaded.state === "loading"}>
				{loaded.state === "loading" ? <li className="px-2 py-6 text-center text-2 text-text-muted">{t("panel.loading")}</li> : null}
				{loaded.state === "error" ? (
					<li className="px-2 py-6 text-center text-2 text-text-muted">
						{t("panel.error")}{" "}
						<button type="button" onClick={refreshList} className="underline hover:text-text-primary">
							{t("panel.retry")}
						</button>
					</li>
				) : null}
				{loaded.state === "ready" && threads.length === 0 ? (
					<li className="px-2 py-6 text-center text-2 text-text-muted">{query.trim() ? t("panel.noResults") : t("panel.noThreads")}</li>
				) : null}
				{threads.map((thread) => {
					const active = thread.id === activeThreadId;
					return (
						<li key={thread.id}>
							<div className="flex items-center gap-1">
								<button
									type="button"
									onClick={() => openThread(thread.id)}
									aria-current={active ? "true" : undefined}
									className={`flex-1 min-w-0 text-left flex items-start gap-2 rounded-md px-2 py-2 transition-colors ${
										active ? "bg-primary/15 text-text-primary" : "hover:bg-background-tertiary text-text-secondary"
									}`}
								>
									<span className="flex-1 min-w-0">
										<span className="flex items-center gap-1 text-2 font-medium text-text-primary">
											{thread.pinned ? <Pin size={12} className="shrink-0 text-primary" aria-label={t("panel.pinned")} /> : null}
											{thread.closed ? <Lock size={12} className="shrink-0 text-text-muted" aria-label={t("panel.closed")} /> : null}
											<span className="truncate">{thread.title}</span>
										</span>
										<span className="block text-1 text-text-muted truncate">
											{thread.author.name} · {t("panel.replies", { count: thread.replies })} ·{" "}
											{format.relativeTime(pastTime(thread.last_post_at, now), now)}
											{thread.status === "pending" ? ` · ${t("panel.pending")}` : ""}
											{thread.status === "hidden" ? ` · ${t("panel.hidden")}` : ""}
										</span>
									</span>
								</button>
								{owner ? (
									<button
										type="button"
										data-tour="community-list-delete"
										title={t("mod.deleteThread")}
										aria-label={`${t("mod.deleteThread")}: ${thread.title}`}
										aria-expanded={deletingId === thread.id}
										onClick={() => {
											setDeleteError(null);
											setDeletingId(deletingId === thread.id ? null : thread.id);
										}}
										className="shrink-0 rounded p-1.5 text-text-muted hover:bg-red-9/10 hover:text-red-11"
									>
										<Trash2 size={14} aria-hidden="true" />
									</button>
								) : null}
							</div>
							{deletingId === thread.id ? (
								<div className="my-1 flex flex-wrap items-center gap-2 rounded-md bg-red-9/10 px-3 py-2 text-1">
									<span className="w-full">{t("thread.deleteThreadConfirm")}</span>
									<button
										type="button"
										disabled={deleteBusy}
										onClick={() => void deleteThread(thread.id)}
										className="rounded-md bg-red-9 px-3 py-1 font-medium text-gray-1 hover:bg-red-10 disabled:opacity-50"
									>
										{t("thread.confirm")}
									</button>
									<button
										type="button"
										onClick={() => setDeletingId(null)}
										className="rounded-md px-2 py-1 text-text-secondary hover:bg-background-tertiary"
									>
										{t("thread.cancel")}
									</button>
									{deleteError ? (
										<p role="alert" className="w-full text-red-11">
											{deleteError}
										</p>
									) : null}
								</div>
							) : null}
						</li>
					);
				})}
				{owner && board && !board.published ? <li className="px-2 pt-2 text-1 text-text-muted">{t("panel.draft")}</li> : null}
			</ol>
		</div>
	);
}
