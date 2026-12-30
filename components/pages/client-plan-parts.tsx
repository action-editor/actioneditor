"use client";

/**
 * The parts of a plan's research on a page (lib/pages/blocks/client-plan.ts): their posts, their
 * market's, which kinds of them work, who to learn from, ideas, what is theirs to do. What it says of posts and pages came from the web, so it is
 * shown as text, every address is a plain link, and a post is framed only by its own network
 * (lib/pages/embeds.ts). `page` props (title, sub) are the site owner's words.
 */

import { useFormatter, useTranslations } from "use-intl";
import { type ReactNode, useState } from "react";
import { HowBuilt, KindScores } from "@/components/plans/post-study";
import { helpFor, type PlanResearch } from "@/lib/business/client-plan";
import type { RankedPost } from "@/lib/business/plan";
import { useFilmBy } from "@/lib/i18n/use-film-by";
import { embedFor } from "@/lib/pages/embeds";
import { ideaVideoHref } from "@/lib/pages/plan-browser";
import type { BlockViewContext } from "@/lib/pages/types";
import { publicSite } from "@/lib/site/public-site";
import { profilePlatformLabel } from "@/lib/social/typed-accounts";
import { Embedded } from "./frame";

const NUMBERS = ["views", "likes", "comments", "shares"] as const;
/** Where a small business is usually looked for; the ones it gave no profile of are named. */
const PLACES = ["instagram", "facebook", "tiktok", "youtube", "linkedin"] as const;
const bare = (url: string) => url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");

export function Out({ href, children, inText = false }: { href: string; children: ReactNode; inText?: boolean }) {
	return (
		<a href={href} className={inText ? "ael-cp-in" : undefined} target="_blank" rel="noopener noreferrer nofollow">
			{children}
		</a>
	);
}

function Post({ post, embedded }: { post: RankedPost; embedded: boolean }) {
	const t = useTranslations("business.posts");
	const plan = useTranslations("business.plan");
	const embed = embedded && post.url ? embedFor(post.url) : null;
	const words = post.text || t("untitled");
	return (
		<li className="ael-cp-post">
			<div className="ael-cp-post-top">
				<p className="ael-cp-small">{[profilePlatformLabel(post.platform), post.account, post.kind].filter(Boolean).join(" · ")}</p>
				{post.times === null ? null : <p className="ael-cp-times">{t("times", { times: post.times })}</p>}
				<p className="ael-cp-small">{NUMBERS.flatMap((n) => (post[n] === null ? [] : [t(n, { count: post[n] ?? 0 })])).join(" · ")}</p>
			</div>
			{embed ? <Embedded embed={embed} title={words.slice(0, 120)} /> : <p className="ael-cp-words">{post.url ? <Out href={post.url}>{words}</Out> : words}</p>}
			{post.times === null && post.sourceUrl ? (
				<p className="ael-cp-small">
					{t("web")} <Out inText href={post.sourceUrl}>{plan("source")}</Out>
				</p>
			) : null}
			{post.built ? <HowBuilt built={post.built} className="ael-cp-script" /> : null}
		</li>
	);
}

/** Which kinds of post work for them and for others, by the numbers of five posts or more. */
function Kinds({ plan, max }: { plan: PlanResearch; max: number }) {
	const t = useTranslations("business.kinds");
	return (
		<ul className="ael-cp-watch">
			{(plan.report.kinds ?? []).slice(0, max).map((kind) => (
				<li key={kind.name}>
					<div>
						<h3>{kind.name}</h3>
						{kind.next ? <p className="ael-cp-next">{t(`next.${kind.next}`)}</p> : null}
					</div>
					<div>
						<KindScores kind={kind} />
					</div>
				</li>
			))}
		</ul>
	);
}

