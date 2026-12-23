"use client";

import { CardsExplorer, type CardsFileRef } from "./CardsExplorer";
import { Loader2, Search, X } from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MediaSearchOutput, MomentHit } from "@/lib/media/search/types";
import {
	buildChapters,
	formatClock,
	type LabelKind,
	type MomentSnapshot,
	hasSavedBoxes,
	markStandingHits,
	momentRanges,
	type RangeWord,
	rangesForLabel,
	snapRangeToWords,
	suggestRanges,
	summarizeRange,
	type VisionOverview,
	type VisionRange,
	type VisionSelection,
} from "@/lib/source/vision/details-shape";
import { searchCloudFile } from "../services/file-moment-search";
import { LOCAL_PROVIDER } from "../services/local-vision";
import { WHOLE_SHARE } from "@/lib/media/search/coverage";
import { useObjectLabel } from "./use-object-label";
import { FullySearchableButton, type SearchableTranscribe } from "./FullySearchableButton";
import { speakersFileFor, useSourceVisionStatuses } from "./use-source-vision";
import { VisionIndexControl } from "./VisionIndexControl";
import { visionPasses, visionProgress } from "@/lib/source/vision/passes";
import type { VisionDetailsState } from "./use-vision-details";
import type { ReframeSize, ReframeState } from "@/lib/source/vision/reframe-options";
import { VISION_BOX_COLORS, type VisionBoxToggles } from "./VisionBoxOverlay";
import { type ReframeTrack, VisionReframeControls, VisionReframePanel } from "./VisionReframe";
import { type TimelineSpan, VisionTimeline } from "./VisionTimeline";

type Scope = "moment" | "whole" | "selection" | "cards" | "graph";
type Tab = "scene" | "people" | "objects" | "text" | "similar" | "reframe" | "suggested";

const MOMENT_LIMIT = 200;
const LIST_LIMIT = 60;

const TABS: Array<{ id: Tab; wholeOnly?: boolean }> = [
	{ id: "scene" },
	{ id: "people" },
	{ id: "objects" },
	{ id: "text" },
	{ id: "similar" },
	{ id: "reframe" },
	{ id: "suggested", wholeOnly: true },
];

/** Where a range matched, by the search's own source id. */
const MATCH_SOURCES = ["name", "transcript", "caption", "ocr", "object", "entity", "visual"] as const;
/** The suggestion groups lib builds, by id. */
const SUGGESTION_GROUPS = ["broll", "text", "tagged", "solo"] as const;
/** The index passes' states, as the overview stores them. */
const PASS_STATES = ["none", "running", "done", "failed", "partial", "skipped", "queued"] as const;

export type VisionClipRange = { startSec: number; endSec: number; text: string; title?: string };

type Results = {
	label: string;
	ranges: VisionRange[];
	note?: string;
	/** A search is still reading, or its looks-like job has not answered. */
	pending?: boolean;
};

function span(t0: number, t1: number): string {
	const from = formatClock(t0);
	const to = formatClock(Math.max(t0, t1));
	return from === to ? from : `${from}–${to}`;
}

const chipClass =
	"inline-flex max-w-full items-center gap-1 rounded-md border border-border px-1.5 py-0.5 text-left text-11px text-text-secondary hover:border-primary/50 hover:text-text-primary";

function Empty({ children }: { children: React.ReactNode }) {
	return <p className="text-11px text-text-muted">{children}</p>;
}

function Heading({ children }: { children: React.ReactNode }) {
	return <h4 className="mb-1 text-10px font-semibold uppercase tracking-wide text-text-muted">{children}</h4>;
}

function LabelList({
	labels,
	onPick,
}: {
	labels: ReadonlyArray<{ kind: LabelKind; label: string; count: number }>;
	onPick: (kind: LabelKind, label: string) => void;
}) {
	const t = useTranslations("editorPanelsB.visionWorkbench");
	const objectLabel = useObjectLabel();
	return (
		<div className="flex flex-wrap gap-1">
			{labels.slice(0, LIST_LIMIT).map((row) => (
				<button
					key={`${row.kind}:${row.label}`}
					type="button"
					onClick={() => onPick(row.kind, row.label)}
					title={t("showWhere")}
					className={chipClass}
				>
					<span className="truncate">{row.kind === "object" ? objectLabel(row.label) : row.label}</span>
					<span className="tabular-nums text-text-muted">{row.count}</span>
				</button>
			))}
		</div>
	);
}

/**
 * The previewer's workspace below a video: the timeline across the full width,
 * a search over the file, the selection's actions, and two columns, the
 * transcript and the vision results.
 *
 * Everything on the timeline and in the tabs is on the indexed file's own
 * clock (`timeSec`). The selection and the words are on the source clock, which
 * for a split source is that plus `timeOffsetSec`.
 */
