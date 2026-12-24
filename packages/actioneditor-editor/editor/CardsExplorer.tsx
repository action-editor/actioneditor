"use client";

import { Loader2 } from "lucide-react";
import { useTranslations } from "use-intl";
import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { currentDownloadAsk, forgetDownloadDeclines, subscribeDownloadAsks } from "@/lib/browser-ai/download-consent";
import { buildCardGraph, type CardGraph, cardNodeId, cardTitle, type GraphCard, type GraphLink, graphSignposts, postNodeId, searchCards } from "@/lib/cards/graph";
import type { HubNote, HubsAnswer } from "@/lib/cards/signpost-index";
import type { CardsRunProgress, CardsRunResult } from "@/lib/cards/tab-run";
import type { CardKind, CardRole } from "@/lib/cards/types";
import type { LinkKind, RelatedNote } from "@/lib/clip/links/types";
import { isUnnamedVoice, SIGNPOSTS } from "@/lib/linking/registry";

const CardsGraph = lazy(() => import("./CardsGraph"));

export interface CardsFile {
	provider: string;
	fileId: string;
	sourceId?: string;
}

/** A card in another file, to open there. */
export interface CardsFileRef {
	provider: string;
	fileId: string;
	name?: string;
}

/**
 * Whether the view links this file's cards to other files' cards. A file on
 * this computer is related to every file here, in this tab
 * (services/local-card-index.ts), for a guest and an account alike: nothing
 * is asked of a server. A library file's cards show their own file.
 */
const linksAcrossFiles = (file: CardsFile) => file.provider === "Local";

export interface FileCards {
	cards: GraphCard[];
	links: GraphLink[];
	graph: CardGraph;
	labelled: boolean;
	refined: boolean;
}

/** `error` is the server's own text; `errorCode` one of ours (CardsReadError). */
type CardsState = { loading: boolean; error: string | null; errorCode?: "notOnDevice" | "readFailed"; data: FileCards | null };

/** An error of ours, by message key; the panel words it in the reader's language. */
class CardsReadError extends Error {
	constructor(readonly code: "notOnDevice" | "readFailed") {
		super(code);
	}
}

type CardsBody = { cards?: GraphCard[]; links?: GraphLink[]; labelled?: boolean; refined?: boolean };

/** A device-only file's cards are cut in this browser from what it holds; a library file's come from the server. */
export async function readCards(file: CardsFile): Promise<CardsBody> {
	if (file.provider === "Local") {
		const { readLocalCards } = await import("../services/cards-work");
		const set = await readLocalCards(file);
		if (!set) throw new CardsReadError("notOnDevice");
		return set;
	}
	const q = new URLSearchParams({ provider: file.provider, fileId: file.fileId, links: "1" });
	if (file.sourceId) q.set("sourceId", file.sourceId);
	const res = await fetch(`/api/cards?${q}`, { credentials: "same-origin" });
	const body = await res.json().catch(() => null);
	if (!res.ok) throw body?.error ? new Error(body.error) : new CardsReadError("readFailed");
	return body as CardsBody;
}

/** How many spoken cards have words and no summary, role or topics yet: what "Write them now" has left to write. */
export function unreadCardCount(cards: ReadonlyArray<Pick<GraphCard, "kind" | "labelled" | "text">>): number {
	return cards.filter((c) => c.kind === "speech" && !c.labelled && (c.text ?? "").trim()).length;
}