function Summary({ plan }: { plan: PlanResearch }) {
	const t = useTranslations("clientPlans.page");
	const { report } = plan;
	const pages = [plan.website, ...plan.accounts.map((a) => a.profileUrl)].filter(Boolean);
	const facts = [
		[report.ownPosts.length + report.marketPosts.length, "postsCount"],
		[report.watch?.length ?? 0, "watchCount"],
		[report.ideas.length, "ideasCount"],
	] as const;
	return (
		<div className="ael-cp-summary">
			<div>
				<p className="ael-cp-lead">{report.summary}</p>
				{report.audience ? <p className="ael-cp-for">{t("audience", { audience: report.audience })}</p> : null}
				<ul className="ael-cp-links">
					{pages.map((url) => (
						<li key={url}>
							<Out href={url}>{bare(url)}</Out>
						</li>
					))}
				</ul>
			</div>
			<ul className="ael-cp-facts">
				{facts.flatMap(([count, key]) => (count ? [<li key={key}>{t.rich(key, { count, b: (n) => <strong>{n}</strong> })}</li>] : []))}
			</ul>
		</div>
	);
}

function Accounts({ plan }: { plan: PlanResearch }) {
	const t = useTranslations("clientPlans.page");
	const have = new Set(plan.accounts.map((a) => a.platform));
	const missing = PLACES.filter((p) => !have.has(p));
	const rows = plan.report.reviews.filter((r) => r.read && (r.there || r.works || r.fix));
	if (!rows.length && !missing.length) return null;
	return (
		<>
			{rows.length ? (
				<ul className="ael-cp-pages">
					{rows.map((r) => (
						<li key={r.url} className="ael-cp-card">
							<h3>
								<Out href={r.url}>{bare(r.url)}</Out>
							</h3>
							<dl>
								{([["there", r.there], ["works", r.works], ["fix", r.fix]] as const).map(([key, words]) =>
									words ? (
										<div key={key} data-part={key}>
											<dt>{t(`review.${key}`)}</dt>
											<dd>{words}</dd>
										</div>
									) : null,
								)}
							</dl>
						</li>
					))}
				</ul>
			) : null}
			{missing.length ? <p className="ael-cp-missing">{t("missingPlaces", { places: missing.map(profilePlatformLabel).join(", ") })}</p> : null}
		</>
	);
}

function Watch({ plan, max }: { plan: PlanResearch; max: number }) {
	const t = useTranslations("clientPlans.page");
	const accounts = useTranslations("business.accounts");
	const format = useFormatter();
	return (
		<ul className="ael-cp-watch">
			{(plan.report.watch ?? []).slice(0, max).map((a) => (
				<li key={a.profileUrl}>
					<div>
						<h3>
							<Out href={a.profileUrl}>{a.name}</Out>
						</h3>
						<p className="ael-cp-small">{[profilePlatformLabel(a.platform), a.lastPostOn && t("lastPost", { date: format.dateTime(new Date(a.lastPostOn), { dateStyle: "medium", timeZone: "UTC" }) }), a.usualViews && accounts("usualViews", { count: a.usualViews })].filter(Boolean).join(" · ")}</p>
					</div>
					<div>
						{a.style ? <p>{a.style}</p> : null}
						<p className="ael-cp-muted">{a.why}</p>
					</div>
				</li>
			))}
		</ul>
	);
}

type AddIdea = NonNullable<BlockViewContext["addIdea"]>;
type Videos = NonNullable<BlockViewContext["ideaVideos"]>;

function AddToPosts({ idea, add }: { idea: Parameters<AddIdea>[0]; add: AddIdea }) {
	const t = useTranslations("publicPages.planClient.page");
	const [state, setState] = useState<"idle" | "busy" | "done" | "failed">("idle");
	return (
		<>
			<button
				type="button"
				className="ael-btn ael-btn-ghost ael-btn-sm ael-cp-add"
				disabled={state === "busy" || state === "done"}
				aria-label={`${t(state === "done" ? "ideaAdded" : "addIdea")}: ${idea.title}`}
				onClick={() => {
					setState("busy");
					void add(idea).then(
						(ok) => setState(ok ? "done" : "failed"),
						() => setState("failed"),
					);
				}}
			>
				{t(state === "done" ? "ideaAdded" : "addIdea")}
			</button>
			{state === "failed" ? <p role="alert">{t("failed")}</p> : null}
		</>
	);
}

