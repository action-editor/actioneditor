/**
 * /admin → Community: the site
 * owner's boards, the posts waiting for approval, open reports, who is muted
 * or banned, and the two community settings. In English, like the Site and
 * Training panels.
 */

import { useCallback, useEffect, useId, useState } from "react";
import { COURSE_COLORS } from "@/lib/training/types";
import { AddRow, DeleteButton, Mover, move, SalesPageField } from "@/src/screens/admin-training";
import { CARD, INPUT, MUTED, SECONDARY } from "@/src/screens/install-setup";

interface AdminBoard {
	id: string;
	title: string;
	summary: string;
	/** Absent until the database has the column. */
	sales_page?: string;
	color: string | null;
	access: "open" | "locked";
	position: number;
	published: boolean;
}

interface PendingPost {
	id: string;
	thread_id: string;
	thread_title: string;
	author_id: string | null;
	author: string;
	body: string;
	created_at: string;
}

interface OpenReport {
	id: string;
	reason: string;
	created_at: string;
	reporter: string;
	post_id: string;
	post_status: string;
	thread_title: string;
	author_id: string | null;
	author: string;
	body: string;
}

interface Ban {
	id: string;
	user_id: string;
	board_id: string | null;
	name: string;
	reason: string;
	created_at: string;
}

interface Settings {
	approveFirstPost: boolean;
	replyEmails: boolean;
	actionEditorSource: boolean;
	learnRemotes: string[];
}

async function post(action: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
	const res = await fetch("/api/community/admin", {
		method: "POST",
		credentials: "same-origin",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ action, ...body }),
	});
	const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : `Not saved (${res.status}).`);
	return data;
}

function excerpt(text: string): string {
	const one = text.replace(/\s+/g, " ").trim();
	return one.length > 280 ? `${one.slice(0, 280)}…` : one;
}

