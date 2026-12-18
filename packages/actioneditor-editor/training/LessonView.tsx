"use client";

/**
 * The open lesson, over the editor's main area: its video, its text, a tour to run, "Mark as finished" and the
 * lessons either side. A locked lesson shows its title and summary only.
 * The editor stays mounted underneath, so closing the lesson returns to it
 * as it was.
 */

import { ArrowLeft, ArrowRight, CheckCircle2, Circle, Lock, PlayCircle, X } from "lucide-react";
import { useTranslations } from "use-intl";
import { useCallback, useEffect, useState } from "react";
import { embedFor, embedSrc } from "@/lib/training/markdown";
import type { CourseRow, LessonRow, OpenLesson } from "@/lib/training/types";
import { isRemoteLearnSource } from "@/lib/learn/sources";
import { learnApiBase } from "@/lib/learn/types";
import { LinkActionEditor } from "../access/LinkActionEditor";
import { UnlockOffers } from "../access/UnlockOffers";
import { LessonBody } from "./LessonBody";
import { runLessonTour } from "./lesson-tour";
import { useTrainingStore } from "./training-store";

type Loaded =
	| { state: "loading" }
	| { state: "missing" }
	| { state: "locked"; lesson: Pick<LessonRow, "id" | "title" | "summary" | "kind">; course: CourseRow; signedIn: boolean }
	| { state: "open"; lesson: OpenLesson; course: CourseRow };

function VideoPlayer({ lesson, base }: { lesson: OpenLesson; base: string }) {
	const t = useTranslations("training.lesson");
	const [failed, setFailed] = useState(false);
	const video = lesson.video;
	if (!video) return null;
	if ("url" in video) {
		const embed = embedFor(video.url);
		if (embed && embed.kind !== "file") {
			return (
				<div className="aspect-video w-full overflow-hidden rounded-xl bg-black">
					<iframe
						src={embedSrc(embed)}
						title={lesson.title}
						className="h-full w-full"
						allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
						allowFullScreen
						referrerPolicy="strict-origin-when-cross-origin"
						sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
					/>
				</div>
			);
		}
	}
	const src = "url" in video ? video.url : `${base}/training/media/${lesson.id}`;
	return failed ? (
		<p className="rounded-xl bg-background-tertiary p-6 text-center text-2 text-text-muted">{t("videoError")}</p>
	) : (
		// biome-ignore lint/a11y/useMediaCaption: the lesson's author supplies the video
		<video
			key={src}
			src={src}
			controls
			preload="metadata"
			playsInline
			onError={() => setFailed(true)}
			className="w-full rounded-xl bg-black aspect-video"
		/>
	);
}