/** An idea's script to read, and where its video is made: the editor, on its pipeline. */
function IdeaVideo({ opening, videos }: { opening: string; videos: Videos }) {
	const t = useTranslations("clientPlans.video");
	const lines = videos.drafts[opening]?.shots.filter((s) => s.line) ?? [];
	return (
		<>
			{lines.length ? (
				<details className="ael-cp-script">
					<summary>{t("script")}</summary>
					<ol>
						{lines.map((s) => (
							<li key={s.line}>{s.line}</li>
						))}
					</ol>
				</details>
			) : null}
			{videos.pipelineId ? (
				<a className="ael-btn ael-btn-ghost ael-btn-sm ael-cp-add" href={ideaVideoHref(videos.pipelineId, videos.plan, opening)} aria-label={t("openName", { opening })}>
					{t("open")}
				</a>
			) : null}
		</>
	);
}

function Ideas({ plan, max, helped, addIdea, videos }: { plan: PlanResearch; max: number; helped: boolean; addIdea?: AddIdea; videos?: Videos }) {
	const business = useTranslations("business");
	const help = useTranslations("clientPlans.help");
	const filmBy = useFilmBy();
	return (
		<ol className="ael-cp-ideas">
			{plan.report.ideas.slice(0, max).map((i) => (
				<li key={i.opening} className="ael-cp-card">
					<p className="ael-cp-small">{[i.platform && profilePlatformLabel(i.platform), i.format && business(`formats.${i.format}`), filmBy(i.filmBy)].filter(Boolean).join(" · ")}</p>
					<h3>“{i.opening}”</h3>
					<p>{i.style}</p>
					<p className="ael-cp-muted">
						{i.why} {i.sourceUrl ? <Out inText href={i.sourceUrl}>{business("plan.source")}</Out> : null}
					</p>
					{helped ? <p className="ael-cp-help">{help(helpFor(i.format), { site: publicSite().name })}</p> : null}
					{addIdea ? <AddToPosts idea={{ title: i.opening, body: i.style, platform: i.platform ? profilePlatformLabel(i.platform) : "" }} add={addIdea} /> : null}
					{videos ? <IdeaVideo opening={i.opening} videos={videos} /> : null}
				</li>
			))}
		</ol>
	);
}

function Todo({ plan, max }: { plan: PlanResearch; max: number }) {
	return (
		<ol className="ael-cp-todo">
			{(plan.report.todo ?? []).slice(0, max).map((what) => (
				<li key={what}>{what}</li>
			))}
		</ol>
	);
}

function Rules({ plan, max }: { plan: PlanResearch; max: number }) {
	const business = useTranslations("business.plan");
	return (
		<ul className="ael-points">
			{plan.report.rules.slice(0, max).map((r) => (
				<li key={r.rule}>
					{r.rule} {r.sourceUrl ? <Out inText href={r.sourceUrl}>{business("source")}</Out> : null}
				</li>
			))}
		</ul>
	);
}

/** Whether the plan has anything for a part; without, its heading is left out too. */
export function planHas(plan: PlanResearch, part: string): boolean {
	const { report } = plan;
	switch (part) {
		case "todo":
			return Boolean(report.todo?.length);
		case "own":
			return report.ownPosts.length > 0;
		case "kinds":
			return Boolean(report.kinds?.length);
		case "market":
			return report.marketPosts.length > 0;
		case "watch":
			return Boolean(report.watch?.length);
		case "ideas":
			return report.ideas.length > 0;
		case "rules":
			return report.rules.length > 0;
		default:
			return true;
	}
}

export function ClientPlanPart({ plan, part, max, embedded, helped, addIdea, videos }: { plan: PlanResearch; part: string; max: number; embedded: boolean; helped: boolean; addIdea?: AddIdea; videos?: Videos }) {
	switch (part) {
		case "todo":
			return <Todo plan={plan} max={max} />;
		case "accounts":
			return <Accounts plan={plan} />;
		case "kinds":
			return <Kinds plan={plan} max={max} />;
		case "own":
		case "market":
			return (
				<ol className="ael-cp-posts">
					{(part === "own" ? plan.report.ownPosts : plan.report.marketPosts).slice(0, max).map((p) => (
						<Post key={p.platform + p.url + p.text} post={p} embedded={embedded} />
					))}
				</ol>
			);
		case "watch":
			return <Watch plan={plan} max={max} />;
		case "ideas":
			return <Ideas plan={plan} max={max} helped={helped} addIdea={addIdea} videos={videos} />;
		case "rules":
			return <Rules plan={plan} max={max} />;
		default:
			return <Summary plan={plan} />;
	}
}