export function CommunitySection() {
	const [boards, setBoards] = useState<AdminBoard[]>([]);
	const [pending, setPending] = useState<PendingPost[]>([]);
	const [reports, setReports] = useState<OpenReport[]>([]);
	const [bans, setBans] = useState<Ban[]>([]);
	const [settings, setSettings] = useState<Settings | null>(null);
	const [boardId, setBoardId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loaded, setLoaded] = useState(false);

	const reload = useCallback(async () => {
		const res = await fetch("/api/community/admin", { credentials: "same-origin" });
		const data = (await res.json().catch(() => ({}))) as {
			boards?: AdminBoard[];
			pending?: PendingPost[];
			reports?: OpenReport[];
			bans?: Ban[];
			settings?: Settings;
			error?: string;
		};
		if (!res.ok) {
			setError(data.error ?? `The community could not be read (${res.status}). Has the database been updated?`);
		} else {
			setBoards(data.boards ?? []);
			setPending(data.pending ?? []);
			setReports(data.reports ?? []);
			setBans(data.bans ?? []);
			setSettings(data.settings ?? null);
			setError(null);
		}
		setLoaded(true);
	}, []);

	useEffect(() => {
		void reload();
	}, [reload]);

	const run = useCallback(
		async (action: string, body: Record<string, unknown>) => {
			try {
				const out = await post(action, body);
				await reload();
				return out;
			} catch (e) {
				setError(e instanceof Error ? e.message : String(e));
				return null;
			}
		},
		[reload],
	);

	const board = boards.find((b) => b.id === boardId) ?? null;
	const boardName = (id: string | null) => (id ? (boards.find((b) => b.id === id)?.title ?? "a deleted board") : null);

	if (!loaded) return <p className={`mt-6 ${MUTED}`}>Loading…</p>;

	return (
		<section className="mt-6 flex flex-col gap-4" aria-labelledby="admin-community">
			<div>
				<h2 id="admin-community" className="text-4 font-semibold">
					Community
				</h2>
				<p className={`mt-1 ${MUTED}`}>
					Boards show as squares in the editor's Community section. Everyone sees a published board's square. On an open board
					anyone reads and any account posts. A locked board shows its sales page until someone unlocks it. Unpublished boards are seen only
					by this site's owners.
				</p>
			</div>
			{error && (
				<p role="alert" className="text-2 text-red-11">
					{error}
				</p>
			)}

			<div className="grid gap-4 md:grid-cols-[16rem_1fr]">
				<div className={`${CARD} flex flex-col gap-2 self-start`}>
					<h3 className="text-3 font-semibold">Boards</h3>
					<ol className="flex flex-col gap-1">
						{boards.map((b, i) => (
							<li key={b.id} className="flex items-center gap-1">
								<button
									type="button"
									onClick={() => setBoardId(b.id)}
									aria-current={b.id === boardId ? "true" : undefined}
									className={`flex-1 min-w-0 truncate rounded-md px-2 py-1 text-left text-2 ${
										b.id === boardId ? "bg-gray-a4 font-medium text-gray-12" : "text-gray-11 hover:bg-gray-a3"
									}`}
								>
									{b.title} · {b.access}
									{b.published ? "" : " · draft"}
								</button>
								<Mover
									onMove={(index, by) => {
										const next = move(boards, index, by);
										if (next) void run("reorderBoards", { ids: next.map((x) => x.id) });
									}}
									index={i}
									count={boards.length}
									name={b.title}
								/>
							</li>
						))}
					</ol>
					<AddRow
						label="New board title"
						onAdd={async (title) => {
							const out = await run("createBoard", { title });
							if (out && typeof out.id === "string") setBoardId(out.id);
						}}
					/>
				</div>
				<div className="flex flex-col gap-4 min-w-0">
					{board ? (
						<BoardEditor
							key={board.id}
							board={board}
							onSave={(patch) => run("updateBoard", { id: board.id, ...patch })}
							onDelete={async () => {
								if (await run("deleteBoard", { id: board.id })) setBoardId(null);
							}}
						/>
					) : (
						<p className={`${CARD} ${MUTED}`}>Choose a board, or add one. A new board starts as a locked draft.</p>
					)}
					{settings ? (
						<fieldset className={`${CARD} flex flex-col gap-2`}>
							<legend className="sr-only">Community settings</legend>
							<h3 className="text-3 font-semibold">Settings</h3>
							<label className="flex items-start gap-2 text-2">
								<input
									type="checkbox"
									className="mt-1"
									checked={settings.approveFirstPost}
									onChange={(e) => void run("settings", { approveFirstPost: e.target.checked })}
								/>
								<span>
									A new member's first post waits for approval
									<span className={`block ${MUTED}`}>
										Until one of their posts is approved, only they and the owners see what they write.
									</span>
								</span>
							</label>
							<label className="flex items-start gap-2 text-2">
								<input
									type="checkbox"
									className="mt-1"
									checked={settings.replyEmails}
									onChange={(e) => void run("settings", { replyEmails: e.target.checked })}
								/>
								<span>
									Email a thread's author when someone replies
									<span className={`block ${MUTED}`}>At most one email per thread an hour, with a link that turns them off.</span>
								</span>
							</label>
							<label className="flex items-start gap-2 text-2">
								<input
									type="checkbox"
									className="mt-1"
									checked={settings.actionEditorSource}
									onChange={(e) => void run("settings", { actionEditorSource: e.target.checked })}
								/>
								<span>
									Also show Action Editor's training and community
									<span className={`block ${MUTED}`}>
										Its courses and boards follow yours in the rail. Members open its free lessons as they are, and link their
										Action Editor account to open what they bought there or to post. Payments for it go to Action Editor.
									</span>
								</span>
							</label>
							<LearnRemotesField saved={settings.learnRemotes ?? []} onSave={(learnRemotes) => run("settings", { learnRemotes })} />
						</fieldset>
					) : null}
				</div>
			</div>

			<div className={`${CARD} flex flex-col gap-3`}>
				<h3 className="text-3 font-semibold">Waiting for approval ({pending.length})</h3>
				{pending.length === 0 ? <p className={MUTED}>Nothing is waiting.</p> : null}
				<ul className="flex flex-col gap-3">
					{pending.map((p) => (
						<li key={p.id} className="flex flex-col gap-1 rounded-md border border-gray-a4 p-3">
							<p className="text-2">
								<strong>{p.author}</strong> in <em>{p.thread_title}</em> · {new Date(p.created_at).toLocaleString()}
							</p>
							<p className={MUTED}>{excerpt(p.body)}</p>
							<div className="flex flex-wrap gap-2">
								<button type="button" className={SECONDARY} onClick={() => void run("approvePost", { id: p.id })}>
									Approve
								</button>
								<button type="button" className={SECONDARY} onClick={() => void run("hidePost", { id: p.id })}>
									Hide
								</button>
								{p.author_id ? (
									<button type="button" className={`${SECONDARY} text-red-11`} onClick={() => void run("ban", { user_id: p.author_id })}>
										Ban from the community
									</button>
								) : null}
							</div>
						</li>
					))}
				</ul>
			</div>

			<div className={`${CARD} flex flex-col gap-3`}>
				<h3 className="text-3 font-semibold">Reports ({reports.length})</h3>
				{reports.length === 0 ? <p className={MUTED}>No open reports.</p> : null}
				<ul className="flex flex-col gap-3">
					{reports.map((r) => (
						<li key={r.id} className="flex flex-col gap-1 rounded-md border border-gray-a4 p-3">
							<p className="text-2">
								<strong>{r.reporter}</strong> reported <strong>{r.author}</strong> in <em>{r.thread_title}</em>
								{r.post_status !== "visible" ? ` (${r.post_status})` : ""}
							</p>
							{r.reason ? <p className="text-2">“{r.reason}”</p> : null}
							<p className={MUTED}>{excerpt(r.body)}</p>
							<div className="flex flex-wrap gap-2">
								<button type="button" className={SECONDARY} onClick={() => void run("hidePost", { id: r.post_id })}>
									Hide the post
								</button>
								<button type="button" className={SECONDARY} onClick={() => void run("resolveReport", { id: r.id })}>
									Keep it (close the report)
								</button>
								{r.author_id ? (
									<button type="button" className={`${SECONDARY} text-red-11`} onClick={() => void run("ban", { user_id: r.author_id })}>
										Ban the author
									</button>
								) : null}
							</div>
						</li>
					))}
				</ul>
			</div>

			<div className={`${CARD} flex flex-col gap-3`}>
				<h3 className="text-3 font-semibold">Muted and banned ({bans.length})</h3>
				{bans.length === 0 ? <p className={MUTED}>Nobody.</p> : null}
				<ul className="flex flex-col gap-2">
					{bans.map((b) => (
						<li key={b.id} className="flex flex-wrap items-center gap-2 text-2">
							<span className="flex-1">
								<strong>{b.name}</strong> · {b.board_id ? `muted on ${boardName(b.board_id)}` : "banned from the community"}
								{b.reason ? ` · ${b.reason}` : ""}
							</span>
							<button type="button" className={SECONDARY} onClick={() => void run("liftBan", { id: b.id })}>
								Lift
							</button>
						</li>
					))}
				</ul>
			</div>
		</section>
	);
}

