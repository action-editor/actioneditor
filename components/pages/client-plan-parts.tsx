"use client";

/**
 * The parts of a client's plan on a page (lib/pages/blocks/client-plan.ts): their posts, their
 * market's, who to learn from, ideas. What it says of posts and pages came from the web, so it is
 * shown as text, every address is a plain link, and a post is framed only by its own network
 * (lib/pages/embeds.ts). `page` props (title, sub) are the site owner's words.
 */

import { useFormatter, useTranslations } from "use-intl";
import type { ReactNode } from "react";
import { helpFor, type SharedPlan } from "@/lib/business/client-plan";
import type { RankedPost } from "@/lib/business/plan";
import { embedFor } from "@/lib/pages/embeds";
import { profilePlatformLabel } from "@/lib/social/typed-accounts";
import { Embedded } from "./frame";

const NUMBERS = ["views", "likes", "comments", "shares"] as const;
/** Where a small business is usually looked for; the ones it gave no profile of are named. */
const PLACES = ["instagram", "facebook", "tiktok", "youtube", "linkedin"] as const;
const bare = (url: string) => url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");

function Out({ href, children }: { href: string; children: ReactNode }) {
	return (
		<a href={href} target="_blank" rel="noopener noreferrer nofollow">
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
				<p className="ael-cp-small">{[profilePlatformLabel(post.platform), post.account].filter(Boolean).join(" · ")}</p>
				{post.times === null ? null : <p className="ael-cp-times">{t("times", { times: post.times })}</p>}
				<p className="ael-cp-small">{NUMBERS.flatMap((n) => (post[n] === null ? [] : [t(n, { count: post[n] ?? 0 })])).join(" · ")}</p>
			</div>
			{embed ? <Embedded embed={embed} title={words.slice(0, 120)} /> : <p className="ael-cp-words">{post.url ? <Out href={post.url}>{words}</Out> : words}</p>}
			{post.times === null && post.sourceUrl ? (
				<p className="ael-cp-small">
					{t("web")} <Out href={post.sourceUrl}>{plan("source")}</Out>
				</p>
			) : null}
		</li>
	);
}

function Summary({ plan }: { plan: SharedPlan }) {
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

function Accounts({ plan }: { plan: SharedPlan }) {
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

function Watch({ plan, max }: { plan: SharedPlan; max: number }) {
	const t = useTranslations("clientPlans.page");
	const format = useFormatter();
	return (
		<ul className="ael-cp-watch">
			{(plan.report.watch ?? []).slice(0, max).map((a) => (
				<li key={a.profileUrl}>
					<div>
						<h3>
							<Out href={a.profileUrl}>{a.name}</Out>
						</h3>
						<p className="ael-cp-small">{[profilePlatformLabel(a.platform), a.lastPostOn && t("lastPost", { date: format.dateTime(new Date(a.lastPostOn), { dateStyle: "medium", timeZone: "UTC" }) })].filter(Boolean).join(" · ")}</p>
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

function Ideas({ plan, max, helped }: { plan: SharedPlan; max: number; helped: boolean }) {
	const business = useTranslations("business");
	const help = useTranslations("clientPlans.help");
	return (
		<ol className="ael-cp-ideas">
			{plan.report.ideas.slice(0, max).map((i) => (
				<li key={i.opening} className="ael-cp-card">
					<p className="ael-cp-small">{[i.platform && profilePlatformLabel(i.platform), i.format && business(`formats.${i.format}`)].filter(Boolean).join(" · ")}</p>
					<h3>“{i.opening}”</h3>
					<p>{i.style}</p>
					<p className="ael-cp-muted">
						{i.why} {i.sourceUrl ? <Out href={i.sourceUrl}>{business("plan.source")}</Out> : null}
					</p>
					{helped ? <p className="ael-cp-help">{help(helpFor(i.format))}</p> : null}
				</li>
			))}
		</ol>
	);
}

function Rules({ plan, max }: { plan: SharedPlan; max: number }) {
	const business = useTranslations("business.plan");
	return (
		<ul className="ael-points">
			{plan.report.rules.slice(0, max).map((r) => (
				<li key={r.rule}>
					{r.rule} {r.sourceUrl ? <Out href={r.sourceUrl}>{business("source")}</Out> : null}
				</li>
			))}
		</ul>
	);
}

/** Whether the plan has anything for a part; without, its heading is left out too. */
export function planHas(plan: SharedPlan, part: string): boolean {
	const { report } = plan;
	switch (part) {
		case "own":
			return report.ownPosts.length > 0;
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

export function ClientPlanPart({ plan, part, max, embedded, helped }: { plan: SharedPlan; part: string; max: number; embedded: boolean; helped: boolean }) {
	switch (part) {
		case "accounts":
			return <Accounts plan={plan} />;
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
			return <Ideas plan={plan} max={max} helped={helped} />;
		case "rules":
			return <Rules plan={plan} max={max} />;
		default:
			return <Summary plan={plan} />;
	}
}
