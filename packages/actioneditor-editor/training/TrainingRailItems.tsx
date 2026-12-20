"use client";

/**
 * The Training section's squares in the rail: Tours first, then this site's courses in order. A square opens its
 * course's panel, with its sales page when it has locked lessons (those
 * squares show a small lock); choosing the open one again folds or reopens the panel.
 * The site's owners also get a link to write training in /admin.
 */

import { Compass, ExternalLink, Loader2, Lock, PenLine } from "lucide-react";
import { useTranslations } from "use-intl";
import React, { useEffect } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@actioneditor/ui";
import { courseHasLocked } from "@/lib/training/types";
import { learnSourceName } from "@/lib/learn/sources";
import { gradient, RailSquare as Square, TIP } from "../editor/RailSquare";
import { TOURS_COURSE_ID, useTrainingStore } from "./training-store";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { PROJECT_HOME, PROJECT_HOME_HOST } from "@/lib/site/project-home";

export function TrainingRailItems({ onChoose }: { onChoose: () => void }) {
	const t = useTranslations("training");
	const tAccess = useTranslations("access");
	// "{title} ({source})" for another source's item; this site's own keep their title.
	const sourceLabel = (title: string, source: string | null) => (source ? tAccess("fromSourceLabel", { title, source }) : title);
	const { courses, loading, load, activeCourseId, panelCollapsed, selectCourse, setPanelCollapsed, owner } = useTrainingStore();

	useEffect(() => {
		void load();
	}, [load]);

	const choose = (id: string) => {
		if (activeCourseId === id) {
			// The chosen course again: fold its panel away, or bring it back.
			setPanelCollapsed(!panelCollapsed);
			return;
		}
		onChoose();
		selectCourse(id);
	};

	return (
		<div className="flex flex-col items-center gap-1 w-full min-h-0 overflow-y-auto overflow-x-hidden scrollbar-none py-1">
			<Square
				label={t("toursTitle")}
				anchor="training-tours"
				active={activeCourseId === TOURS_COURSE_ID}
				collapsed={activeCourseId === TOURS_COURSE_ID && panelCollapsed}
				onClick={() => choose(TOURS_COURSE_ID)}
			>
				<div className="w-8 h-8 rounded-lg bg-gradient-to-br from-gray-9 to-gray-11 flex items-center justify-center text-gray-1 shadow-sm">
					<Compass size={16} aria-hidden="true" />
				</div>
			</Square>
			{courses.map((course, index) => (
				// A course from another source is named with that source (`learnSourceName`, lib/learn/sources.ts); keep in step with CommunityRailItems.tsx.
				<Square
					key={course.id}
					label={sourceLabel(course.title, learnSourceName(course.source))}
					anchor="training-course"
					active={activeCourseId === course.id}
					collapsed={activeCourseId === course.id && panelCollapsed}
					onClick={() => choose(course.id)}
				>
					<div
						className={`relative w-8 h-8 rounded-lg bg-gradient-to-br ${gradient(course.color, index)} flex items-center justify-center text-gray-12 text-1 font-bold shadow-sm ${
							course.published ? "" : "opacity-60"
						}`}
					>
						{(course.title.charAt(0) || "C").toUpperCase()}
						{course.source ? (
							<span
								aria-hidden="true"
								className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-primary ring-2 ring-background-secondary"
							/>
						) : null}
						{courseHasLocked(course) ? (
							<span className="absolute -bottom-1 -right-1 w-3.5 h-3.5 rounded-full bg-background-secondary flex items-center justify-center">
								<Lock size={9} className="text-text-muted" aria-hidden="true" />
							</span>
						) : null}
					</div>
				</Square>
			))}
			{isClaudeArtifact() ? (
				// The Claude artifact cannot reach the site's courses: they open on the website, where they can be bought and watched.
				<Tooltip>
					<TooltipTrigger asChild>
						<a
							href={`${PROJECT_HOME}/app`}
							target="_blank"
							rel="noopener noreferrer"
							aria-label={t("onWebsite", { site: PROJECT_HOME_HOST.replace(/^www\./, "") })}
							className="shrink-0 w-9 h-9 rounded-lg flex items-center justify-center text-text-muted hover:text-text-primary hover:bg-background-tertiary"
						>
							<ExternalLink size={16} aria-hidden="true" />
						</a>
					</TooltipTrigger>
					<TooltipContent side="right" sideOffset={8} className={TIP}>
						{t("onWebsite", { site: PROJECT_HOME_HOST.replace(/^www\./, "") })}
					</TooltipContent>
				</Tooltip>
			) : null}
			{loading && !courses.length ? <Loader2 size={16} className="animate-spin text-text-muted my-2" aria-hidden="true" /> : null}
			{owner ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<a
							href="/admin?tab=training"
							aria-label={t("writeTraining")}
							className="shrink-0 w-9 h-9 rounded-lg flex items-center justify-center text-text-muted hover:text-text-primary hover:bg-background-tertiary"
						>
							<PenLine size={16} aria-hidden="true" />
						</a>
					</TooltipTrigger>
					<TooltipContent side="right" sideOffset={8} className={TIP}>
						{t("writeTraining")}
					</TooltipContent>
				</Tooltip>
			) : null}
		</div>
	);
}