function BoardEditor({
	board,
	onSave,
	onDelete,
}: {
	board: AdminBoard;
	onSave: (patch: Record<string, unknown>) => Promise<unknown>;
	onDelete: () => void;
}) {
	const [title, setTitle] = useState(board.title);
	const [summary, setSummary] = useState(board.summary);
	const base = useId();
	return (
		<div className={`${CARD} flex flex-col gap-3`}>
			<div className="flex flex-col gap-1">
				<label htmlFor={`${base}-t`} className="text-2 font-medium">
					Board title
				</label>
				<input
					id={`${base}-t`}
					className={INPUT}
					value={title}
					maxLength={80}
					onChange={(e) => setTitle(e.target.value)}
					onBlur={() => title.trim() && title !== board.title && void onSave({ title })}
				/>
			</div>
			<div className="flex flex-col gap-1">
				<label htmlFor={`${base}-s`} className="text-2 font-medium">
					Summary
				</label>
				<textarea
					id={`${base}-s`}
					className={INPUT}
					rows={2}
					value={summary}
					maxLength={400}
					onChange={(e) => setSummary(e.target.value)}
					onBlur={() => summary !== board.summary && void onSave({ summary })}
				/>
			</div>
			<fieldset className="flex flex-col gap-1">
				<legend className="mb-1 text-2 font-medium">Who can read and post</legend>
				<label className="flex items-center gap-2 text-2">
					<input type="radio" name={`${base}-a`} checked={board.access === "open"} onChange={() => void onSave({ access: "open" })} />
					Open: anyone reads, any account posts
				</label>
				<label className="flex items-center gap-2 text-2">
					<input type="radio" name={`${base}-a`} checked={board.access === "locked"} onChange={() => void onSave({ access: "locked" })} />
					Locked: its square shows to everyone and opens the sales page; threads, titles too, need an unlock
				</label>
			</fieldset>
			{board.access === "locked" ? (
				<SalesPageField value={board.sales_page ?? ""} what="the threads" onSave={(body) => void onSave({ sales_page: body })} />
			) : null}
			<fieldset className="flex flex-wrap items-center gap-2">
				<legend className="mb-1 text-2 font-medium">Square color</legend>
				{COURSE_COLORS.map((c) => (
					<label key={c} className="flex items-center gap-1 text-2">
						<input type="radio" name={`${base}-c`} checked={board.color === c} onChange={() => void onSave({ color: c })} />
						{c}
					</label>
				))}
			</fieldset>
			<div className="flex flex-wrap items-center gap-3">
				<label className="flex items-center gap-2 text-2">
					<input type="checkbox" checked={board.published} onChange={(e) => void onSave({ published: e.target.checked })} />
					Published
				</label>
				<span className="flex-1" />
				<DeleteButton what="this board and all its threads" onDelete={onDelete} />
			</div>
		</div>
	);
}

