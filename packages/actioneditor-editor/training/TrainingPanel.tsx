"use client";

/**
 * A course's panel beside the rail: its
 * lessons in order with a search box, a check on each finished lesson and a
 * lock on locked ones. Choosing a lesson fills the main area (LessonView);
 * a tour lesson, and every lesson of the built-in Tours course, runs over the
 * editor instead.
 */

import { CheckCircle2, ChevronLeft, Circle, Lock, PanelLeftClose, Search, X } from "lucide-react";
import { usePathname } from "@/src/web/navigation";
import { useTranslations } from "use-intl";
import { useEffect, useMemo, useState } from "react";
import { isRemoteLearnSource, remoteLearnSourceHost } from "@/lib/learn/sources";
import { learnApiBase } from "@/lib/learn/types";
import { courseHasLocked, type LessonListItem } from "@/lib/training/types";
import { LinkActionEditor } from "../access/LinkActionEditor";
import { matchesRoute } from "../tour/createTour";
import { getRegisteredTours } from "../tour/TourRegistry";
import { useTourWords } from "../tour/use-tour-words";
import { markTourLessonFinished, TOURS_COURSE_ID, tourLessonFinished, useTrainingStore } from "./training-store";

interface Row {
	id: string;
	title: string;
	summary: string;
	kind: LessonListItem["kind"];
	access: LessonListItem["access"];
	open: boolean;
	finished: boolean;
	published: boolean;
}

/** The built-in Tours course's lessons: the walkthroughs that fit this page. */
function useTourRows(pathname: string): [Row[], () => void] {
	const words = useTourWords();
	const [version, setVersion] = useState(0);
	// Tours register as their modules load; look again once the page has settled.
	useEffect(() => {
		const timer = window.setTimeout(() => setVersion((v) => v + 1), 500);
		return () => window.clearTimeout(timer);
	}, []);
	const rows = useMemo(() => {
		void version;
		return getRegisteredTours()
			.filter((tour) => matchesRoute(tour.config.routes, pathname))
			.map((tour) => ({
				id: tour.config.id,
				title: words.tour(tour.config.id, tour.config.label),
				summary: "",
				kind: "tour" as const,
				access: "free" as const,
				open: true,
				finished: tourLessonFinished(tour.config.id) || tour.isTourCompleted(),
				published: true,
			}));
	}, [pathname, words, version]);
	return [rows, () => setVersion((v) => v + 1)];
}

