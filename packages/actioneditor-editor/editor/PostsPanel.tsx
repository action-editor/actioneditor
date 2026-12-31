"use client";

import { Button } from "@actioneditor/ui";
import { type ReactNode, useState } from "react";
import { useFormatter, useLocale, useTranslations } from "use-intl";
import { HowBuilt } from "@/components/plans/post-study";
import { readPosts } from "@/lib/business/client";
import { type PostNumbers, type RankedPost, timesTold } from "@/lib/business/plan";
import { profilePlatformLabel } from "@/lib/social/typed-accounts";

const NUMBERS = ["views", "likes", "comments", "shares"] as const;

/** The posts that did best, the person's own or their market's, read again only when they press the button. */
export function PostsPanel({ title, which, numbers, onNumbers, children }: { title: string; which: "own" | "market"; numbers: PostNumbers; onNumbers: (next: PostNumbers) => void; children: ReactNode }) {
	const t = useTranslations("business.posts");
	const plan = useTranslations("business.plan");
	const format = useFormatter();
	const locale = useLocale();
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState<string[] | null>(null);
	const side = numbers[which];
	const due = side.accounts > 0 || side.search;

	const read = async () => {
		setBusy(true);
		setFailed(null);
		try {
			const next = await readPosts(which, locale);
			onNumbers(next);
			setFailed(next.failed?.length ? next.failed : null);
		} catch {
			setFailed([]);
		} finally {
			setBusy(false);
		}
	};

	const said = (post: RankedPost) =>
		NUMBERS.flatMap((n) => (post[n] === null ? [] : [t(n, { count: post[n] ?? 0 })])).join(" · ");

	return (
		<section aria-label={title} className="flex min-w-0 flex-col gap-2 rounded-lg border border-border p-3">
			<h3 className="text-3 font-semibold text-text-primary">{title}</h3>
			{side.posts.length ? (
				<ol className="flex flex-col gap-2">
					{side.posts.map((post) => (
						<li key={post.platform + post.url + post.text} className="min-w-0">
							<p className="line-clamp-2 break-words text-2 font-medium text-text-primary">
								{post.url ? (
									<a href={post.url} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
										{post.text || t("untitled")}
									</a>
								) : (
									post.text || t("untitled")
								)}
							</p>
							<p className="break-words text-1 text-text-primary">
								{post.times === null ? t("web") : t("times", { times: timesTold(post.times) })}
								{post.times === null && post.sourceUrl ? (
									<>
										{" "}
										<a href={post.sourceUrl} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
											{plan("source")}
										</a>
									</>
								) : null}
							</p>
							<p className="break-words text-1 text-text-secondary">{[profilePlatformLabel(post.platform), post.account, post.kind, said(post)].filter(Boolean).join(" · ")}</p>
							{post.built ? <HowBuilt built={post.built} className="text-1 text-text-primary [&_dl]:flex [&_dl]:flex-col [&_dl]:gap-1 [&_dl]:pt-1 [&_dt]:text-text-secondary [&_summary]:cursor-pointer" /> : null}
						</li>
					))}
				</ol>
			) : (
				<p className="text-1 text-text-secondary">{side.readAt ? t("few") : t(which === "own" ? "ownEmpty" : "marketEmpty")}</p>
			)}
			{children}
			<div className="mt-auto flex flex-col gap-1 pt-1">
				{due ? (
					<Button size="sm" variant="outline" disabled={busy} onClick={() => void read()}>
						{side.search ? t("findMarket") : t(which === "own" ? "readOwn" : "readMarket", { count: side.accounts })}
					</Button>
				) : null}
				{side.free ? <p className="text-1 text-text-secondary">{t("free")}</p> : null}
				{due && side.usd > 0 ? <p className="text-1 text-text-secondary">{t(numbers.sharedKey ? "costShared" : "cost", { usd: format.number(Math.max(0.01, side.usd), { style: "currency", currency: "USD" }) })}</p> : null}
				{side.needApify > 0 ? <p className="text-1 text-text-secondary">{t(which === "own" ? "apifyOwn" : "apifyMarket", { count: side.needApify })}</p> : null}
				{side.readAt ? <p className="text-1 text-text-secondary">{t("readAt", { date: format.dateTime(new Date(side.readAt), { dateStyle: "medium" }) })}</p> : null}
				<p role="status" className="text-1 text-text-primary empty:hidden">
					{busy ? t("reading") : null}
				</p>
				{failed ? (
					<p role="alert" className="break-words text-1 text-red-11">
						{failed.length ? t("notRead", { names: failed.join(", ") }) : t("failed")}
					</p>
				) : null}
			</div>
		</section>
	);
}
