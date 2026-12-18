"use client";

/**
 * The open thread, over the editor's main area: its posts, a reply box, and for the site's owners the moderation
 * buttons (pin, close, hide, delete, approve, mute, ban). Also the form for a
 * new thread. No Realtime: the thread is read when it opens, after posting and
 * from the refresh button. The editor stays mounted underneath.
 */

import { Flag, Lock, Pin, RefreshCw, Trash2, X } from "lucide-react";
import { useFormatter, useNow, useTranslations } from "use-intl";
import { useEffect, useId, useState } from "react";
import {
	authorInitials,
	type BoardListItem,
	POST_BODY_MAX,
	pastTime,
	type PostItem,
	type PostRefusal,
	THREAD_TITLE_MAX,
	type ThreadListItem,
} from "@/lib/community/types";
import { LinkActionEditor } from "../access/LinkActionEditor";
import { LessonBody } from "../training/LessonBody";
import { NEW_THREAD, useBoardSource, useCommunityStore } from "./community-store";

type Loaded =
	| { state: "loading" }
	| { state: "missing" }
	| { state: "open"; thread: ThreadListItem; board: BoardListItem; posts: PostItem[]; refusal: PostRefusal | null; owner: boolean };

const BUTTON = "rounded-md px-2 py-1 text-1 text-text-secondary hover:bg-background-tertiary hover:text-text-primary disabled:opacity-50";
const PRIMARY =
	"rounded-md bg-primary px-4 py-2 text-2 font-medium text-primary-foreground hover:bg-primary/80 disabled:opacity-50 disabled:cursor-not-allowed";

async function send(url: string, method: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
	const res = await fetch(url, {
		method,
		credentials: "same-origin",
		headers: body ? { "Content-Type": "application/json" } : undefined,
		body: body ? JSON.stringify(body) : undefined,
	});
	const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok) {
		const err = new Error(typeof data.error === "string" ? data.error : String(res.status)) as Error & { refusal?: string };
		if (typeof data.refusal === "string") err.refusal = data.refusal;
		throw err;
	}
	return data;
}

function moderate(action: string, body: Record<string, unknown>) {
	return send("/api/community/admin", "POST", { action, ...body });
}

/** A Markdown box with a Write / Preview switch. */
function Composer({
	value,
	onChange,
	label,
	placeholder,
	rows = 5,
}: {
	value: string;
	onChange: (v: string) => void;
	label: string;
	placeholder: string;
	rows?: number;
}) {
	const t = useTranslations("community.thread");
	const id = useId();
	const [preview, setPreview] = useState(false);
	return (
		<div className="flex flex-col gap-1">
			<div className="flex items-center gap-2">
				<label htmlFor={id} className="flex-1 text-2 font-medium text-text-primary">
					{label}
				</label>
				<div className="flex gap-1 text-1">
					<button type="button" aria-pressed={!preview} onClick={() => setPreview(false)} className={BUTTON}>
						{t("write")}
					</button>
					<button type="button" aria-pressed={preview} onClick={() => setPreview(true)} className={BUTTON}>
						{t("preview")}
					</button>
				</div>
			</div>
			{preview ? (
				<div className="min-h-24 rounded-md border border-border bg-background-secondary p-3">
					<LessonBody markdown={value} title={label} />
				</div>
			) : (
				<textarea
					id={id}
					value={value}
					onChange={(e) => onChange(e.target.value)}
					placeholder={placeholder}
					maxLength={POST_BODY_MAX}
					rows={rows}
					className="w-full rounded-md border border-border bg-background px-3 py-2 text-2 text-text-primary outline-none focus:border-primary"
				/>
			)}
		</div>
	);
}