export function VisionWorkbench({
	file,
	details,
	mediaDurationSec,
	snapshot,
	timeSec,
	timeOffsetSec,
	onSeek,
	onPlayRange,
	words,
	selection,
	onSelectionChange,
	transcript,
	rowControl,
	transcribeStep,
	clipRanges,
	addToTimeline,
	toggles,
	onTogglesChange,
	video,
	frame,
	sourceSize,
	reframe,
	onReframeChange,
	reframeTrack,
	onOpenFile,
}: {
	file: { provider: string; fileId: string; sourceId?: string; name: string; url?: string; contentType?: string };
	details: VisionDetailsState;
	/** The player's own length, shown until the file has been measured. */
	mediaDurationSec?: number | null;
	snapshot: MomentSnapshot;
	timeSec: number;
	timeOffsetSec: number;
	onSeek: (sec: number) => void;
	onPlayRange: (t0: number, t1: number) => void;
	words: readonly RangeWord[];
	selection: VisionSelection | null;
	onSelectionChange: (next: VisionSelection | null) => void;
	transcript: React.ReactNode;
	/** Kept in the index control's row: the Transcribe for a file on this computer. */
	rowControl?: React.ReactNode;
	/** The previewer's Transcribe for this file, for "Make this file fully searchable" to run as its first step. */
	transcribeStep?: SearchableTranscribe;
	clipRanges?: (ranges: VisionClipRange[]) => Promise<void>;
	addToTimeline?: (range: VisionClipRange) => Promise<void>;
	toggles: VisionBoxToggles;
	onTogglesChange: (next: VisionBoxToggles) => void;
	video: HTMLVideoElement | null;
	frame: ReframeSize | null;
	sourceSize: ReframeSize;
	reframe: ReframeState;
	onReframeChange: (next: ReframeState) => void;
	reframeTrack: ReframeTrack;
	/** Open another file at a time: a related card there, from the Cards view. */
	onOpenFile?: (other: CardsFileRef, sec: number) => void;
}) {
	const t = useTranslations("editorPanelsB.visionWorkbench");
	const objectLabel = useObjectLabel();
	const passState = (state: string) =>
		(PASS_STATES as readonly string[]).includes(state) ? t(`passStates.${state as (typeof PASS_STATES)[number]}`) : state;
	const sourceLabel = (source: string) =>
		(MATCH_SOURCES as readonly string[]).includes(source) ? t(`sources.${source as (typeof MATCH_SOURCES)[number]}`) : source;
	const coverageText = (share: number) =>
		share >= WHOLE_SHARE ? t("coverageWhole") : t("coverageShare", { percent: Math.max(1, Math.round(share * 100)) });
	const groupTitle = (group: { id: string; title: string }) =>
		(SUGGESTION_GROUPS as readonly string[]).includes(group.id)
			? t(`suggestionGroups.${group.id as (typeof SUGGESTION_GROUPS)[number]}`)
			: group.title;
	const { overview, loading, error, loadAround } = details;
	const [scope, setScope] = useState<Scope>("moment");
	const [tab, setTab] = useState<Tab>("scene");
	const [query, setQuery] = useState("");
	const [results, setResults] = useState<Results | null>(null);
	const [order, setOrder] = useState<"best" | "time">("best");
	const [checked, setChecked] = useState<Set<string>>(new Set());
	const [cursor, setCursor] = useState(-1);
	const [busy, setBusy] = useState(false);
	const [note, setNote] = useState<string | null>(null);
	const [confirmClip, setConfirmClip] = useState(false);
	const [similar, setSimilar] = useState<{ loading: boolean; moments: MomentHit[]; note?: string } | null>(null);
	// Under the side-by-side width the two sections take turns in one panel.
	const [stackedPane, setStackedPane] = useState<"transcript" | "vision">("transcript");
	// Counts the cards steps "Make this file fully searchable" has saved: the Cards view reads the file again.
	const [cardsTick, setCardsTick] = useState(0);
	const hasResults = results !== null;
	useEffect(() => {
		// Results land in the vision section, so a search shows them.
		if (hasResults) setStackedPane("vision");
	}, [hasResults]);
	const searchSeq = useRef(0);
	const isLocal = file.provider === LOCAL_PROVIDER;

	useEffect(() => {
		loadAround(timeSec);
	}, [loadAround, timeSec]);

	// A selection opens its own scope, and leaving it goes back to the moment.
	const hasSelection = selection != null;
	useEffect(() => {
		setScope((current) => (hasSelection ? "selection" : current === "selection" ? "moment" : current));
	}, [hasSelection]);
	useEffect(() => {
		if (scope !== "whole" && tab === "suggested") setTab("scene");
	}, [scope, tab]);

	const localSelection: TimelineSpan | null = selection
		? { t0: selection.startSec - timeOffsetSec, t1: selection.endSec - timeOffsetSec }
		: null;

	const localWords = useMemo(
		() => (timeOffsetSec ? words.map((w) => ({ ...w, start: w.start - timeOffsetSec, end: w.end - timeOffsetSec })) : words),
		[timeOffsetSec, words],
	);
	const suggestions = useMemo(() => (overview ? suggestRanges(overview, localWords) : []), [localWords, overview]);
	const chapters = useMemo(() => (overview ? buildChapters(overview.captions) : []), [overview]);
	const summary = useMemo(
		() => (overview && localSelection ? summarizeRange(overview, localSelection.t0, localSelection.t1) : null),
		[localSelection, overview],
	);
	const distinctCaptions = useMemo(() => {
		const groups = new Map<string, { caption: string; count: number; t: number }>();
		for (const row of overview?.captions ?? []) {
			const key = row.caption.toLowerCase();
			const held = groups.get(key);
			if (held) held.count += 1;
			else groups.set(key, { caption: row.caption, count: 1, t: row.t });
		}
		return [...groups.values()].sort((a, b) => b.count - a.count || a.t - b.t);
	}, [overview]);

	const orderedRanges = useMemo(() => {
		const ranges = results?.ranges ?? [];
		return order === "time" ? [...ranges].sort((a, b) => a.t0 - b.t0) : ranges;
	}, [order, results]);

	const highlights: readonly TimelineSpan[] = orderedRanges;

	const showRanges = useCallback((label: string, ranges: VisionRange[]) => {
		searchSeq.current += 1;
		setResults({ label, ranges, ...(ranges.length ? {} : { note: t("nothingSaved") }) });
		setOrder("time");
		setChecked(new Set());
		setCursor(-1);
		setConfirmClip(false);
	}, [t]);

	const pickLabel = useCallback(
		(kind: LabelKind, label: string) => {
			if (overview) showRanges(label, rangesForLabel(overview, { kind, label }));
		},
		[overview, showRanges],
	);
	const pickText = useCallback(
		(text: string) => {
			if (overview) showRanges(text, rangesForLabel(overview, { text }));
		},
		[overview, showRanges],
	);

	const runSearch = (event: React.FormEvent) => {
		event.preventDefault();
		const q = query.trim();
		if (!q) return;
		searchSeq.current += 1;
		const seq = searchSeq.current;
		const current = () => seq === searchSeq.current;
		setOrder("best");
		setChecked(new Set());
		setCursor(-1);
		setConfirmClip(false);
		setResults({ label: q, ranges: [], pending: true });
		if (isLocal) {
			void import("../services/local-vision")
				.then(({ searchLocalVision }) => searchLocalVision(file.fileId, q))
				.then((found) => {
					if (!current()) return;
					const ranges = momentRanges(markStandingHits([...found.spoken, ...found.visual], overview?.durationSec));
					setResults({
						label: q,
						ranges,
						...(found.note ? { note: found.note } : ranges.length ? {} : { note: t("nothingMatches") }),
					});
				})
				.catch((e: unknown) => {
					if (current()) setResults({ label: q, ranges: [], note: e instanceof Error ? e.message : t("searchFailed") });
				});
			return;
		}
		void searchCloudFile(
			{ q, provider: file.provider, fileId: file.fileId, momentLimit: MOMENT_LIMIT },
			{
				current,
				onHits: (hits) =>
					setResults((held) => ({
						...(held ?? { label: q }),
						label: q,
						ranges: momentRanges(hits),
						pending: held?.pending ?? false,
					})),
				onNote: (message) => setResults((held) => ({ ...(held ?? { label: q, ranges: [] }), note: message })),
				onVisualPending: (pending) =>
					setResults((held) => (held ? { ...held, pending } : held)),
			},
		)
			.then(() => {
				if (current()) setResults((held) => (held ? { ...held, pending: false } : held));
			})
			.catch(() => {
				if (current()) setResults((held) => ({ ...(held ?? { label: q, ranges: [] }), note: t("searchFailed"), pending: false }));
			});
	};

	const selectRange = useCallback(
		(range: { t0: number; t1: number; snippet?: string }) => {
			const startSec = range.t0 + timeOffsetSec;
			const endSec = range.t1 + timeOffsetSec;
			const snapped = snapRangeToWords(words, startSec, endSec);
			onSelectionChange({
				startSec: snapped.startSec,
				endSec: snapped.endSec,
				origin: "vision",
				...(range.snippet ? { snippet: range.snippet } : {}),
				...(snapped.snapped ? { unsnapped: { startSec, endSec } } : {}),
			});
			setNote(null);
		},
		[onSelectionChange, timeOffsetSec, words],
	);

	// N and P step through the listed ranges.
	useEffect(() => {
		if (orderedRanges.length === 0) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "n" && event.key !== "N" && event.key !== "p" && event.key !== "P") return;
			if (event.metaKey || event.ctrlKey || event.altKey) return;
			const target = event.target;
			if (target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) {
				return;
			}
			const step = event.key.toLowerCase() === "n" ? 1 : -1;
			setCursor((held) => {
				const next = (held + step + orderedRanges.length) % orderedRanges.length;
				const range = orderedRanges[next];
				if (range) onSeek(range.t0);
				return next;
			});
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onSeek, orderedRanges]);

	/** A clip's words: the transcript's when it has any, the best caption when nobody speaks over it. */
	const clipFor = useCallback(
		(startSec: number, endSec: number, snippet?: string, spoken?: string): VisionClipRange => {
			const said =
				spoken?.trim() ||
				words
					.filter((w) => w.end > startSec && w.start < endSec)
					.map((w) => w.text)
					.join(" ")
					.trim();
			const caption =
				snippet ||
				(overview
					? overview.captions.find((c) => c.end > startSec - timeOffsetSec && c.t < endSec - timeOffsetSec)?.caption
					: undefined) ||
				file.name;
			return { startSec, endSec, text: said || caption, title: (said || caption).slice(0, 80) };
		},
		[file.name, overview, timeOffsetSec, words],
	);

	const run = async (work: () => Promise<void>, done: string) => {
		setBusy(true);
		setNote(null);
		try {
			await work();
			setNote(done);
		} catch (e) {
			setNote(e instanceof Error ? e.message : t("didNotWork"));
		} finally {
			setBusy(false);
		}
	};

	const checkedRanges = orderedRanges.filter((r) => checked.has(`${r.t0}:${r.t1}`));

	const clipChecked = () => {
		if (!clipRanges) return;
		if (checkedRanges.length > 1 && !confirmClip) {
			setConfirmClip(true);
			return;
		}
		setConfirmClip(false);
		const ranges = checkedRanges.map((r) => {
			const snapped = snapRangeToWords(words, r.t0 + timeOffsetSec, r.t1 + timeOffsetSec);
			return clipFor(snapped.startSec, snapped.endSec, r.snippet);
		});
		void run(() => clipRanges(ranges), t("clipsAdded", { count: ranges.length }));
	};

	const watched = useMemo(() => [{ provider: file.provider, fileId: file.fileId }], [file.provider, file.fileId]);
	const { byKey: visionStatuses, refresh: refreshVisionStatus } = useSourceVisionStatuses(watched);
	const fileStatus = visionStatuses.get(`${file.provider}::${file.fileId}`) ?? null;
	const indexProgress = visionProgress(visionPasses(fileStatus));
	const indexFile = { provider: file.provider, fileId: file.fileId, url: file.url, name: file.name, contentType: file.contentType };
	// A pass finishing saved new rows, so the timeline and tabs read them.
	const doneCount = indexProgress.doneCount;
	const refreshDetails = details.refresh;
	const lastDone = useRef(doneCount);
	useEffect(() => {
		if (doneCount > lastDone.current) refreshDetails();
		lastDone.current = doneCount;
	}, [doneCount, refreshDetails]);

	const findSimilar = () => {
		const at = scope === "moment" ? timeSec : scope === "selection" && localSelection ? localSelection.t0 : null;
		const params = new URLSearchParams({ provider: file.provider, fileId: file.fileId });
		if (file.sourceId) params.set("sourceId", file.sourceId);
		if (at != null) params.set("tSec", String(at));
		setSimilar({ loading: true, moments: [] });
		// A file on this computer is compared with the other files here, in this
		// browser: the same people, the same look, stills that look alike.
		const found: Promise<MediaSearchOutput> = isLocal
			? import("../services/local-vision").then((m) => m.findSimilarLocal(file.fileId, { tSec: at }))
			: fetch(`/api/media/similar?${params.toString()}`, { credentials: "include" }).then((r) =>
					r.ok ? r.json() : Promise.reject(new Error(String(r.status))),
				);
		void found
			.then((body: MediaSearchOutput) => {
				const moments = Array.isArray(body.moments) ? body.moments : [];
				setSimilar({
					loading: false,
					moments,
					...(moments.length ? {} : { note: isLocal ? t("nothingSimilarLocal") : t("nothingSimilar") }),
				});
			})
			.catch(() => setSimilar({ loading: false, moments: [], note: t("similarFailed") }));
	};

	const indexed = overview != null && (overview.status.index !== "none" || overview.counts.moments > 0);
	const running = overview?.status.index === "running" || overview?.status.moments === "running";

	const passLine = overview
		? [
				t("passIndex", { state: passState(overview.status.index) }),
				t("passCaptions", { state: passState(overview.status.moments) }),
				t("passSegments", { state: passState(overview.status.segments) }),
				...(overview.status.speakers && overview.status.speakers !== "none"
					? [t("passSpeakers", { state: passState(overview.status.speakers) })]
					: []),
			].join(" · ")
		: "";

	const panel = () => {
		if (tab === "reframe") {
			return (
				<VisionReframePanel
					video={video}
					frame={frame}
					source={sourceSize}
					reframe={reframe}
					onChange={onReframeChange}
					track={reframeTrack}
					speakersStatus={fileStatus?.passes?.speakers ?? overview?.status.speakers}
					speakersFile={speakersFileFor(indexFile)}
					onSpeakersAsked={refreshVisionStatus}
					snapshot={snapshot}
					rows={details.rowsNear}
					timeSec={timeSec}
				/>
			);
		}
		if (!overview) {
			if (loading) {
				return (
					<p className="flex items-center gap-2 text-11px text-text-muted">
						<Loader2 size={12} className="animate-spin" />
						{t("loadingDetails")}
					</p>
				);
			}
			return <Empty>{error ?? t("noDetails")}</Empty>;
		}
		if (!indexed) {
			return (
				<div className="space-y-2">
					<Empty>{t("notIndexed")}</Empty>
					<VisionIndexControl
						file={indexFile}
						status={fileStatus}
						onAsked={refreshVisionStatus}
						noneLabel={t("indexThisVideo")}
						detailed
						extra={rowControl}
					/>
				</div>
			);
		}
		if (tab === "similar") {
			return (
				<div className="space-y-2">
					<button
						type="button"
						onClick={findSimilar}
						className="rounded-md border border-border px-2 py-1 text-11px text-text-secondary hover:text-text-primary"
					>
						{scope === "whole" ? t("findLikeVideo") : t("findLikeMoment")}
					</button>
					{isLocal ? <p className="text-10px text-text-muted">{t("looksLocal")}</p> : null}
					{similar?.loading ? (
						<p className="flex items-center gap-2 text-11px text-text-muted">
							<Loader2 size={12} className="animate-spin" />
							{t("looking")}
						</p>
					) : null}
					{similar?.note ? <Empty>{similar.note}</Empty> : null}
					<ul className="space-y-1">
						{similar?.moments.slice(0, LIST_LIMIT).map((m) => {
							const here = m.fileId === file.fileId;
							return (
								<li key={`${m.provider}:${m.fileId}:${m.t0}`}>
									<button
										type="button"
										disabled={!here}
										onClick={() => onSeek(m.t0)}
										className="w-full rounded-md px-1 py-0.5 text-left text-11px text-text-secondary enabled:hover:bg-background-elevated"
									>
										<span className="tabular-nums text-text-primary">{span(m.t0, m.t1)}</span>{" "}
										<span className="text-text-muted">{here ? t("thisVideo") : m.name}</span>
										{m.snippet ? <span className="block truncate">{m.snippet.replace(/\*\*/g, "")}</span> : null}
									</button>
								</li>
							);
						})}
					</ul>
				</div>
			);
		}
		if (scope === "moment") return momentPanel(snapshot);
		if (scope === "selection") return selectionPanel();
		return wholePanel(overview);
	};

	const momentPanel = (at: MomentSnapshot) => {
		if (tab === "scene") {
			if (!at.moment) return <Empty>{t("moment.noCaption")}</Empty>;
			const fields: Array<[string, string | undefined]> = [
				[t("moment.setting"), at.moment.setting],
				[t("moment.action"), at.moment.action],
				[t("moment.mood"), at.moment.mood],
				[t("moment.camera"), at.moment.camera],
			];
			return (
				<div className="space-y-2">
					<p className="text-13px font-medium leading-snug text-text-primary">{at.moment.caption}</p>
					<dl className="grid grid-cols-[56px_minmax(0,1fr)] gap-x-2 gap-y-1 text-11px">
						{fields.map(([name, value]) =>
							value ? (
								<div key={name} className="contents">
									<dt className="text-text-muted">{name}</dt>
									<dd className="text-text-secondary">{value}</dd>
								</div>
							) : null,
						)}
					</dl>
				</div>
			);
		}
		if (tab === "people") {
			const names = at.tags.filter((tag) => tag.kind === "person");
			const brands = at.tags.filter((tag) => tag.kind !== "person");
			return (
				<div className="space-y-2">
					<p className="text-12px text-text-primary">
						{t("moment.facesInFrame", { count: at.faces.length })}
					</p>
					{names.length ? (
						<div>
							<Heading>{t("namesRead")}</Heading>
							<LabelList labels={names.map((n) => ({ kind: n.kind, label: n.label, count: labelCount(overview, n.kind, n.label) }))} onPick={pickLabel} />
						</div>
					) : null}
					{brands.length ? (
						<div>
							<Heading>{t("logosProducts")}</Heading>
							<LabelList labels={brands.map((b) => ({ kind: b.kind, label: b.label, count: labelCount(overview, b.kind, b.label) }))} onPick={pickLabel} />
						</div>
					) : null}
					{!names.length && !brands.length ? <Empty>{t("moment.noNames")}</Empty> : null}
				</div>
			);
		}
		if (tab === "objects") {
			if (at.objects.length === 0) return <Empty>{t("moment.noObjects")}</Empty>;
			return (
				<ul className="space-y-0.5 text-11px">
					{at.objects.map((object, i) => (
						<li key={`${object.label}-${i}`} className="flex items-center justify-between gap-2">
							<button type="button" onClick={() => pickLabel("object", object.label)} className="truncate text-text-secondary hover:text-text-primary">
								{objectLabel(object.label)}
							</button>
							<span className="tabular-nums text-text-muted">{object.score.toFixed(2)}</span>
						</li>
					))}
				</ul>
			);
		}
		if (at.text.length === 0) return <Empty>{t("moment.noText")}</Empty>;
		return (
			<ul className="space-y-0.5 text-11px">
				{at.text.map((line, i) =>
					line.text ? (
						<li key={`${line.text}-${i}`} className="flex items-center justify-between gap-2">
							<button type="button" onClick={() => pickText(line.text as string)} className="min-w-0 break-words text-left text-text-secondary hover:text-text-primary">
								{line.text}
							</button>
							<span className="tabular-nums text-text-muted">{line.score.toFixed(2)}</span>
						</li>
					) : null,
				)}
			</ul>
		);
	};

	const selectionPanel = () => {
		if (!summary) return <Empty>{t("selection.prompt")}</Empty>;
		if (tab === "scene") {
			if (summary.captions.length === 0) return <Empty>{t("selection.noCaptions")}</Empty>;
			return (
				<ul className="space-y-1 text-11px">
					{summary.captions.slice(0, LIST_LIMIT).map((row) => (
						<li key={`${row.t}`}>
							<button type="button" onClick={() => onSeek(row.t)} className="w-full text-left text-text-secondary hover:text-text-primary">
								<span className="tabular-nums text-text-muted">{formatClock(row.t)}</span> {row.caption}
								{row.count > 1 ? <span className="text-text-muted"> ×{row.count}</span> : null}
							</button>
						</li>
					))}
				</ul>
			);
		}
		if (tab === "people") {
			const labels = summary.labels.filter((l) => l.kind !== "object");
			return (
				<div className="space-y-2">
					<p className="text-12px text-text-primary">
						{t("selection.faces", { count: summary.faces.max, stills: summary.faces.stills })}
					</p>
					{labels.length ? <LabelList labels={labels} onPick={pickLabel} /> : <Empty>{t("selection.noNames")}</Empty>}
				</div>
			);
		}
		if (tab === "objects") {
			const labels = summary.labels.filter((l) => l.kind === "object");
			return labels.length ? <LabelList labels={labels} onPick={pickLabel} /> : <Empty>{t("selection.noObjects")}</Empty>;
		}
		if (summary.text.length === 0) return <Empty>{t("selection.noText")}</Empty>;
		return (
			<ul className="space-y-0.5 text-11px">
				{summary.text.slice(0, LIST_LIMIT).map((line) => (
					<li key={line.text}>
						<button type="button" onClick={() => onSeek(line.t)} className="w-full break-words text-left text-text-secondary hover:text-text-primary">
							<span className="tabular-nums text-text-muted">{formatClock(line.t)}</span> {line.text}
						</button>
					</li>
				))}
			</ul>
		);
	};

	const wholePanel = (data: VisionOverview) => {
		if (tab === "scene") {
			return (
				<div className="space-y-3">
					<div>
						<Heading>{t("whole.summary")}</Heading>
						<p className="text-11px text-text-secondary">
							{t("whole.summaryLine", {
								duration: formatClock(data.durationSec),
								captions: data.counts.moments,
								distinct: data.counts.distinctCaptions,
								faces: data.counts.faces,
								objects: data.counts.objects,
								textLines: data.counts.textLines,
								tags: data.counts.tags,
							})}
						</p>
						<p className="mt-0.5 text-10px text-text-muted">{passLine}</p>
					</div>
					{chapters.length ? (
						<div>
							<Heading>{t("whole.chapters", { count: chapters.length })}</Heading>
							<ul className="space-y-1">
								{chapters.slice(0, LIST_LIMIT).map((chapter) => (
									<li key={chapter.t0} className="flex items-start gap-1 text-11px">
										<button type="button" onClick={() => onSeek(chapter.t0)} className="min-w-0 flex-1 text-left text-text-secondary hover:text-text-primary">
											<span className="tabular-nums text-text-muted">{span(chapter.t0, chapter.t1)}</span> {chapter.title}
										</button>
										<button
											type="button"
											onClick={() => selectRange({ t0: chapter.t0, t1: chapter.t1, snippet: chapter.title })}
											className="shrink-0 rounded border border-border px-1 text-10px text-text-muted hover:text-text-primary"
										>
											{t("select")}
										</button>
									</li>
								))}
							</ul>
						</div>
					) : null}
					{distinctCaptions.length ? (
						<div>
							<Heading>{t("whole.captionsRepeated")}</Heading>
							<ul className="space-y-1">
								{distinctCaptions.slice(0, LIST_LIMIT).map((row) => (
									<li key={row.caption}>
										<button type="button" onClick={() => onSeek(row.t)} className="w-full text-left text-11px text-text-secondary hover:text-text-primary">
											<span className="tabular-nums text-text-muted">×{row.count}</span> {row.caption}
										</button>
									</li>
								))}
							</ul>
						</div>
					) : (
						<Empty>{t("whole.noCaptions")}</Empty>
					)}
				</div>
			);
		}
		if (tab === "people") {
			const people = data.labels.filter((l) => l.kind === "person");
			const brands = data.labels.filter((l) => l.kind === "logo" || l.kind === "product");
			return (
				<div className="space-y-3">
					<p className="text-10px text-text-muted">{t("whole.namesNote")}</p>
					<div>
						<Heading>{t("whole.names")}</Heading>
						{people.length ? <LabelList labels={people} onPick={pickLabel} /> : <Empty>{t("whole.noNames")}</Empty>}
					</div>
					<div>
						<Heading>{t("logosProducts")}</Heading>
						{brands.length ? <LabelList labels={brands} onPick={pickLabel} /> : <Empty>{t("whole.noLogos")}</Empty>}
					</div>
				</div>
			);
		}
		if (tab === "objects") {
			const objects = data.labels.filter((l) => l.kind === "object");
			return objects.length ? <LabelList labels={objects} onPick={pickLabel} /> : <Empty>{t("whole.noObjects")}</Empty>;
		}
		if (tab === "suggested") {
			if (suggestions.length === 0) return <Empty>{t("whole.noSuggestions")}</Empty>;
			return (
				<div className="space-y-3">
					<p className="text-10px text-text-muted">{t("whole.suggestionsNote")}</p>
					{suggestions.map((group) => (
						<div key={group.id}>
							<Heading>{groupTitle(group)}</Heading>
							<button
								type="button"
								onClick={() => showRanges(groupTitle(group), [...group.ranges])}
								className="mb-1 text-10px text-primary hover:underline"
							>
								{t("whole.showOnTimeline", { count: group.ranges.length })}
							</button>
							<ul className="space-y-0.5">
								{group.ranges.map((range) => (
									<li key={`${range.t0}:${range.t1}`} className="flex items-start gap-1 text-11px">
										<button type="button" onClick={() => onSeek(range.t0)} className="min-w-0 flex-1 text-left text-text-secondary hover:text-text-primary">
											<span className="tabular-nums text-text-muted">{span(range.t0, range.t1)}</span>
											{range.snippet ? <span className="ml-1">{range.snippet}</span> : null}
										</button>
										<button
											type="button"
											onClick={() => selectRange(range)}
											className="shrink-0 rounded border border-border px-1 text-10px text-text-muted hover:text-text-primary"
										>
											{t("select")}
										</button>
									</li>
								))}
							</ul>
						</div>
					))}
				</div>
			);
		}
		if (data.text.length === 0) return <Empty>{t("whole.noText")}</Empty>;
		return (
			<ul className="space-y-0.5 text-11px">
				{data.text.slice(0, LIST_LIMIT).map((line) => (
					<li key={line.text} className="flex items-start justify-between gap-2">
						<button type="button" onClick={() => pickText(line.text)} className="min-w-0 break-words text-left text-text-secondary hover:text-text-primary">
							{line.text}
						</button>
						<span className="tabular-nums text-text-muted">{line.count}</span>
					</li>
				))}
			</ul>
		);
	};

	return (
		<div className="flex min-h-0 flex-col">
			{overview ? (
				<VisionTimeline
					overview={overview}
					mediaDurationSec={mediaDurationSec}
					timeSec={timeSec}
					onSeek={onSeek}
					selection={localSelection}
					highlights={highlights}
					onSelectionChange={(next) =>
						onSelectionChange(
							next
								? {
										startSec: next.t0 + timeOffsetSec,
										endSec: next.t1 + timeOffsetSec,
										origin: "timeline",
										...(selection?.snippet ? { snippet: selection.snippet } : {}),
									}
								: null,
						)
					}
				/>
			) : null}
			<div className="flex flex-wrap items-center gap-2 border-t border-border bg-background-secondary px-4 py-1.5">
				<form onSubmit={runSearch} className="flex min-w-ui-200 flex-1 items-center gap-1">
					<Search size={12} className="shrink-0 text-text-muted" />
					<input
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						onKeyDown={(e) => e.stopPropagation()}
						placeholder={t("searchPlaceholder")}
						aria-label={t("searchInside", { name: file.name })}
						className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-0.5 text-11px text-text-primary"
					/>
					<button type="submit" className="rounded-md border border-border px-2 py-0.5 text-10px text-text-secondary hover:text-text-primary">
						{t("search")}
					</button>
				</form>
				{overview ? (
					<div
						className="flex items-center gap-2 text-10px text-text-muted"
						title={
							hasSavedBoxes(overview)
								? t("boxesSaved", { sec: Math.round(overview.stepSec) })
								: t("boxesLive")
						}
					>
						<label className="inline-flex cursor-pointer items-center gap-1 font-medium text-text-secondary">
							<input
								type="checkbox"
								checked={toggles.on}
								onChange={(e) => onTogglesChange({ ...toggles, on: e.target.checked })}
							/>
							{t("boxes")}
						</label>
						{hasSavedBoxes(overview)
							? (["faces", "objects", "text", "appearance"] as const).map((key) => (
									<label key={key} className={`inline-flex items-center gap-1 capitalize ${toggles.on ? "cursor-pointer" : "opacity-50"}`}>
										<input
											type="checkbox"
											disabled={!toggles.on}
											checked={toggles[key]}
											onChange={(e) => onTogglesChange({ ...toggles, [key]: e.target.checked })}
											style={{ accentColor: VISION_BOX_COLORS[key] }}
										/>
										{t(`boxKinds.${key}`)}
									</label>
								))
							: null}
					</div>
				) : null}
				<VisionReframeControls
					reframe={reframe}
					onChange={onReframeChange}
					frame={frame}
					canTalk={reframeTrack.cuts.length > 0}
					onEnabled={() => {
						setTab("reframe");
						setStackedPane("vision");
					}}
				/>
			</div>
			{/* One press for everything this file still needs: the five single buttons stay where they are. */}
			<FullySearchableButton
				key={`${file.provider}:${file.fileId}`}
				file={file}
				indexFile={indexFile}
				status={fileStatus}
				speakersStatus={fileStatus?.passes?.speakers ?? overview?.status.speakers}
				transcribe={transcribeStep}
				refreshStatus={refreshVisionStatus}
				refreshDetails={refreshDetails}
				onCardsChanged={() => setCardsTick((n) => n + 1)}
			/>
			{indexed && (rowControl || (fileStatus && (indexProgress.phase === "partial" || indexProgress.phase === "running"))) ? (
				<div className="border-t border-border bg-background-secondary px-4 py-1.5">
					{fileStatus ? (
						<VisionIndexControl file={indexFile} status={fileStatus} onAsked={refreshVisionStatus} detailed extra={rowControl} />
					) : (
						rowControl
					)}
				</div>
			) : null}
			{transcript ? (
				<div className="flex gap-1 border-t border-border bg-background-secondary px-4 py-1.5 md:hidden">
					{(
						[
							["transcript", t("panes.transcript")],
							["vision", t("panes.vision")],
						] as const
					).map(([id, label]) => (
						<button
							key={id}
							type="button"
							data-tour={`preview-pane-${id}`}
							aria-pressed={stackedPane === id}
							onClick={() => setStackedPane(id)}
							className={`flex-1 rounded-md border px-2 py-1 text-1 ${
								stackedPane === id ? "border-primary/40 bg-primary/20 text-primary" : "border-border text-text-secondary hover:text-text-primary"
							}`}
						>
							{label}
						</button>
					))}
				</div>
			) : null}
			<div
				className={`grid min-h-0 border-t border-border bg-background-secondary ${transcript ? "md:grid-cols-2" : ""} ${
					// The graph needs room to be read; the other views keep the video in sight.
					scope === "graph" ? "h-[max(320px,40dvh)] md:h-[40vh]" : "h-[max(260px,32dvh)] md:h-[34vh]"
				}`}
			>
				{transcript ? (
					<div className={`${stackedPane === "transcript" ? "flex" : "hidden md:flex"} h-full min-h-0 min-w-0 flex-col md:border-r md:border-border`}>{transcript}</div>
				) : null}
				<div className={`${!transcript || stackedPane === "vision" ? "flex" : "hidden md:flex"} h-full min-h-0 min-w-0 flex-col`}>
					{results ? (
						<div className="flex min-h-0 flex-1 flex-col">
							<div className="flex items-center gap-1.5 px-4 py-2">
								<p className="min-w-0 flex-1 truncate text-11px font-medium text-text-primary">
									{results.pending ? <Loader2 size={11} className="mr-1 inline animate-spin" /> : null}
									{results.pending && orderedRanges.length === 0
										? t("searchingFor", { query: results.label })
										: results.pending
											? t("rangesSoFar", { count: orderedRanges.length, query: results.label })
											: t("rangesFor", { count: orderedRanges.length, query: results.label })}
								</p>
								<button
									type="button"
									onClick={() => setOrder(order === "best" ? "time" : "best")}
									className="rounded-md border border-border px-1.5 py-0.5 text-10px text-text-secondary hover:text-text-primary"
								>
									{order === "best" ? t("bestFirst") : t("byTime")}
								</button>
								<button
									type="button"
									aria-label={t("closeResults")}
									onClick={() => {
										searchSeq.current += 1;
										setResults(null);
										setConfirmClip(false);
									}}
									className="rounded p-0.5 text-text-muted hover:text-text-primary"
								>
									<X size={13} />
								</button>
							</div>
							{results.pending && orderedRanges.length > 0 ? (
								<p className="px-4 pb-1 text-10px text-text-muted">{t("stillLooking")}</p>
							) : null}
							{results.note ? <p className="px-4 pb-1 text-10px text-text-muted">{results.note}</p> : null}
							<ul className="min-h-0 flex-1 space-y-1 overflow-y-auto px-4 pb-2">
								{orderedRanges.map((range, i) => {
									const key = `${range.t0}:${range.t1}`;
									const sources = [...new Set(range.matchedOn.map((s) => sourceLabel(s)))];
									return (
										<li
											key={key}
											className={`rounded-md border p-1.5 text-11px ${i === cursor ? "border-primary/60" : "border-border"}`}
										>
											<div className="flex items-center gap-1.5">
												{clipRanges ? (
													<input
														type="checkbox"
														aria-label={t("choose", { span: span(range.t0, range.t1) })}
														checked={checked.has(key)}
														onChange={(e) => {
															setConfirmClip(false);
															setChecked((held) => {
																const next = new Set(held);
																if (e.target.checked) next.add(key);
																else next.delete(key);
																return next;
															});
														}}
													/>
												) : null}
												<button type="button" onClick={() => onSeek(range.t0)} className="tabular-nums text-text-primary hover:underline">
													{span(range.t0, range.t1)}
												</button>
												<span className="min-w-0 flex-1 truncate text-10px text-text-muted">
													{range.standing && typeof range.coverage === "number" ? `${coverageText(range.coverage)} · ` : ""}
													{sources.join(", ")}
												</span>
												<button
													type="button"
													onClick={() => onPlayRange(range.t0, range.t1)}
													className="rounded border border-border px-1 text-10px text-text-secondary hover:text-text-primary"
												>
													{t("play")}
												</button>
												<button
													type="button"
													onClick={() => selectRange(range)}
													className="rounded border border-border px-1 text-10px text-text-secondary hover:text-text-primary"
												>
													{t("select")}
												</button>
											</div>
											{range.snippet ? <p className="mt-0.5 text-text-secondary">{range.snippet.replace(/\*\*/g, "")}</p> : null}
										</li>
									);
								})}
							</ul>
							{clipRanges && checkedRanges.length > 0 ? (
								<div className="flex flex-wrap items-center gap-1.5 border-t border-border px-4 py-1.5">
									<button
										type="button"
										disabled={busy}
										onClick={clipChecked}
										className="rounded-md border border-primary/40 bg-primary/15 px-2 py-0.5 text-10px text-text-primary disabled:opacity-60"
									>
										{confirmClip ? t("confirmClips", { count: checkedRanges.length }) : t("clipSelected", { count: checkedRanges.length })}
									</button>
									<span className="text-10px text-text-muted">{t("eachClipGenerates")}</span>
								</div>
							) : null}
						</div>
					) : (
						<div className="flex min-h-0 flex-1 flex-col">
							<div className="flex flex-wrap items-center gap-1 px-4 pt-2">
								{(
									[
										["moment", t("scopes.moment")],
										["whole", t("scopes.whole")],
										["cards", t("scopes.cards")],
										["graph", t("scopes.graph")],
										...(selection ? ([["selection", t("scopes.selection")]] as const) : []),
									] as ReadonlyArray<readonly [Scope, string]>
								).map(([id, label]) => (
									<button
										key={id}
										type="button"
										aria-pressed={scope === id}
										onClick={() => setScope(id)}
										className={`rounded-md border px-2 py-0.5 text-10px ${
											scope === id ? "border-primary/40 bg-primary/20 text-primary" : "border-border text-text-secondary hover:text-text-primary"
										}`}
									>
										{label}
									</button>
								))}
								{running ? (
									<span className="ml-auto inline-flex items-center gap-1 text-10px text-text-muted">
										<Loader2 size={10} className="animate-spin" />
										{t("indexing")}
									</span>
								) : null}
							</div>
							{scope === "cards" || scope === "graph" ? (
								<div className="mt-1.5 flex min-h-0 flex-1 flex-col border-t border-border">
									<CardsExplorer key={cardsTick} file={file} view={scope} onView={setScope} timeSec={timeSec} onSeek={onSeek} onPlayRange={onPlayRange} onOpenFile={onOpenFile} />
								</div>
							) : (
								<>
									<div role="tablist" className="flex flex-wrap gap-2 border-b border-border px-4 pt-1.5">
										{TABS.filter((item) => !item.wholeOnly || scope === "whole").map((item) => (
											<button
												key={item.id}
												type="button"
												role="tab"
												aria-selected={tab === item.id}
												onClick={() => setTab(item.id)}
												className={`-mb-px border-b-2 pb-1 text-11px ${
													tab === item.id ? "border-primary text-text-primary" : "border-transparent text-text-muted hover:text-text-primary"
												}`}
											>
												{t(`tabs.${item.id}`)}
											</button>
										))}
									</div>
									<div className="min-h-0 flex-1 overflow-y-auto px-4 py-2">{panel()}</div>
								</>
							)}
						</div>
					)}
				</div>
			</div>
			{/* Below the panes and held at the dialog's bottom edge: above them, it pushed the
			    transcript down as a selection started, and the next click hit another word. */}
			<div className="sticky bottom-0 z-10 bg-background-secondary">
				{selection ? (
					<div data-tour="vision-selection" className="flex flex-wrap items-center gap-1.5 border-t border-border bg-amber-9/10 px-4 py-1.5 text-11px">
						<span className="tabular-nums text-text-primary">
							{selection.unsnapped
								? t("selectedSnapped", { span: span(selection.startSec, selection.endSec) })
								: t("selected", { span: span(selection.startSec, selection.endSec) })}
						</span>
						{selection.unsnapped ? (
							<button
								type="button"
								onClick={() => {
									const raw = selection.unsnapped;
									if (!raw) return;
									const { unsnapped: _unsnapped, ...rest } = selection;
									onSelectionChange({ ...rest, startSec: raw.startSec, endSec: raw.endSec });
								}}
								className="rounded-md border border-border px-1.5 py-0.5 text-10px text-text-secondary hover:text-text-primary"
							>
								{t("undoSnap")}
							</button>
						) : null}
						<button
							type="button"
							onClick={() => onPlayRange(selection.startSec - timeOffsetSec, selection.endSec - timeOffsetSec)}
							className="rounded-md border border-border px-1.5 py-0.5 text-10px text-text-secondary hover:text-text-primary"
						>
							{t("play")}
						</button>
						{clipRanges ? (
							<button
								type="button"
								disabled={busy}
								title={t("clipTitle")}
								onClick={() => {
									const range = clipFor(selection.startSec, selection.endSec, selection.snippet, selection.text);
									void run(() => clipRanges([range]), t("clipAdded"));
								}}
								className="rounded-md border border-primary/40 bg-primary/15 px-1.5 py-0.5 text-10px text-text-primary disabled:opacity-60"
							>
								{t("clip")}
							</button>
						) : null}
						{addToTimeline ? (
							<button
								type="button"
								disabled={busy}
								title={t("addTitle")}
								onClick={() => {
									const range = clipFor(selection.startSec, selection.endSec, selection.snippet, selection.text);
									void run(() => addToTimeline(range), t("addedToTimeline"));
								}}
								className="rounded-md border border-border px-1.5 py-0.5 text-10px text-text-secondary hover:text-text-primary disabled:opacity-60"
							>
								{t("addToTimeline")}
							</button>
						) : null}
						<button
							type="button"
							onClick={() => {
								onSelectionChange(null);
								setNote(null);
							}}
							className="rounded-md border border-border px-1.5 py-0.5 text-10px text-text-muted hover:text-text-primary"
						>
							{t("clear")}
						</button>
						{busy ? <Loader2 size={12} className="animate-spin text-text-muted" /> : null}
					</div>
				) : null}
				{note ? <p className="border-t border-border bg-background-secondary px-4 py-1 text-10px text-text-muted">{note}</p> : null}
			</div>
		</div>
	);
}

/** How often a label appears in the whole file, for the chip beside it. */
function labelCount(overview: VisionOverview | null, kind: LabelKind, label: string): number {
	const key = label.toLowerCase();
	return overview?.labels.find((row) => row.kind === kind && row.label.toLowerCase() === key)?.count ?? 1;
}