export function TrainingPanel() {
	const t = useTranslations("training");
	const tAccess = useTranslations("access");
	const pathname = usePathname() ?? "";
	const { courses, activeCourseId, activeLessonId, openLesson, selectCourse, setPanelCollapsed, setSalesOpen, owner, linked } = useTrainingStore();
	const [tourRows, refreshTourRows] = useTourRows(pathname);
	const [query, setQuery] = useState("");
	const [hits, setHits] = useState<{ id: string; course_id: string }[] | null>(null);

	const isTours = activeCourseId === TOURS_COURSE_ID;
	const course = courses.find((c) => c.id === activeCourseId);
	const rows: Row[] = isTours ? tourRows : (course?.lessons ?? []);
	const title = isTours ? t("toursTitle") : (course?.title ?? "");
	const summary = isTours ? t("toursSummary") : (course?.summary ?? "");

	// Search: tours match on their names here; a course asks the server, which also reads lesson text.
	useEffect(() => {
		setHits(null);
		const q = query.trim();
		if (!q || isTours || !course) return;
		const controller = new AbortController();
		const timer = window.setTimeout(() => {
			fetch(`${learnApiBase(course.source)}/training/search?q=${encodeURIComponent(q)}&course=${encodeURIComponent(course.id)}`, {
				credentials: "same-origin",
				signal: controller.signal,
			})
				.then((r) => (r.ok ? r.json() : { hits: [] }))
				.then((d: { hits?: { id: string; course_id: string }[] }) => setHits(d.hits ?? []))
				.catch(() => {});
		}, 250);
		return () => {
			controller.abort();
			window.clearTimeout(timer);
		};
	}, [query, isTours, course]);

	const shown = useMemo(() => {
		const q = query.trim().toLowerCase();
		if (!q) return rows;
		if (isTours) return rows.filter((r) => r.title.toLowerCase().includes(q));
		if (!hits) return rows.filter((r) => r.title.toLowerCase().includes(q));
		const ids = new Set(hits.map((h) => h.id));
		return rows.filter((r) => ids.has(r.id));
	}, [rows, query, hits, isTours]);

	if (!isTours && !course) return null;
	const done = rows.filter((r) => r.finished).length;

	const choose = (row: Row) => {
		if (isTours) {
			const tour = getRegisteredTours().find((x) => x.config.id === row.id);
			openLesson(null);
			markTourLessonFinished(row.id);
			refreshTourRows();
			tour?.startTour();
			return;
		}
		openLesson(row.id);
	};

	return (
		<div
			data-tour="training-panel"
			className="w-ui-320 shrink-0 h-full min-h-0 bg-background-secondary border-r border-border flex flex-col"
		>
			<div className="shrink-0 flex items-start gap-1 px-3 pt-3 pb-2 border-b border-border">
				<div className="flex-1 min-w-0">
					<h2 className="text-3 font-semibold text-text-primary truncate">{title}</h2>
					{summary ? <p className="text-1 text-text-muted mt-0.5 line-clamp-2">{summary}</p> : null}
					{rows.length ? (
						<p className="text-1 text-text-muted mt-1">{t("panel.progress", { done, total: rows.length })}</p>
					) : null}
					{course?.source && isRemoteLearnSource(course.source) ? (
						<div className="mt-2 flex flex-col gap-1">
							<p className="text-1 font-semibold uppercase tracking-wider text-primary">
								{remoteLearnSourceHost(course.source) ?? tAccess("fromActionEditor")}
							</p>
							<LinkActionEditor
								linked={linked[course.source] === true}
								source={course.source}
								compact
								onChanged={() => void useTrainingStore.getState().load(true)}
							/>
						</div>
					) : null}
				</div>
				<button
					type="button"
					title={t("panel.collapse")}
					aria-label={t("panel.collapse")}
					onClick={() => setPanelCollapsed(true)}
					className="p-1.5 rounded hover:bg-background-elevated text-text-secondary"
				>
					<PanelLeftClose size={14} />
				</button>
				<button
					type="button"
					title={t("panel.close")}
					aria-label={t("panel.close")}
					onClick={() => selectCourse(null)}
					className="p-1.5 rounded hover:bg-background-elevated text-text-secondary"
				>
					<X size={14} />
				</button>
			</div>
			<div className="shrink-0 flex flex-col gap-2 px-3 py-2">
				{courseHasLocked(course) ? (
					<button
						type="button"
						onClick={() => setSalesOpen(true)}
						className="flex items-center justify-center gap-2 rounded-md bg-primary px-3 py-1.5 text-2 font-medium text-primary-foreground hover:bg-primary/80"
					>
						<Lock size={14} aria-hidden="true" />
						{tAccess("sales.unlockCourse")}
					</button>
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
			</div>
			<ol className="flex-1 min-h-0 overflow-y-auto px-2 pb-3 flex flex-col gap-0.5">
				{shown.length === 0 ? (
					<li className="px-2 py-6 text-center text-2 text-text-muted">
						{query.trim() ? t("panel.noResults") : t("panel.noLessons")}
					</li>
				) : null}
				{shown.map((row) => {
					const active = !isTours && row.id === activeLessonId;
					return (
						<li key={row.id}>
							<button
								type="button"
								onClick={() => choose(row)}
								aria-current={active ? "true" : undefined}
								className={`w-full text-left flex items-start gap-2 rounded-md px-2 py-2 transition-colors ${
									active ? "bg-primary/15 text-text-primary" : "hover:bg-background-tertiary text-text-secondary"
								}`}
							>
								<span className="mt-0.5 shrink-0" aria-hidden="true">
									{!row.open ? (
										<Lock size={14} className="text-text-muted" />
									) : row.finished ? (
										<CheckCircle2 size={14} className="text-green-11" />
									) : (
										<Circle size={14} className="text-text-muted" />
									)}
								</span>
								<span className="flex-1 min-w-0">
									<span className="block text-2 font-medium text-text-primary truncate">{row.title}</span>
									<span className="block text-1 text-text-muted">
										{t(`kinds.${row.kind}`)}
										{row.access === "free" && !isTours ? ` · ${t("panel.free")}` : ""}
										{!row.open ? ` · ${t("panel.locked")}` : ""}
										{row.finished ? ` · ${t("panel.finished")}` : ""}
										{owner && !row.published ? ` · ${t("panel.draft")}` : ""}
									</span>
								</span>
							</button>
						</li>
					);
				})}
			</ol>
			{activeLessonId && !isTours ? (
				<div className="shrink-0 border-t border-border px-3 py-2">
					<button
						type="button"
						onClick={() => openLesson(null)}
						className="flex items-center gap-1 text-2 text-text-secondary hover:text-text-primary"
					>
						<ChevronLeft size={14} aria-hidden="true" />
						{t("lesson.back")}
					</button>
				</div>
			) : null}
		</div>
	);
}