function RefusalNote({ refusal }: { refusal: PostRefusal }) {
	const t = useTranslations("community");
	const { remote, source } = useBoardSource();
	// The link with the open board's own site, not Action Editor's when the board is another remote's.
	const linked = useCommunityStore((s) => (source ? s.linked[source] === true : false));
	if (refusal === "signIn" && remote) {
		return <LinkActionEditor linked={linked} source={source} onChanged={() => void useCommunityStore.getState().load(true).then(() => useCommunityStore.getState().refreshThread())} />;
	}
	return refusal === "signIn" ? (
		<a href="/login" className={`${PRIMARY} self-start`}>
			{t("refusal.signIn")}
		</a>
	) : (
		<p className="rounded-md bg-background-secondary px-3 py-2 text-2 text-text-muted">{t(`refusal.${refusal}`)}</p>
	);
}

function NewThread({ board }: { board: BoardListItem | undefined }) {
	const t = useTranslations("community");
	const { activeBoardId, openThread, refreshList } = useCommunityStore();
	const { base } = useBoardSource();
	const titleId = useId();
	const [title, setTitle] = useState("");
	const [body, setBody] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const start = async () => {
		if (!activeBoardId) return;
		setBusy(true);
		setError(null);
		try {
			const out = await send(`${base}/community/boards/${encodeURIComponent(activeBoardId)}`, "POST", { title, body });
			refreshList();
			if (typeof out.id === "string") openThread(out.id);
		} catch (e) {
			const refusal = (e as { refusal?: string }).refusal;
			setError(refusal ? t(`refusal.${refusal as PostRefusal}`) : e instanceof Error && e.message.length > 3 ? e.message : t("thread.sendError"));
		} finally {
			setBusy(false);
		}
	};

	return (
		<form
			className="flex flex-col gap-4"
			onSubmit={(e) => {
				e.preventDefault();
				void start();
			}}
		>
			<p className="text-1 font-semibold uppercase tracking-wider text-primary">{board?.title ?? ""}</p>
			<h1 className="text-5 font-bold text-text-primary">{t("thread.newHeading")}</h1>
			<div className="flex flex-col gap-1">
				<label htmlFor={titleId} className="text-2 font-medium text-text-primary">
					{t("thread.title")}
				</label>
				<input
					id={titleId}
					value={title}
					onChange={(e) => setTitle(e.target.value)}
					maxLength={THREAD_TITLE_MAX}
					className="w-full rounded-md border border-border bg-background px-3 py-2 text-3 text-text-primary outline-none focus:border-primary"
				/>
			</div>
			<Composer value={body} onChange={setBody} label={t("thread.body")} placeholder={t("thread.bodyPlaceholder")} rows={10} />
			{error ? (
				<p role="alert" className="text-2 text-red-11">
					{error}
				</p>
			) : null}
			<div className="flex gap-2">
				<button type="submit" disabled={busy || !title.trim() || !body.trim()} className={PRIMARY}>
					{busy ? t("thread.posting") : t("thread.start")}
				</button>
				<button type="button" onClick={() => openThread(null)} className={BUTTON}>
					{t("thread.cancel")}
				</button>
			</div>
		</form>
	);
}