export function LessonView() {
	const t = useTranslations("training");
	const { activeLessonId, activeCourseId, courses, openLesson, setFinished, linked } = useTrainingStore();
	const source = courses.find((c) => c.id === activeCourseId)?.source;
	const remote = isRemoteLearnSource(source);
	const base = learnApiBase(source);
	const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
	// Bumped once an unlock is paid for: the lesson and the course list are read again.
	const [unlockedAt, setUnlockedAt] = useState(0);
	const onUnlocked = useCallback(() => {
		setUnlockedAt(Date.now());
		void useTrainingStore.getState().load(true);
	}, []);

	useEffect(() => {
		if (!activeLessonId) return;
		void unlockedAt;
		setLoaded({ state: "loading" });
		const controller = new AbortController();
		fetch(`${base}/training/lessons/${encodeURIComponent(activeLessonId)}`, { credentials: "same-origin", signal: controller.signal })
			.then(async (res) => {
				const data = (await res.json().catch(() => ({}))) as {
					lesson?: OpenLesson;
					course?: CourseRow;
					locked?: boolean;
					signedIn?: boolean;
				};
				if (res.status === 403 && data.locked && data.lesson && data.course) {
					setLoaded({ state: "locked", lesson: data.lesson, course: data.course, signedIn: data.signedIn === true });
				} else if (res.ok && data.lesson && data.course) {
					setLoaded({ state: "open", lesson: data.lesson, course: data.course });
				} else {
					setLoaded({ state: "missing" });
				}
			})
			.catch((e: unknown) => {
				if ((e as { name?: string })?.name !== "AbortError") setLoaded({ state: "missing" });
			});
		return () => controller.abort();
	}, [activeLessonId, unlockedAt, base]);

	if (!activeLessonId) return null;
	const course = courses.find((c) => c.id === activeCourseId);
	const list = course?.lessons ?? [];
	const index = list.findIndex((l) => l.id === activeLessonId);
	const prev = index > 0 ? list[index - 1] : null;
	const next = index >= 0 && index < list.length - 1 ? list[index + 1] : null;
	const finished = index >= 0 ? list[index].finished : false;

	return (
		<section
			data-tour="training-lesson"
			aria-label={loaded.state === "open" || loaded.state === "locked" ? loaded.lesson.title : t("lesson.loading")}
			className="absolute inset-0 z-21 flex flex-col overflow-hidden bg-background"
		>
			<div className="shrink-0 flex items-center gap-2 border-b border-border bg-background-secondary px-3 py-2">
				<p className="flex-1 min-w-0 truncate text-2 text-text-muted">{course?.title ?? ""}</p>
				<button
					type="button"
					onClick={() => openLesson(null)}
					className="flex items-center gap-1 rounded-md px-2 py-1 text-2 text-text-secondary hover:bg-background-tertiary hover:text-text-primary"
				>
					<X size={14} aria-hidden="true" />
					{t("lesson.back")}
				</button>
			</div>
			<div className="flex-1 min-h-0 overflow-y-auto">
				<article className="mx-auto flex max-w-3xl flex-col gap-5 px-5 pt-8 pb-24">
					{loaded.state === "loading" ? <p className="text-2 text-text-muted">{t("lesson.loading")}</p> : null}
					{loaded.state === "missing" ? <p className="text-2 text-text-muted">{t("lesson.notFound")}</p> : null}
					{loaded.state === "locked" ? (
						<>
							<h1 className="text-6 font-bold text-text-primary">{loaded.lesson.title}</h1>
							{loaded.lesson.summary ? <p className="text-3 text-text-secondary">{loaded.lesson.summary}</p> : null}
							<div className="flex flex-col items-center gap-3 rounded-xl border border-border bg-background-secondary p-8 text-center">
								<Lock size={28} className="text-text-muted" aria-hidden="true" />
								<p className="text-4 font-semibold text-text-primary">{t("lesson.lockedTitle")}</p>
								<p className="text-2 text-text-secondary">{t("lesson.lockedBody")}</p>
								<UnlockOffers
									target={`course:${loaded.course.id}`}
									signedIn={loaded.signedIn}
									onUnlocked={onUnlocked}
									source={source}
								/>
								{remote ? (
									<LinkActionEditor linked={source ? linked[source] === true : false} source={source} onChanged={onUnlocked} />
								) : !loaded.signedIn ? (
									<a href="/login" className="rounded-md bg-primary px-4 py-2 text-2 font-medium text-primary-foreground hover:bg-primary/80">
										{t("lesson.signIn")}
									</a>
								) : null}
							</div>
						</>
					) : null}
					{loaded.state === "open" ? (
						<>
							<header className="flex flex-col gap-1">
								<p className="text-1 font-semibold uppercase tracking-wider text-primary">{t(`kinds.${loaded.lesson.kind}`)}</p>
								<h1 className="text-6 font-bold text-text-primary">{loaded.lesson.title}</h1>
								{loaded.lesson.summary ? <p className="text-3 text-text-secondary">{loaded.lesson.summary}</p> : null}
							</header>
							<VideoPlayer lesson={loaded.lesson} base={base} />
							{loaded.lesson.kind === "tour" && loaded.lesson.tour_steps?.length ? (
								<button
									type="button"
									onClick={() => {
										const steps = loaded.lesson.tour_steps ?? [];
										openLesson(null);
										runLessonTour(loaded.lesson.id, steps);
									}}
									className="flex items-center justify-center gap-2 self-start rounded-md bg-primary px-4 py-2 text-2 font-medium text-primary-foreground hover:bg-primary/80"
								>
									<PlayCircle size={16} aria-hidden="true" />
									{t("lesson.startTour")}
								</button>
							) : null}
							{loaded.lesson.body ? <LessonBody markdown={loaded.lesson.body} title={loaded.lesson.title} /> : null}
						</>
					) : null}
					<footer className="mt-6 flex flex-wrap items-center gap-2 border-t border-border pt-4">
						{loaded.state === "open" ? (
							<button
								type="button"
								aria-pressed={finished}
								onClick={() => void setFinished(activeLessonId, !finished)}
								className={`flex items-center gap-2 rounded-md px-3 py-2 text-2 font-medium ${
									finished ? "bg-green-9/15 text-green-11" : "border border-border text-text-primary hover:bg-background-tertiary"
								}`}
							>
								{finished ? <CheckCircle2 size={16} aria-hidden="true" /> : <Circle size={16} aria-hidden="true" />}
								{finished ? t("lesson.finished") : t("lesson.markFinished")}
							</button>
						) : null}
						<span className="flex-1" />
						{prev ? (
							<button
								type="button"
								onClick={() => openLesson(prev.id)}
								className="flex items-center gap-1 rounded-md px-3 py-2 text-2 text-text-secondary hover:bg-background-tertiary"
							>
								<ArrowLeft size={14} aria-hidden="true" />
								{t("lesson.previous")}
							</button>
						) : null}
						{next ? (
							<button
								type="button"
								onClick={() => openLesson(next.id)}
								className="flex items-center gap-1 rounded-md bg-primary px-3 py-2 text-2 font-medium text-primary-foreground hover:bg-primary/80"
							>
								{t("lesson.next")}
								<ArrowRight size={14} aria-hidden="true" />
							</button>
						) : null}
					</footer>
				</article>
			</div>
		</section>
	);
}
