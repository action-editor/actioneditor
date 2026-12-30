"use client";

import { Button } from "@actioneditor/ui";
import { ChevronLeft, ChevronRight, ThumbsDown, ThumbsUp } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { changeIdea } from "@/lib/business/client";
import type { PlanIdea, Vote } from "@/lib/business/plan";
import { useFilmBy } from "@/lib/i18n/use-film-by";
import { FORMAT_IDS } from "@/lib/inspiration/format-taxonomy";
import { profilePlatformLabel } from "@/lib/social/typed-accounts";

const SHOW = ["open", "liked", "down", "made", "all"] as const;
type Show = (typeof SHOW)[number];
const FITS: Record<Show, (idea: PlanIdea) => boolean> = {
	open: (i) => i.vote !== -1,
	liked: (i) => i.vote === 1,
	down: (i) => i.vote === -1,
	made: (i) => i.usedAt !== null,
	all: () => true,
};
const FIELD = "h-8 rounded-md border border-border bg-background px-2 text-1 text-text-primary";

/** The ideas as cards in a row that scrolls sideways, to search, filter and vote on. */
export function IdeaCards({ ideas, onChange, onStart }: { ideas: PlanIdea[]; onChange: (ideas: PlanIdea[]) => void; onStart: (idea: PlanIdea) => void }) {
	const t = useTranslations("business");
	const filmBy = useFilmBy();
	const row = useRef<HTMLUListElement>(null);
	const [search, setSearch] = useState("");
	const [format, setFormat] = useState("");
	const [platform, setPlatform] = useState("");
	const [show, setShow] = useState<Show>("open");
	const [failed, setFailed] = useState(false);

	const batch = ideas.map((i) => i.id).join();
	// Chosen when the filter or the ideas change, not on a vote: a card does not leave from under the pointer.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `batch` stands for the ideas
	const shown = useMemo(() => {
		const words = search.toLowerCase().split(/\s+/).filter(Boolean);
		return new Set(
			ideas
				.filter((i) => FITS[show](i) && (!format || i.format === format) && (!platform || i.platform === platform))
				.filter((i) => words.every((w) => `${i.opening} ${i.style} ${i.why}`.toLowerCase().includes(w)))
				.map((i) => i.id),
		);
	}, [batch, search, format, platform, show]);
	const cards = ideas.filter((i) => shown.has(i.id));

	const vote = async (idea: PlanIdea, to: Vote) => {
		const next = idea.vote === to ? 0 : to;
		const set = (value: Vote) => onChange(ideas.map((i) => (i.id === idea.id ? { ...i, vote: value } : i)));
		setFailed(false);
		set(next);
		await changeIdea(idea.id, { vote: next }).catch(() => {
			set(idea.vote);
			setFailed(true);
		});
	};
	const start = (idea: PlanIdea) => {
		void changeIdea(idea.id, { used: true }).catch(() => undefined);
		onChange(ideas.map((i) => (i.id === idea.id ? { ...i, usedAt: new Date().toISOString() } : i)));
		onStart(idea);
	};
	const move = (by: 1 | -1) => {
		const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
		const el = row.current;
		el?.scrollBy({ left: by * Math.max(272, el.clientWidth * 0.8), behavior: calm ? "auto" : "smooth" });
	};
	const formats = FORMAT_IDS.filter((f) => ideas.some((i) => i.format === f));
	const platforms = [...new Set(ideas.map((i) => i.platform).filter(Boolean))];

	return (
		<div className="flex min-w-0 flex-col gap-2">
			<div className="flex flex-wrap items-center gap-2">
				<input type="search" value={search} onChange={(e) => setSearch(e.target.value)} aria-label={t("cards.search")} placeholder={t("cards.search")} className={`${FIELD} min-w-0 flex-1 basis-40`} />
				<select value={show} onChange={(e) => setShow(e.target.value as Show)} aria-label={t("cards.show")} className={FIELD}>
					{SHOW.map((s) => (
						<option key={s} value={s}>
							{t(`cards.shows.${s}`)}
						</option>
					))}
				</select>
				{formats.length > 1 ? (
					<select value={format} onChange={(e) => setFormat(e.target.value)} aria-label={t("cards.format")} className={FIELD}>
						<option value="">{t("cards.anyFormat")}</option>
						{formats.map((f) => (
							<option key={f} value={f}>
								{t(`formats.${f}`)}
							</option>
						))}
					</select>
				) : null}
				{platforms.length > 1 ? (
					<select value={platform} onChange={(e) => setPlatform(e.target.value)} aria-label={t("cards.platform")} className={FIELD}>
						<option value="">{t("cards.anyPlatform")}</option>
						{platforms.map((p) => (
							<option key={p} value={p}>
								{profilePlatformLabel(p)}
							</option>
						))}
					</select>
				) : null}
				<span className="ml-auto flex gap-1">
					<Button size="sm" variant="outline" aria-label={t("cards.back")} disabled={cards.length < 2} onClick={() => move(-1)}>
						<ChevronLeft size={16} aria-hidden />
					</Button>
					<Button size="sm" variant="outline" aria-label={t("cards.next")} disabled={cards.length < 2} onClick={() => move(1)}>
						<ChevronRight size={16} aria-hidden />
					</Button>
				</span>
			</div>
			{failed ? (
				<p role="alert" className="text-1 text-red-11">
					{t("cards.voteFailed")}
				</p>
			) : null}
			{cards.length ? (
				// biome-ignore lint/a11y/noNoninteractiveTabindex: a row that scrolls must be reachable to scroll it with the keys
				<ul ref={row} tabIndex={0} aria-label={t("plan.ideas")} className="flex snap-x gap-3 overflow-x-auto pb-2">
					{cards.map((idea) => (
						<li key={idea.id} data-idea className={`flex min-h-64 w-64 shrink-0 snap-start flex-col gap-1 rounded-lg border p-3 ${idea.vote === 1 ? "border-primary" : "border-border"}`}>
							<p className="break-words text-2 font-medium text-text-primary">“{idea.opening}”</p>
							<p className="break-words text-1 text-text-primary">{idea.style}</p>
							<p className="break-words text-1 text-text-secondary">{idea.why}</p>
							<p className="break-words text-1 text-text-secondary">
								{[idea.platform && profilePlatformLabel(idea.platform), idea.format && t(`formats.${idea.format}`), filmBy(idea.filmBy), idea.usedAt && t("cards.started")].filter(Boolean).join(" · ")}
							</p>
							{idea.sourceUrl ? (
								<a href={idea.sourceUrl} target="_blank" rel="noopener noreferrer" className="text-1 text-text-secondary underline underline-offset-2">
									{t("plan.source")}
								</a>
							) : null}
							<div className="mt-auto flex items-center gap-1 pt-2">
								<Button size="sm" className="mr-auto" aria-label={t("plan.startName", { opening: idea.opening })} onClick={() => start(idea)}>
									{t("plan.start")}
								</Button>
								<Button size="sm" variant={idea.vote === 1 ? "default" : "outline"} aria-pressed={idea.vote === 1} aria-label={t("cards.like", { opening: idea.opening })} onClick={() => void vote(idea, 1)}>
									<ThumbsUp size={14} aria-hidden />
								</Button>
								<Button size="sm" variant={idea.vote === -1 ? "default" : "outline"} aria-pressed={idea.vote === -1} aria-label={t("cards.dislike", { opening: idea.opening })} onClick={() => void vote(idea, -1)}>
									<ThumbsDown size={14} aria-hidden />
								</Button>
							</div>
						</li>
					))}
				</ul>
			) : (
				<p className="text-2 text-text-secondary">{t("cards.none")}</p>
			)}
		</div>
	);
}