/** A file's cards and the links between them, read once per file and again on `reload`. */
export function useFileCards(file: CardsFile, enabled: boolean): CardsState & { reload: () => void } {
	const [state, setState] = useState<CardsState>({ loading: false, error: null, data: null });
	const [tick, setTick] = useState(0);
	const shown = useRef("");
	const { provider, fileId, sourceId } = file;
	const reload = useCallback(() => setTick((n) => n + 1), []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `tick` asks for the same file again
	useEffect(() => {
		if (!enabled) return;
		let gone = false;
		// A reload of the file on screen keeps its cards up until the new ones arrive.
		const key = `${provider}:${fileId}`;
		const again = shown.current === key;
		shown.current = key;
		setState((was) => (again && was.data ? was : { loading: true, error: null, data: null }));
		void readCards({ provider, fileId, sourceId })
			.then((body) => {
				if (gone) return;
				const cards = (body.cards ?? []).map((c) => ({ ...c, signposts: Array.isArray(c.signposts) ? c.signposts : [] }));
				const links = body.links ?? [];
				setState({ loading: false, error: null, data: { cards, links, graph: buildCardGraph(cards, links), labelled: body.labelled === true, refined: body.refined === true } });
			})
			.catch((err) => {
				// A reload that fails leaves the cards on screen as they were.
				if (!gone) setState((was) => (again && was.data ? was : err instanceof CardsReadError
								? { loading: false, error: null, errorCode: err.code, data: null }
								: { loading: false, error: err instanceof Error && err.message ? err.message : null, errorCode: err instanceof Error && err.message ? undefined : "readFailed", data: null }));
			});
		return () => {
			gone = true;
		};
	}, [enabled, provider, fileId, sourceId, tick]);
	return { ...state, reload };
}

export function clock(sec: number): string {
	const s = Math.max(0, Math.round(sec));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}` : `${m}:${String(s % 60).padStart(2, "0")}`;
}

/** The kinds of card, in filter order; each one's label is `kinds.<id>`. */
const KIND_FILTERS: CardKind[] = ["speech", "scene", "appearance", "text"];

/** Roles with a label (`roles.<id>`); "other" has none. */
const hasRoleLabel = (role: CardRole) => role !== "other";

const PAGE = 80;

function Status({ children }: { children: React.ReactNode }) {
	return <p className="py-4 text-center text-11px text-text-muted">{children}</p>;
}

/** One related card with every kind of link it has to the asked one. */
interface RelatedCard {
	note: RelatedNote["note"];
	kinds: LinkKind[];
	why: string[];
	sameFile: boolean;
}

/** The related list as cards: the entries of one card (one per kind) together, in the order the first of them came. */
function byCard(related: readonly RelatedNote[]): RelatedCard[] {
	const out = new Map<string, RelatedCard>();
	for (const r of related) {
		const id = r.note.id ?? `${r.note.provider}:${r.note.fileId}:${r.note.t0}-${r.note.t1}`;
		const had = out.get(id);
		if (had) {
			had.kinds.push(r.kind);
			had.why.push(r.why);
		} else out.set(id, { note: r.note, kinds: [r.kind], why: [r.why], sameFile: r.sameFile });
	}
	return [...out.values()];
}

/** Go to a card: seek when it is in this file, open its file at it when the view can. */
function cardOpener(file: CardsFile, onSeek: (sec: number) => void, onOpenFile?: (other: CardsFileRef, sec: number) => void) {
	return (other: { provider: string; fileId: string; fileName?: string; t0: number }) => {
		if (other.provider === file.provider && other.fileId === file.fileId) onSeek(other.t0);
		else onOpenFile?.({ provider: other.provider, fileId: other.fileId, name: other.fileName }, other.t0);
	};
}

/**
 * What relates to one card across the files on this computer: each related
 * card with its file, its time and why, from the tab's index. Opening it
 * seeks here or opens its own file.
 */
function CardRelated({
	file,
	card,
	onSeek,
	onOpenFile,
}: {
	file: CardsFile;
	card: GraphCard;
	onSeek: (sec: number) => void;
	onOpenFile?: (other: CardsFileRef, sec: number) => void;
}) {
	const t = useTranslations("editorPanelsA.cardsExplorer");
	const tr = useTranslations("clipIdeas.related");
	const [state, setState] = useState<{ loading: boolean; failed: boolean; cards: RelatedCard[]; analysed: number }>({ loading: true, failed: false, cards: [], analysed: 0 });
	const open = cardOpener(file, onSeek, onOpenFile);
	const { provider, fileId } = file;
	const { t0, t1 } = card;
	useEffect(() => {
		let gone = false;
		setState({ loading: true, failed: false, cards: [], analysed: 0 });
		void import("../services/local-card-index")
			.then(({ localRelated }) => localRelated({ provider, fileId, t0, t1 }, { limit: 12 }))
			.then((answer) => {
				if (!gone) setState({ loading: false, failed: false, cards: byCard(answer.related), analysed: answer.analysed });
			})
			.catch(() => {
				if (!gone) setState({ loading: false, failed: true, cards: [], analysed: 0 });
			});
		return () => {
			gone = true;
		};
	}, [provider, fileId, t0, t1]);

	if (state.loading) return <p className="mt-1 text-10px text-text-muted">{tr("looking")}</p>;
	if (state.failed) return <p className="mt-1 text-10px text-text-muted">{tr("loadFailed")}</p>;
	if (state.cards.length === 0) return <p className="mt-1 text-10px text-text-muted">{t("relatedNone", { files: state.analysed })}</p>;
	return (
		<ul className="mt-1.5 space-y-1 border-t border-border pt-1.5" data-cards-related>
			{state.cards.map((r) => {
				const where = r.sameFile ? tr("thisVideo") : (r.note.fileName ?? tr("anotherVideo"));
				const canOpen = r.sameFile || !!onOpenFile;
				const time = `${clock(r.note.t0)}–${clock(r.note.t1)}`;
				return (
					<li key={r.note.id ?? `${r.note.fileId}:${r.note.t0}`} className="rounded border border-border px-1.5 py-1" data-related-file={r.note.fileId}>
						<div className="flex flex-wrap items-center gap-1 text-10px text-text-muted">
							{r.kinds.map((kind) => (
								<span key={kind} className="rounded bg-primary/15 px-1 text-primary">
									{tr.has(`kinds.${kind}` as never) ? tr(`kinds.${kind}` as never) : kind}
								</span>
							))}
							{canOpen ? (
								<button type="button" onClick={() => open(r.note)} className="tabular-nums text-text-primary hover:underline">
									{time}
								</button>
							) : (
								<span className="tabular-nums text-text-primary">{time}</span>
							)}
							<span className="min-w-0 truncate">{where}</span>
						</div>
						{r.note.title || r.note.text ? <p className="mt-0.5 line-clamp-2 text-11px text-text-primary">{r.note.title || r.note.text}</p> : null}
						<p className="text-10px text-text-muted">{r.why.join(" ")}</p>
					</li>
				);
			})}
		</ul>
	);
}

/**
 * The signposts the files on this computer gather around (hubs), the ones in
 * the most files first; one opened lists its cards, spread over its files.
 */
function AcrossFiles({ file, onSeek, onOpenFile }: { file: CardsFile; onSeek: (sec: number) => void; onOpenFile?: (other: CardsFileRef, sec: number) => void }) {
	const t = useTranslations("editorPanelsA.cardsExplorer");
	const tr = useTranslations("clipIdeas.related");
	const [shown, setShown] = useState(false);
	const [answer, setAnswer] = useState<HubsAnswer | null>(null);
	const [failed, setFailed] = useState(false);
	const [hub, setHub] = useState<string | null>(null);
	const open = cardOpener(file, onSeek, onOpenFile);
	useEffect(() => {
		if (!shown) return;
		let gone = false;
		setFailed(false);
		void import("../services/local-card-index")
			.then(({ localHubs }) => localHubs({ max: 12, notes: 8 }))
			.then((next) => {
				if (!gone) setAnswer(next);
			})
			.catch(() => {
				if (!gone) setFailed(true);
			});
		return () => {
			gone = true;
		};
	}, [shown]);
	const picked = answer?.hubs.find((h) => `${h.kind}:${h.topic}` === hub) ?? null;
	const note = (n: HubNote) => {
		const here = n.provider === file.provider && n.fileId === file.fileId;
		const canOpen = here || !!onOpenFile;
		const time = clock(n.t0);
		return (
			<li key={n.id} className="flex items-baseline gap-1 text-10px text-text-muted" data-hub-note-file={n.fileId}>
				{canOpen ? (
					<button type="button" onClick={() => open(n)} className="shrink-0 tabular-nums text-text-primary hover:underline">
						{time}
					</button>
				) : (
					<span className="shrink-0 tabular-nums text-text-primary">{time}</span>
				)}
				<span className="min-w-0 truncate">
					{here ? tr("thisVideo") : (n.fileName ?? tr("anotherVideo"))}: {n.title || n.text}
				</span>
			</li>
		);
	};
	return (
		<div className="space-y-1">
			<button type="button" aria-expanded={shown} onClick={() => setShown((v) => !v)} className="text-10px text-text-secondary hover:text-text-primary">
				<span aria-hidden="true">{shown ? "▾" : "▸"}</span> {t("acrossFiles")}
			</button>
			{shown && !answer && !failed ? <p className="text-10px text-text-muted">{tr("looking")}</p> : null}
			{shown && failed ? <p className="text-10px text-text-muted">{tr("loadFailed")}</p> : null}
			{shown && answer && answer.hubs.length === 0 ? <p className="text-10px text-text-muted">{t("acrossFilesNone")}</p> : null}
			{shown && answer && answer.hubs.length > 0 ? (
				<div className="flex flex-wrap gap-1" data-cards-hubs>
					{answer.hubs.map((h) => {
						const id = `${h.kind}:${h.topic}`;
						return (
							<button
								key={id}
								type="button"
								aria-pressed={hub === id}
								onClick={() => setHub(hub === id ? null : id)}
								title={tr("topicTitle", { count: h.count, files: h.files })}
								className={`rounded-full border px-1.5 py-0.5 text-10px ${hub === id ? "border-primary/40 bg-primary/20 text-primary" : "border-border text-text-secondary hover:text-text-primary"}`}
							>
								{h.topic} · {h.count}
							</button>
						);
					})}
				</div>
			) : null}
			{shown && picked ? <ul className="space-y-0.5">{picked.notes.map(note)}</ul> : null}
		</div>
	);
}

/** The video as cards a person can search: what was said, each scene, each thing on screen. */
function CardsList({
	file,
	data,
	timeSec,
	onSeek,
	onOpenGraph,
	onOpenFile,
}: {
	file: CardsFile;
	data: FileCards;
	timeSec: number;
	onSeek: (sec: number) => void;
	onOpenGraph: (nodeId: string) => void;
	onOpenFile?: (other: CardsFileRef, sec: number) => void;
}) {
	const t = useTranslations("editorPanelsA.cardsExplorer");
	const signpostKind = (kind: string) => (t.has(`signpostKinds.${kind}` as never) ? t(`signpostKinds.${kind}` as never) : kind);
	const [q, setQ] = useState("");
	const [kind, setKind] = useState<CardKind>("speech");
	const [role, setRole] = useState<CardRole | "">("");
	const [post, setPost] = useState<string>("");
	const [shown, setShown] = useState(PAGE);
	/** The card whose links to other files are open (its graph node id). */
	const [relatedOf, setRelatedOf] = useState<string | null>(null);
	const across = linksAcrossFiles(file);
	const posts = useMemo(() => graphSignposts(data.graph).slice(0, 14), [data.graph]);
	const found = useMemo(() => searchCards(data.cards, { q, kinds: [kind], role: kind === "speech" ? role : "", post: kind === "speech" ? post : "" }), [data.cards, q, kind, role, post]);
	const counts = useMemo(() => {
		const out = new Map<CardKind, number>();
		for (const c of data.cards) out.set(c.kind, (out.get(c.kind) ?? 0) + 1);
		return out;
	}, [data.cards]);
	const roles = useMemo(() => [...new Set(data.cards.map((c) => c.role).filter((r): r is CardRole => !!r && r !== "other"))], [data.cards]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new search starts from the first page
	useEffect(() => setShown(PAGE), [q, kind, role, post]);

	const chip = (active: boolean) =>
		`rounded-md border px-1.5 py-0.5 text-10px ${active ? "border-primary/40 bg-primary/20 text-primary" : "border-border text-text-secondary hover:text-text-primary"}`;

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="space-y-1.5 border-b border-border px-4 py-2">
				<input
					type="search"
					value={q}
					onChange={(e) => setQ(e.target.value)}
					placeholder={t("searchPlaceholder")}
					aria-label={t("searchAria")}
					className="w-full rounded-md border border-border bg-background px-2 py-1 text-11px text-text-primary"
				/>
				<div className="flex flex-wrap gap-1">
					{KIND_FILTERS.filter((k) => (counts.get(k) ?? 0) > 0).map((k) => (
						<button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)} className={chip(kind === k)}>
							{t(`kinds.${k}` as never)} {counts.get(k)}
						</button>
					))}
				</div>
				{kind === "speech" && roles.length > 1 ? (
					<div className="flex flex-wrap gap-1">
						{roles.map((r) => (
							<button key={r} type="button" aria-pressed={role === r} onClick={() => setRole(role === r ? "" : r)} className={chip(role === r)}>
								{hasRoleLabel(r) ? t(`roles.${r}` as never) : null}
							</button>
						))}
					</div>
				) : null}
				{kind === "speech" && posts.length > 0 ? (
					<div className="flex flex-wrap gap-1">
						{posts.map((p) => (
							<button key={p.id} type="button" aria-pressed={post === p.id} onClick={() => setPost(post === p.id ? "" : p.id)} className={chip(post === p.id)} title={t("postTitle", { kind: signpostKind(p.post.kind), count: p.cards })}>
								{p.post.label}
							</button>
						))}
					</div>
				) : null}
				{across ? <AcrossFiles file={file} onSeek={onSeek} onOpenFile={onOpenFile} /> : null}
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto px-4 py-2">
				{found.length === 0 ? (
					<Status>{t("noMatches")}</Status>
				) : (
					<ul className="space-y-1.5">
						{found.slice(0, shown).map((card) => {
							const playing = timeSec >= card.t0 && timeSec < card.t1;
							const title = cardTitle(card);
							const node = cardNodeId(card);
							const relatedOpen = across && card.kind === "speech" && relatedOf === node;
							return (
								<li key={`${card.kind}:${card.t0}:${card.t1}:${card.label ?? ""}`} className={`rounded-md border p-2 ${playing ? "border-primary/50 bg-primary/10" : "border-border"}`}>
									<div className="flex items-center gap-1.5 text-10px text-text-muted">
										<button type="button" onClick={() => onSeek(card.t0)} className="tabular-nums text-text-primary hover:underline">
											{clock(card.t0)}–{clock(card.t1)}
										</button>
										{card.kind === "speech" && card.speaker != null ? <span>{card.signposts.find((s) => s.kind === "person" && s.key.startsWith("avatar:"))?.label ?? t("speaker", { number: card.speaker + 1 })}</span> : null}
										{card.role && hasRoleLabel(card.role) ? <span className="rounded bg-background-elevated px-1">{t(`roles.${card.role}` as never)}</span> : null}
										{card.kind === "speech" && across ? (
											<button type="button" aria-expanded={relatedOpen} onClick={() => setRelatedOf(relatedOpen ? null : node)} className="ml-auto text-primary hover:underline">
												{t("related")}
											</button>
										) : null}
										{card.kind === "speech" ? (
											<button type="button" onClick={() => onOpenGraph(node)} className={`${across ? "" : "ml-auto "}text-primary hover:underline`}>
												{t("openInGraph")}
											</button>
										) : null}
									</div>
									<button type="button" onClick={() => onSeek(card.t0)} className="mt-0.5 block w-full text-left text-11px text-text-primary">
										{card.summary ? <span className="font-medium">{card.summary}</span> : null}
										{card.summary && card.text ? <span className="mt-0.5 block text-text-secondary">{card.text.slice(0, 260)}{card.text.length > 260 ? "…" : ""}</span> : null}
										{!card.summary ? <span className="text-text-secondary">{title.slice(0, 320)}{title.length > 320 ? "…" : ""}</span> : null}
									</button>
									{card.kind === "speech" && card.signposts.length > 0 ? (
										<div className="mt-1 flex flex-wrap gap-1">
											{card.signposts
												.filter((s) => SIGNPOSTS[s.kind].chip && !isUnnamedVoice(s))
												.slice(0, 6)
												.map((s) => (
													<button
														key={`${s.kind}:${s.key}`}
														type="button"
														onClick={() => setPost(postNodeId(s))}
														className="rounded border border-border px-1 text-10px text-text-muted hover:text-text-primary"
														title={t("showUnder", { kind: signpostKind(s.kind) })}
													>
														{s.label}
													</button>
												))}
										</div>
									) : null}
									{relatedOpen ? <CardRelated file={file} card={card} onSeek={onSeek} onOpenFile={onOpenFile} /> : null}
								</li>
							);
						})}
					</ul>
				)}
				{found.length > shown ? (
					<button type="button" onClick={() => setShown((n) => n + PAGE)} className="mt-2 w-full rounded-md border border-border py-1 text-10px text-text-secondary hover:text-text-primary">
						{t("showMore", { count: found.length - shown })}
					</button>
				) : null}
			</div>
		</div>
	);
}

type CardsT = ReturnType<typeof useTranslations<"editorPanelsA.cardsExplorer">>;

/** The line a "Write them now" run leaves, or none (stopped, or nothing was written). "Make this file fully searchable" says the same. */
export function cardsWriteNote(t: CardsT, out: Pick<CardsRunResult, "stopped" | "unread" | "labelled">): string | null {
	return out.stopped
		? null
		: out.unread > 0
			? t("notePartial", { written: out.labelled, unread: out.unread })
			: out.labelled > 0
				? t("noteDone", { count: out.labelled })
				: null;
}

/** The step a cards run is on, in words. */
export function cardsWriteDoing(t: CardsT, p: CardsRunProgress | null): string {
	return !p
		? t("gettingReady")
		: p.step === "cuts"
			? p.total > 0
				? t("checkingCutsOf", { done: p.done, total: p.total })
				: t("checkingCuts")
			: t("writingSummaries", { done: p.done, total: p.total });
}

/** The line while the meaning model is not ready: how far its load is (a first download of about 313 MB, or the read of the kept copy). "Make this file fully searchable" says the same. */
export function meaningWaitLine(t: CardsT, model: number | null): string {
	return model !== null && model < 1 ? t("meaning.loading", { percent: Math.floor(model * 100) }) : t("meaning.gettingReady");
}

/** The line a "Make searchable by meaning" run leaves. "Make this file fully searchable" says the same. */
export function meaningRunNote(t: CardsT, out: { stored: number; cards?: number; waiting: number; kept?: "browser"; copiedTo?: string; notInSearch?: boolean }): string {
	return out.notInSearch ? t("meaning.notInSearch", { count: out.cards ?? out.stored }) : out.waiting > 0 ? t("meaning.partial", { made: out.cards ?? out.stored, left: out.waiting }) : out.kept === "browser" && out.copiedTo ? t("meaning.doneHereCopied", { count: out.cards ?? out.stored, place: out.copiedTo }) : t(out.kept === "browser" ? "meaning.doneHere" : "meaning.done", { count: out.cards ?? out.stored });
}

type WriterState = { running: boolean; progress: CardsRunProgress | null; where: string | null; status: string | null; note: string | null; error: string | null };

const IDLE: WriterState = { running: false, progress: null, where: null, status: null, note: null, error: null };

/**
 * The line above the cards while their summaries are unwritten: a button that
 * checks the cuts and writes them with this computer's own model, or with
 * ours when the device cannot and the plan allows. Each batch is saved as it
 * lands, so Stop (or leaving the view) keeps what was written.
 */
function CardsWriter({ file, unread, onChanged }: { file: CardsFile; unread: number; onChanged: () => void }) {
	const t = useTranslations("editorPanelsA.cardsExplorer");
	const [state, setState] = useState<WriterState>(IDLE);
	const stop = useRef<AbortController | null>(null);
	const local = file.provider === "Local";
	// biome-ignore lint/correctness/useExhaustiveDependencies: another file, or leaving the view, stops the run
	useEffect(() => {
		setState(IDLE);
		return () => stop.current?.abort();
	}, [file.provider, file.fileId]);

	const start = async () => {
		// A press is a new request: a model download refused a moment ago is asked about again.
		forgetDownloadDeclines();
		const ctl = new AbortController();
		stop.current = ctl;
		setState({ ...IDLE, running: true });
		const set = (patch: Partial<WriterState>) => {
			if (!ctl.signal.aborted) setState((was) => ({ ...was, ...patch }));
		};
		try {
			const { writeFileCards } = await import("../services/cards-work");
			const out = await writeFileCards(file, {
				signal: ctl.signal,
				onProgress: (progress) => {
					set({ progress, status: null });
					// Each saved batch shows up in the list as it lands.
					if (progress.step === "summaries" && progress.done > 0) onChanged();
				},
				onStatus: (status) => set({ status }),
				onWhere: (where, slow) =>
					set({
						where:
							where === "cloud"
								? local
									? t("where.cloudLocal")
									: t("where.cloud")
								: slow
									? t("where.slow")
									: t("where.device"),
					}),
			});
			if (ctl.signal.aborted) return;
			setState({ ...IDLE, note: cardsWriteNote(t, out) });
		} catch (err) {
			if (!ctl.signal.aborted) setState({ ...IDLE, error: err instanceof Error && err.message ? err.message : t("writeFailed") });
		} finally {
			if (stop.current === ctl) stop.current = null;
			onChanged();
		}
	};

	const doing = cardsWriteDoing(t, state.progress);
	return (
		<div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-4 py-1.5 text-10px text-text-muted" data-cards-writer>
			{state.running ? (
				<>
					<Loader2 size={11} className="animate-spin" />
					<span aria-live="polite">{state.status ?? doing}</span>
					<button
						type="button"
						onClick={() => {
							stop.current?.abort();
							setState(IDLE);
						}}
						className="rounded-md border border-border px-1.5 py-0.5 text-text-secondary hover:text-text-primary"
					>
						{t("stop")}
					</button>
					{state.where ? <span className="basis-full">{state.where}</span> : null}
				</>
			) : (
				<>
					<span>{state.error ?? state.note ?? t("unread", { count: unread })}</span>
					<button type="button" onClick={() => void start()} className="rounded-md border border-primary/40 bg-primary/20 px-1.5 py-0.5 text-primary hover:bg-primary/30">
						{state.error || state.note ? t("tryAgain") : t("writeNow")}
					</button>
				</>
			)}
		</div>
	);
}

const downloadQuestionUp = () => currentDownloadAsk() !== null;

/** `model`: how far the model's load is, 0 to 1; null before it starts. */
type MeaningRow = { waiting: number; running: boolean; done: number; total: number; model: number | null; note: string | null; error: string | null };

/**
 * The line above the cards while some have no meaning vector: a button that
 * makes them in this browser and saves them, so a search finds a card by
 * what it means and not only by its words. Nothing makes them without the
 * press. For a file on this computer they are made and kept here.
 */
function CardsMeaning({ file }: { file: CardsFile }) {
	const t = useTranslations("editorPanelsA.cardsExplorer");
	const tStatus = useTranslations("statusText.messages");
	// The model's download question is on screen: the run waits for the answer, and says so.
	const asking = useSyncExternalStore(subscribeDownloadAsks, downloadQuestionUp, () => false);
	const [row, setRow] = useState<MeaningRow | null>(null);
	const stop = useRef<AbortController | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: another file, or leaving the view, stops the run
	useEffect(() => {
		setRow(null);
		const ctl = new AbortController();
		void import("../services/cards-meaning")
			.then(({ readMeaningState }) => readMeaningState(file, ctl.signal))
			.then((s) => {
				if (!ctl.signal.aborted && s.on && s.waiting > 0) setRow({ waiting: s.waiting, running: false, done: 0, total: s.waiting, model: null, note: null, error: null });
			})
			// The row is an offer: a file whose state cannot be read shows none.
			.catch(() => {});
		return () => {
			ctl.abort();
			stop.current?.abort();
		};
	}, [file.provider, file.fileId]);

	if (!row) return null;
	const start = async () => {
		// A press is a new request: a download refused a moment ago is asked about again (Try again after Not now).
		forgetDownloadDeclines();
		const ctl = new AbortController();
		stop.current = ctl;
		setRow((was) => (was ? { ...was, running: true, done: 0, total: was.waiting, model: null, note: null, error: null } : was));
		try {
			const { makeFileMeaning } = await import("../services/cards-meaning");
			const out = await makeFileMeaning(file, {
				signal: ctl.signal,
				onProgress: (done, total) => {
					if (!ctl.signal.aborted) setRow((was) => (was ? { ...was, done, total } : was));
				},
				onModelProgress: (model) => {
					if (!ctl.signal.aborted) setRow((was) => (was ? { ...was, model } : was));
				},
			});
			if (ctl.signal.aborted) return;
			setRow((was) =>
				was ? { ...was, running: false, waiting: out.waiting, note: meaningRunNote(t, out) } : was,
			);
		} catch (err) {
			if (!ctl.signal.aborted) setRow((was) => (was ? { ...was, running: false, error: err instanceof Error && err.message ? err.message : t("meaning.failed") } : was));
		} finally {
			if (stop.current === ctl) stop.current = null;
		}
	};
	return (
		<div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-4 py-1.5 text-10px text-text-muted" data-cards-meaning>
			{row.running ? (
				<>
					<Loader2 size={11} className="animate-spin" />
					<span aria-live="polite">{row.done > 0 ? t("meaning.making", { done: row.done, total: row.total }) : asking ? tStatus("downloadWait") : meaningWaitLine(t, row.model)}</span>
					<button
						type="button"
						onClick={() => {
							stop.current?.abort();
							setRow((was) => (was ? { ...was, running: false } : was));
						}}
						className="rounded-md border border-border px-1.5 py-0.5 text-text-secondary hover:text-text-primary"
					>
						{t("stop")}
					</button>
					<span className="basis-full">{t("where.device")}</span>
				</>
			) : (
				<>
					<span>{row.error ?? row.note ?? t("meaning.waiting", { count: row.waiting })}</span>
					{row.waiting > 0 ? (
						<button type="button" onClick={() => void start()} className="rounded-md border border-primary/40 bg-primary/20 px-1.5 py-0.5 text-primary hover:bg-primary/30">
							{row.error || row.note ? t("tryAgain") : t("meaning.make")}
						</button>
					) : null}
				</>
			)}
		</div>
	);
}

/**
 * The Cards and Graph views of the source previewer. Both read the same
 * cards; a card in the list opens in the graph, a node in the graph seeks
 * the video. A file on this computer also links its cards to the other
 * files here: each card's related cards, and the hubs across files.
 */
export function CardsExplorer({
	file,
	view,
	onView,
	timeSec,
	onSeek,
	onPlayRange,
	onOpenFile,
}: {
	file: CardsFile;
	view: "cards" | "graph";
	onView: (view: "cards" | "graph") => void;
	timeSec: number;
	onSeek: (sec: number) => void;
	onPlayRange: (t0: number, t1: number) => void;
	/** Open another file at a time, for a related card there. Without it such cards are listed, not opened. */
	onOpenFile?: (other: CardsFileRef, sec: number) => void;
}) {
	const t = useTranslations("editorPanelsA.cardsExplorer");
	const { loading, error, errorCode, data, reload } = useFileCards(file, true);
	const [focus, setFocus] = useState<string | null>(null);

	if (loading) {
		return (
			<Status>
				<Loader2 size={12} className="mr-1 inline animate-spin" />
				{t("reading")}
			</Status>
		);
	}
	if (error) return <Status>{error}</Status>;
	if (errorCode) return <Status>{t(`errors.${errorCode}`)}</Status>;
	if (!data || data.cards.length === 0) return <Status>{t("noCards")}</Status>;

	const unread = unreadCardCount(data.cards);
	return (
		<div className="flex min-h-0 flex-1 flex-col">
			{unread > 0 ? <CardsWriter file={file} unread={unread} onChanged={reload} /> : null}
			<CardsMeaning file={file} />
			{view === "cards" ? (
				<CardsList
					file={file}
					data={data}
					timeSec={timeSec}
					onSeek={onSeek}
					onOpenFile={onOpenFile}
					onOpenGraph={(id) => {
						setFocus(id);
						onView("graph");
					}}
				/>
			) : data.graph.speech.length === 0 ? (
				<Status>{t("noTranscript")}</Status>
			) : (
				<Suspense fallback={<Status>{t("drawing")}</Status>}>
					<CardsGraph graph={data.graph} focusId={focus} onFocus={setFocus} timeSec={timeSec} onSeek={onSeek} onPlayRange={onPlayRange} />
				</Suspense>
			)}
		</div>
	);
}
