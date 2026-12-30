"use client";

import { useState } from "react";
import { useTranslations } from "use-intl";
import type { PostToApprove } from "@/lib/business/client-plan";
import { writeInHelp } from "@/lib/help/panel-queue";
import { useFilmBy } from "@/lib/i18n/use-film-by";
import { useIdeaVideoStore } from "./idea-video/idea-video-store";

const SHOWN = 3;

/** What there is to film on the pipeline's plan page, with what the client said of it. A button writes the request in the Director's box; the person sends it. */
export function PlanIdeas({ ideas, plan, pipelineId }: { ideas: PostToApprove[]; /** The plan's name, for whoever may change it: a video can be made of each idea. */ plan?: string; pipelineId: string }) {
	const t = useTranslations("pipelineSources.drawer.planLink");
	const words = useTranslations("business.plan");
	const filmBy = useFilmBy();
	const video = useTranslations("clientPlans.video");
	const open = useIdeaVideoStore((s) => s.open);
	const status = useTranslations("publicPages.planClient.review.status");
	const [all, setAll] = useState(false);
	if (ideas.length === 0) return null;
	return (
		<section aria-label={t("ideas")} className="space-y-1.5" data-plan-ideas>
			<h4 className="text-10px font-semibold text-text-secondary">{t("ideas")}</h4>
			<ul className="space-y-1.5">
				{(all ? ideas : ideas.slice(0, SHOWN)).map((idea) => (
					<li key={idea.opening} className="space-y-1 rounded border border-border bg-background-secondary p-2">
						<p className="break-words text-11px font-semibold leading-snug text-text-primary">{idea.opening}</p>
						{idea.style ? <p className="line-clamp-3 whitespace-pre-line break-words text-10px text-text-secondary">{idea.style}</p> : null}
						{idea.filmBy ? <p className="text-10px text-text-secondary">{filmBy(idea.filmBy)}</p> : null}
						<div className="flex flex-wrap items-center justify-end gap-2">
							<span className={`mr-auto text-10px font-medium ${idea.vote === 1 ? "text-emerald-11" : "text-amber-11"}`}>{idea.vote === 0 ? null : status(idea.vote === 1 ? "approved" : "rejected")}</span>
							{plan ? (
								<button
									type="button"
									aria-label={video("openName", { opening: idea.opening })}
									onClick={() => open({ plan, pipelineId, opening: idea.opening })}
									className="shrink-0 rounded border border-border px-2 py-1 text-10px font-semibold text-text-primary hover:bg-background-elevated"
								>
									{video("open")}
								</button>
							) : null}
							<button
								type="button"
								aria-label={words("startName", { opening: idea.opening })}
								onClick={() => writeInHelp(words("request", { opening: idea.opening, style: idea.style }))}
								className="shrink-0 rounded border border-border px-2 py-1 text-10px font-semibold text-text-primary hover:bg-background-elevated"
							>
								{words("start")}
							</button>
						</div>
					</li>
				))}
			</ul>
			{ideas.length > SHOWN ? (
				<button type="button" aria-expanded={all} onClick={() => setAll(!all)} className="text-10px text-primary hover:underline">
					{all ? t("fewer") : t("all", { count: ideas.length })}
				</button>
			) : null}
		</section>
	);
}