/**
 * More sites whose training and community follow this site's own (the
 * `learnRemotes` setting, lib/learn/sources.ts): one address a line. Saved as
 * a whole; an address that is not a plain https site refuses the save.
 */
function LearnRemotesField({ saved, onSave }: { saved: string[]; onSave: (remotes: string[]) => Promise<unknown> }) {
	const savedText = saved.join("\n");
	const [text, setText] = useState(savedText);
	const [busy, setBusy] = useState(false);
	// What was saved elsewhere (or just now) replaces what is typed.
	useEffect(() => setText(savedText), [savedText]);
	const lines = text
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	const changed = lines.join("\n") !== savedText;
	return (
		<div className="flex flex-col gap-1 text-2">
			<label htmlFor="learn-remotes">Also show training and community from these sites</label>
			<textarea
				id="learn-remotes"
				className={INPUT}
				rows={Math.max(2, lines.length + 1)}
				placeholder="https://courses.example.com"
				value={text}
				onChange={(e) => setText(e.target.value)}
			/>
			<span className={MUTED}>
				One address a line, at most eight, each a site that runs this same app (https://its-name, nothing after it). Its courses and
				boards follow yours in the rail; members link an account there to open what they bought or to post, and payments for it go to
				that site. Only add sites you trust: what they publish is shown to your members.
			</span>
			<div>
				<button
					type="button"
					className={SECONDARY}
					disabled={!changed || busy}
					onClick={async () => {
						setBusy(true);
						await onSave(lines);
						setBusy(false);
					}}
				>
					Save sites
				</button>
			</div>
		</div>
	);
}