function PostCard({
	post,
	first,
	board,
	signedIn,
	owner,
	onChanged,
	onThreadGone,
}: {
	post: PostItem;
	first: boolean;
	board: BoardListItem;
	signedIn: boolean;
	owner: boolean;
	onChanged: () => void;
	onThreadGone: () => void;
}) {
	const { base } = useBoardSource();
	const t = useTranslations("community");
	const format = useFormatter();
	const now = useNow({ updateInterval: 60_000 });
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState(post.body);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [reporting, setReporting] = useState(false);
	const [reason, setReason] = useState("");
	const [note, setNote] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	const act = async (fn: () => Promise<unknown>, after: "refresh" | "gone" = "refresh", done?: string) => {
		setBusy(true);
		setNote(null);
		try {
			await fn();
			if (done) setNote(done);
			if (after === "gone") onThreadGone();
			else onChanged();
		} catch (e) {
			setNote(e instanceof Error && e.message.length > 3 ? e.message : t("thread.sendError"));
		} finally {
			setBusy(false);
		}
	};

	const deletes = () =>
		owner && !post.mine
			? moderate("deletePost", { id: post.id })
			: send(`${base}/community/posts/${encodeURIComponent(post.id)}`, "DELETE");

	return (
		<article
			className={`flex gap-3 rounded-xl border p-4 ${post.status === "visible" ? "border-border" : "border-dashed border-border bg-background-secondary"}`}
			aria-label={post.author.name}
		>
			<span
				aria-hidden="true"
				className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-background-tertiary text-1 font-semibold text-text-secondary"
			>
				{authorInitials(post.author.name)}
			</span>
			<div className="flex min-w-0 flex-1 flex-col gap-2">
				<header className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-1 text-text-muted">
					<span className="text-2 font-semibold text-text-primary">{post.author.name}</span>
					{post.author.owner ? <span className="rounded bg-primary/15 px-1.5 py-0.5 text-primary">{t("thread.owner")}</span> : null}
					{post.mine ? <span>{t("thread.you")}</span> : null}
					<time dateTime={post.created_at}>{format.relativeTime(pastTime(post.created_at, now), now)}</time>
					{post.edited_at ? <span>· {t("thread.edited")}</span> : null}
					{post.status === "pending" ? <span className="rounded bg-amber-9/15 px-1.5 py-0.5 text-amber-11">{t("thread.pendingBadge")}</span> : null}
					{post.status === "hidden" ? <span className="rounded bg-red-9/15 px-1.5 py-0.5 text-red-11">{t("thread.hiddenBadge")}</span> : null}
				</header>
				{editing ? (
					<div className="flex flex-col gap-2">
						<Composer value={draft} onChange={setDraft} label={t("thread.edit")} placeholder={t("thread.replyPlaceholder")} />
						<div className="flex gap-2">
							<button
								type="button"
								disabled={busy || !draft.trim()}
								className={PRIMARY}
								onClick={() =>
									void act(async () => {
										await send(`${base}/community/posts/${encodeURIComponent(post.id)}`, "PATCH", { body: draft });
										setEditing(false);
									})
								}
							>
								{t("thread.save")}
							</button>
							<button type="button" className={BUTTON} onClick={() => setEditing(false)}>
								{t("thread.cancel")}
							</button>
						</div>
					</div>
				) : (
					<LessonBody markdown={post.body} title={post.author.name} />
				)}
				{post.mine && post.status === "pending" ? <p className="text-1 text-text-muted">{t("thread.pendingNote")}</p> : null}
				{confirmDelete ? (
					<div className="flex flex-wrap items-center gap-2 rounded-md bg-red-9/10 px-3 py-2 text-2">
						<span className="flex-1">{first ? t("thread.deleteThreadConfirm") : t("thread.deleteConfirm")}</span>
						<button
							type="button"
							disabled={busy}
							className="rounded-md bg-red-9 px-3 py-1 text-1 font-medium text-gray-1 hover:bg-red-10"
							onClick={() => void act(deletes, first ? "gone" : "refresh")}
						>
							{t("thread.confirm")}
						</button>
						<button type="button" className={BUTTON} onClick={() => setConfirmDelete(false)}>
							{t("thread.cancel")}
						</button>
					</div>
				) : null}
				{reporting ? (
					<form
						className="flex flex-col gap-2 rounded-md bg-background-secondary p-3"
						onSubmit={(e) => {
							e.preventDefault();
							void act(
								async () => {
									await send(`${base}/community/posts/${encodeURIComponent(post.id)}/report`, "POST", { reason });
									setReporting(false);
								},
								"refresh",
								t("thread.reported"),
							);
						}}
					>
						<label className="text-1 text-text-secondary">
							{t("thread.reportReason")}
							<input
								value={reason}
								onChange={(e) => setReason(e.target.value)}
								maxLength={500}
								className="mt-1 w-full rounded-md border border-border bg-background px-2 py-1 text-2 text-text-primary"
							/>
						</label>
						<div className="flex gap-2">
							<button type="submit" disabled={busy} className={PRIMARY}>
								{t("thread.reportSend")}
							</button>
							<button type="button" className={BUTTON} onClick={() => setReporting(false)}>
								{t("thread.cancel")}
							</button>
						</div>
					</form>
				) : null}
				{note ? (
					<p role="status" className="text-1 text-text-muted">
						{note}
					</p>
				) : null}
				{!editing && !confirmDelete && !reporting ? (
					<footer className="flex flex-wrap gap-1">
						{post.mine ? (
							<>
								<button type="button" className={BUTTON} onClick={() => setEditing(true)}>
									{t("thread.edit")}
								</button>
								<button type="button" className={BUTTON} onClick={() => setConfirmDelete(true)}>
									{t("thread.delete")}
								</button>
							</>
						) : signedIn && !owner ? (
							<button type="button" className={`${BUTTON} flex items-center gap-1`} onClick={() => setReporting(true)}>
								<Flag size={12} aria-hidden="true" />
								{t("thread.report")}
							</button>
						) : null}
						{owner ? (
							<>
								{post.status === "pending" ? (
									<button type="button" disabled={busy} className={BUTTON} onClick={() => void act(() => moderate("approvePost", { id: post.id }))}>
										{t("mod.approve")}
									</button>
								) : null}
								{post.status === "hidden" ? (
									<button type="button" disabled={busy} className={BUTTON} onClick={() => void act(() => moderate("showPost", { id: post.id }))}>
										{t("mod.show")}
									</button>
								) : (
									<button type="button" disabled={busy} className={BUTTON} onClick={() => void act(() => moderate("hidePost", { id: post.id }))}>
										{t("mod.hide")}
									</button>
								)}
								{!post.mine ? (
									<button type="button" className={BUTTON} onClick={() => setConfirmDelete(true)}>
										{t("thread.delete")}
									</button>
								) : null}
								{post.author.id && !post.author.owner ? (
									<>
										<button
											type="button"
											disabled={busy}
											className={BUTTON}
											onClick={() => void act(() => moderate("ban", { user_id: post.author.id, board_id: board.id }), "refresh", t("mod.done"))}
										>
											{t("mod.mute")}
										</button>
										<button
											type="button"
											disabled={busy}
											className={BUTTON}
											onClick={() => void act(() => moderate("ban", { user_id: post.author.id }), "refresh", t("mod.done"))}
										>
											{t("mod.ban")}
										</button>
									</>
								) : null}
							</>
						) : null}
					</footer>
				) : null}
			</div>
		</article>
	);
}

