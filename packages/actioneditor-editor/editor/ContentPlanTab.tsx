"use client";

import { Button } from "@actioneditor/ui";
import { type ReactNode, useEffect, useState } from "react";
import { useFormatter, useLocale, useTranslations } from "use-intl";
import { KindScores } from "@/components/plans/post-study";
import { findAccounts, loadPlan, loadPosts, makePlan } from "@/lib/business/client";
import { kindsTell, type PlanIdea, type PlanState, type PostNumbers, planMarkdown } from "@/lib/business/plan";
import type { IndustryAccount } from "@/lib/business/profile";
import { useFilmBy } from "@/lib/i18n/use-film-by";
import { IdeaCards } from "./IdeaCards";
import { IndustryAccountRow } from "./IndustryAccountRow";
import { PostsPanel } from "./PostsPanel";

/** How often a page that did not start the plan, or lost its answer, asks whether it is there. */
const CHECK_MS = 10_000;

function Part({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section className="flex flex-col gap-2 border-t border-border pt-4">
			<h3 className="text-3 font-semibold text-text-primary">{title}</h3>
			{children}
		</section>
	);
}

/**
 * Research → Content Ideas, which a pipeline's Generate tab opens too: what works for the person and in
 * their market, then the ideas of their own plan (lib/business/plan.ts), made only when they press the
 * button. An idea's button writes the request in the Director's box; the person sends it.
 */
