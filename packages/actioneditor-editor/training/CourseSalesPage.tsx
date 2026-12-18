"use client";

/**
 * A course's sales page (../access/SalesPage.tsx), shown while the chosen
 * course has lessons the member may not open and no lesson is open. It lists
 * the lessons by title; the free ones open from here.
 */

import { Circle, Lock } from "lucide-react";
import { useTranslations } from "use-intl";
import { useCallback } from "react";
import { SalesPage } from "../access/SalesPage";
import { courseForSale, useTrainingStore } from "./training-store";

export function CourseSalesPage() {
	const t = useTranslations("training");
	const tAccess = useTranslations("access");
	const course = useTrainingStore(courseForSale);
	const linked = useTrainingStore((s) => s.linked);
	const openLesson = useTrainingStore((s) => s.openLesson);
	const setSalesOpen = useTrainingStore((s) => s.setSalesOpen);
	const onUnlocked = useCallback(() => {
		void useTrainingStore.getState().load(true);
	}, []);
	if (!course) return null;
	return (
		<SalesPage
			target={`course:${course.id}`}
			title={course.title}
			summary={course.summary}
			source={course.source}
			linked={course.source ? linked[course.source] === true : false}
			onUnlocked={onUnlocked}
			onClose={() => setSalesOpen(false)}
		>
			<section className="flex flex-col gap-2">
				<h2 className="text-4 font-semibold text-text-primary">{tAccess("sales.inside")}</h2>
				<ol className="flex flex-col divide-y divide-border rounded-xl border border-border">
					{course.lessons.map((lesson) => (
						<li key={lesson.id} className="flex items-start gap-2 px-3 py-2.5">
							<span className="mt-0.5 shrink-0 text-text-muted" aria-hidden="true">
								{lesson.open ? <Circle size={14} /> : <Lock size={14} />}
							</span>
							<span className="flex-1 min-w-0">
								{lesson.open ? (
									<button
										type="button"
										onClick={() => openLesson(lesson.id)}
										className="text-left text-2 font-medium text-primary underline underline-offset-2"
									>
										{lesson.title}
									</button>
								) : (
									<span className="text-2 font-medium text-text-primary">{lesson.title}</span>
								)}
								{lesson.summary ? <span className="block text-1 text-text-muted">{lesson.summary}</span> : null}
							</span>
							<span className="shrink-0 text-1 text-text-muted">{lesson.open ? t("panel.free") : t("panel.locked")}</span>
						</li>
					))}
				</ol>
			</section>
		</SalesPage>
	);
}