function ReplyBox({ threadId, onPosted }: { threadId: string; onPosted: (pending: boolean) => void }) {
	const t = useTranslations("community");
	const { base } = useBoardSource();
	const [body, setBody] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	return (
		<form
			className="flex flex-col gap-2"
			onSubmit={(e) => {
				e.preventDefault();
				setBusy(true);
				setError(null);
				send(`${base}/community/threads/${encodeURIComponent(threadId)}`, "POST", { body })
					.then((out) => {
						setBody("");
						onPosted(out.status === "pending");
					})
					.catch((err: Error & { refusal?: string }) =>
						setError(err.refusal ? t(`refusal.${err.refusal as PostRefusal}`) : err.message.length > 3 ? err.message : t("thread.sendError")),
					)
					.finally(() => setBusy(false));
			}}
		>
			<Composer value={body} onChange={setBody} label={t("thread.replyLabel")} placeholder={t("thread.replyPlaceholder")} />
			{error ? (
				<p role="alert" className="text-2 text-red-11">
					{error}
				</p>
			) : null}
			<button type="submit" disabled={busy || !body.trim()} className={`${PRIMARY} self-start`}>
				{busy ? t("thread.posting") : t("thread.post")}
			</button>
		</form>
	);
}

export function ThreadView() {
	const t = useTranslations("community");
	const { activeThreadId, activeBoardId, boards, openThread, threadVersion, refreshThread, refreshList } = useCommunityStore();
	const { base, remote } = useBoardSource();
	const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
	const [pendingNote, setPendingNote] = useState(false);
	const [modNote, setModNote] = useState<string | null>(null);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const isNew = activeThreadId === NEW_THREAD;

	useEffect(() => {
		setPendingNote(false);
		setModNote(null);
		setConfirmDelete(false);
	}, [activeThreadId]);

	useEffect(() => {
		if (!activeThreadId || activeThreadId === NEW_THREAD) return;
		const controller = new AbortController();
		fetch(`${base}/community/threads/${encodeURIComponent(activeThreadId)}`, { credentials: "same-origin", signal: controller.signal })
			.then(async (res) => {
				const data = (await res.json().catch(() => ({}))) as {
					thread?: ThreadListItem;
					board?: BoardListItem;
					posts?: PostItem[];
					refusal?: PostRefusal | null;
					locked?: boolean;
					signedIn?: boolean;
					owner?: boolean;
				};
				if (data.board && !useCommunityStore.getState().activeBoardId) {
					// Opened from an address (a reply email): show its board beside it.
					useCommunityStore.setState({ activeBoardId: data.board.id, panelCollapsed: false });
				}
				if (res.status === 403 && data.locked && data.board) {
					// Not theirs to read: the board's sales page takes the thread's place.
					useCommunityStore.setState({ activeThreadId: null });
					void useCommunityStore.getState().load(true);
				} else if (res.ok && data.thread && data.board) {
					setLoaded({
						state: "open",
						thread: data.thread,
						board: data.board,
						posts: data.posts ?? [],
						refusal: data.refusal ?? null,
						owner: data.owner === true,
					});
				} else {
					setLoaded({ state: "missing" });
				}
			})
			.catch((e: unknown) => {
				if ((e as { name?: string })?.name !== "AbortError") setLoaded({ state: "missing" });
			});
		return () => controller.abort();
	}, [activeThreadId, threadVersion, base]);

	// A different thread starts from "Loading", not from the last one.
	useEffect(() => {
		setLoaded({ state: "loading" });
	}, [activeThreadId]);

	if (!activeThreadId) return null;
	const board = boards.find((b) => b.id === activeBoardId);
	const changed = () => {
		refreshThread();
		refreshList();
	};
	const gone = () => {
		refreshList();
		openThread(null);
	};
	const deleteThread = async (id: string) => {
		setModNote(null);
		setDeleting(true);
		try {
			await send(`${base}/community/threads/${encodeURIComponent(id)}`, "DELETE");
			gone();
		} catch (e) {
			setModNote(e instanceof Error && e.message.length > 3 ? e.message : t("thread.sendError"));
		} finally {
			setDeleting(false);
		}
	};
	const threadMod = async (action: string, body: Record<string, unknown>) => {
		setModNote(null);
		try {
			await moderate(action, body);
			changed();
		} catch (e) {
			setModNote(e instanceof Error ? e.message : t("thread.sendError"));
		}
	};

	return (
		<section
			data-tour="community-thread"
			aria-label={loaded.state === "open" ? loaded.thread.title : t("thread.loading")}
			className="absolute inset-0 z-21 flex flex-col overflow-hidden bg-background"
		>
			<div className="shrink-0 flex items-center gap-2 border-b border-border bg-background-secondary px-3 py-2">
				<p className="flex-1 min-w-0 truncate text-2 text-text-muted">
					{loaded.state === "open" ? loaded.board.title : (board?.title ?? "")}
				</p>
				{!isNew ? (
					<button type="button" onClick={changed} className={`${BUTTON} flex items-center gap-1 text-2`}>
						<RefreshCw size={14} aria-hidden="true" />
						{t("thread.refresh")}
					</button>
				) : null}
				<button type="button" onClick={() => openThread(null)} className={`${BUTTON} flex items-center gap-1 text-2`}>
					<X size={14} aria-hidden="true" />
					{t("thread.back")}
				</button>
			</div>
			<div className="flex-1 min-h-0 overflow-y-auto">
				<div className="mx-auto flex max-w-3xl flex-col gap-4 px-5 pt-8 pb-24">
					{isNew ? <NewThread board={board} /> : null}
					{!isNew && loaded.state === "loading" ? <p className="text-2 text-text-muted">{t("thread.loading")}</p> : null}
					{!isNew && loaded.state === "missing" ? <p className="text-2 text-text-muted">{t("thread.notFound")}</p> : null}
					{!isNew && loaded.state === "open" ? (
						<>
							<header className="flex flex-col gap-2">
								<h1 className="flex items-center gap-2 text-5 font-bold text-text-primary">
									{loaded.thread.pinned ? <Pin size={18} className="shrink-0 text-primary" aria-label={t("panel.pinned")} /> : null}
									{loaded.thread.closed ? <Lock size={18} className="shrink-0 text-text-muted" aria-label={t("panel.closed")} /> : null}
									<span>{loaded.thread.title}</span>
								</h1>
								{loaded.owner && !remote ? (
									<div role="group" aria-label={t("mod.label")} className="flex flex-wrap gap-1">
										<button
											type="button"
											className={BUTTON}
											onClick={() => void threadMod("updateThread", { id: loaded.thread.id, pinned: !loaded.thread.pinned })}
										>
											{loaded.thread.pinned ? t("mod.unpin") : t("mod.pin")}
										</button>
										<button
											type="button"
											className={BUTTON}
											onClick={() => void threadMod("updateThread", { id: loaded.thread.id, closed: !loaded.thread.closed })}
										>
											{loaded.thread.closed ? t("mod.reopen") : t("mod.close")}
										</button>
										<button
											type="button"
											className={BUTTON}
											onClick={() =>
												void threadMod("updateThread", { id: loaded.thread.id, hidden: loaded.thread.status !== "hidden" })
											}
										>
											{loaded.thread.status === "hidden" ? t("mod.showThread") : t("mod.hideThread")}
										</button>
										<button
											type="button"
											data-tour="community-delete-thread"
											aria-expanded={confirmDelete}
											className="flex items-center gap-1 rounded-md px-2 py-1 text-1 text-red-11 hover:bg-red-9/10"
											onClick={() => setConfirmDelete(true)}
										>
											<Trash2 size={12} aria-hidden="true" />
											{t("mod.deleteThread")}
										</button>
									</div>
								) : null}
								{confirmDelete ? (
									<div className="flex flex-wrap items-center gap-2 rounded-md bg-red-9/10 px-3 py-2 text-2">
										<span className="flex-1">{t("thread.deleteThreadConfirm")}</span>
										<button
											type="button"
											disabled={deleting}
											className="rounded-md bg-red-9 px-3 py-1 text-1 font-medium text-gray-1 hover:bg-red-10 disabled:opacity-50"
											onClick={() => void deleteThread(loaded.thread.id)}
										>
											{t("thread.confirm")}
										</button>
										<button type="button" className={BUTTON} onClick={() => setConfirmDelete(false)}>
											{t("thread.cancel")}
										</button>
									</div>
								) : null}
								{modNote ? (
									<p role="alert" className="text-2 text-red-11">
										{modNote}
									</p>
								) : null}
							</header>
							{loaded.posts.map((post, index) => (
								<PostCard
									key={`${post.id}:${post.edited_at ?? ""}:${post.status}`}
									post={post}
									first={index === 0}
									board={loaded.board}
									signedIn={loaded.refusal !== "signIn"}
									owner={loaded.owner && !remote}
									onChanged={changed}
									onThreadGone={gone}
								/>
							))}
							{pendingNote ? (
								<p role="status" className="rounded-md bg-amber-9/10 px-3 py-2 text-2 text-text-secondary">
									{t("thread.pendingNote")}
								</p>
							) : null}
							<div className="mt-2 border-t border-border pt-4">
								{loaded.refusal ? (
									<RefusalNote refusal={loaded.refusal} />
								) : (
									<ReplyBox
										threadId={loaded.thread.id}
										onPosted={(pending) => {
											setPendingNote(pending);
											changed();
										}}
									/>
								)}
							</div>
						</>
					) : null}
				</div>
			</div>
		</section>
	);
}