export function ContentPlanTab({
	state,
	onState,
	onFollow,
	onStart,
	onIndustry,
}: {
	state: PlanState;
	onState: (next: PlanState) => void;
	onFollow: (account: IndustryAccount) => Promise<void>;
	onStart: (request: string) => void;
	onIndustry: () => void;
}) {
	const t = useTranslations("business");
	const page = useTranslations("clientPlans.page");
	const format = useFormatter();
	const filmBy = useFilmBy();
	const locale = useLocale();
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState(false);
	const [saved, setSaved] = useState<"saving" | "saved" | "failed" | null>(null);
	const [numbers, setNumbers] = useState<PostNumbers | null>(null);
	const { plan, blocked } = state;
	const working = busy || state.running;

	useEffect(() => {
		if (busy || !state.running) return;
		const timer = setInterval(() => void loadPlan().then(onState, () => undefined), CHECK_MS);
		return () => clearInterval(timer);
	}, [busy, state.running, onState]);

	// Again with each new plan: what kind each post is comes with it.
	useEffect(() => void loadPosts(locale).then(setNumbers, () => undefined), [locale, state.madeAt]);

	const update = async () => {
		setBusy(true);
		setFailed(false);
		setSaved(null);
		try {
			// The accounts to watch are the industry's, found once for everyone in it. A plan can do without them.
			await findAccounts(state.industry, state.area).catch(() => null);
			onState(await makePlan(locale));
		} catch {
			// The answer may have been lost on the way while the plan is still being written, or is there.
			const now = await loadPlan().catch(() => null);
			if (now) onState(now);
			setFailed(!now || (!now.running && now.madeAt === state.madeAt));
		} finally {
			setBusy(false);
		}
	};

	/** The day is in the name, so a later plan is told from this one. */
	const filename = `content-ideas-${(state.madeAt ?? "").slice(0, 10)}.md`;
	const save = async () => {
		if (!plan) return;
		setSaved("saving");
		const markdown = planMarkdown(plan, {
			title: t("plan.title"),
			accounts: t("plan.reviews"),
			unread: t("plan.unread"),
			todo: page("todo"),
			watch: t("plan.watch"),
			ideas: t("plan.ideas"),
			rules: t("plan.rules"),
			source: t("plan.source"),
			filmBy,
		});
		const res = await fetch("/api/mcp/invoke", {
			method: "POST",
			credentials: "same-origin",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ tool: "source_create_document", args: { title: t("plan.title"), markdown, filename } }),
		}).catch(() => null);
		setSaved(res?.ok ? "saved" : "failed");
	};

	const request = (idea: PlanIdea) => t("plan.request", { opening: idea.opening, style: idea.style });
	/** What pages say, under the posts. */
	const notes = (all: Array<{ text: string; url: string }>) =>
		all.length ? (
			<ul className="flex list-disc flex-col gap-1 pl-4">
				{all.slice(0, 6).map((n) => (
					<li key={n.url + n.text} className="break-words text-1 text-text-primary">
						{n.text} {source(n.url)}
					</li>
				))}
			</ul>
		) : null;
	const source = (url: string) =>
		url ? (
			<a href={url} target="_blank" rel="noopener noreferrer" className="text-1 text-text-secondary underline underline-offset-2">
				{t("plan.source")}
			</a>
		) : null;

	return (
		<div data-content-plan className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
			<section className="flex flex-col gap-2">
				<h2 className="text-3 font-semibold text-text-primary">{t("plan.title")}</h2>
				<p className="text-2 text-text-secondary">{t("plan.about")}</p>
				{blocked ? (
					<p className="text-2 text-text-primary">{t(`plan.blocked.${blocked}`)}</p>
				) : null}
				<div className="flex flex-wrap items-center gap-2">
					{blocked === "industry" || blocked === "pages" ? (
						<Button size="sm" onClick={onIndustry}>
							{t("plan.toIndustry")}
						</Button>
					) : (
						<Button size="sm" disabled={working || blocked !== null} onClick={() => void update()}>
							{plan ? t("plan.update") : t("plan.make")}
						</Button>
					)}
					{plan ? (
						<Button size="sm" variant="outline" disabled={working || saved === "saving"} onClick={() => void save()}>
							{t("plan.save")}
						</Button>
					) : null}
					{state.madeAt ? <span className="text-1 text-text-secondary">{t("plan.madeOn", { date: format.dateTime(new Date(state.madeAt), { dateStyle: "medium" }) })}</span> : null}
				</div>
				<p role="status" className="text-2 text-text-primary empty:hidden">
					{working ? t("plan.working") : saved === "saving" ? t("saving") : saved === "saved" ? t("plan.saved", { name: filename }) : null}
				</p>
				{failed || saved === "failed" ? (
					<p role="alert" className="text-2 text-red-11">
						{failed ? t("plan.failed") : t("plan.saveFailed")}
					</p>
				) : null}
			</section>
			{numbers ? (
				<section className="grid gap-3 border-t border-border pt-4 sm:grid-cols-2">
					<PostsPanel title={t("posts.own")} which="own" numbers={numbers} onNumbers={setNumbers}>
						{notes(plan?.reviews.filter((x) => x.works).map((x) => ({ text: x.works, url: x.url })) ?? [])}
					</PostsPanel>
					<PostsPanel title={t("posts.market")} which="market" numbers={numbers} onNumbers={setNumbers}>
						{notes(state.market.map((m) => ({ text: m.what, url: m.sourceUrl })))}
					</PostsPanel>
				</section>
			) : null}
			{plan ? (
				<>
					{plan.kinds && kindsTell(plan.kinds) ? (
						<Part title={page("kinds")}>
							<p className="text-1 text-text-secondary">{page("kindsAbout")}</p>
							<ul className="flex flex-col gap-2">
								{plan.kinds.map((kind) => (
									<li key={kind.name} className="break-words rounded-lg border border-border p-3 text-1 text-text-primary">
										<p className="text-2 font-medium">{kind.name}</p>
										<KindScores kind={kind} />
										{kind.next ? <p className="font-medium text-(--brand-text)">{t(`kinds.next.${kind.next}`)}</p> : null}
									</li>
								))}
							</ul>
						</Part>
					) : null}
					{plan.todo?.length ? (
						<Part title={page("todo")}>
							<ol className="flex list-decimal flex-col gap-1 pl-5">
								{plan.todo.map((what) => (
									<li key={what} className="break-words text-2 text-text-primary">
										{what}
									</li>
								))}
							</ol>
						</Part>
					) : null}
					<Part title={t("plan.ideas")}>
						<p className="break-words text-2 text-text-primary">{plan.summary}</p>
						<IdeaCards ideas={plan.ideas} onChange={(ideas) => onState({ ...state, plan: { ...plan, ideas } })} onStart={(idea) => onStart(request(idea))} />
					</Part>
					<Part title={t("plan.reviews")}>
						<ul className="flex flex-col gap-2">
							{plan.reviews.map((r) => (
								<li key={r.url} className="rounded-lg border border-border p-3">
									<a href={r.url} target="_blank" rel="noopener noreferrer" className="break-all text-2 font-medium text-(--brand-text) underline underline-offset-2">
										{r.url.replace(/^https?:\/\/(www\.)?/, "")}
									</a>
									{r.read ? (
										<>
											<p className="break-words text-1 text-text-primary">{r.there}</p>
											{r.fix ? <p className="break-words text-1 font-medium text-text-primary">{t("plan.fix", { fix: r.fix })}</p> : null}
										</>
									) : (
										<p className="text-1 text-text-secondary">{t("plan.unread")}</p>
									)}
								</li>
							))}
						</ul>
					</Part>
					{plan.watch.length ? (
						<Part title={t("plan.watch")}>
							<ul className="flex flex-col gap-2">
								{plan.watch.map((w) => (
									<IndustryAccountRow key={w.id} account={w} why={w.why} onFollow={onFollow} />
								))}
							</ul>
						</Part>
					) : null}
					{plan.rules.length ? (
						<Part title={t("plan.rules")}>
							<ul className="flex flex-col gap-2">
								{plan.rules.map((r) => (
									<li key={r.rule} className="break-words text-2 text-text-primary">
										{r.rule} {source(r.sourceUrl)}
									</li>
								))}
							</ul>
							<p className="text-1 text-text-secondary">{t("plan.rulesNote")}</p>
						</Part>
					) : null}
					<p className="border-t border-border pt-4 text-1 text-text-secondary">{t("plan.useIt")}</p>
				</>
			) : null}
		</div>
	);
}
