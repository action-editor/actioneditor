"use client";

import { useTranslations } from "use-intl";
import { type Built, type KindScore, SCORED, timesTold } from "@/lib/business/plan";

const BUILT = ["opening", "story", "ask"] as const;

/** How one of the best videos is built, folded away. The page and the editor each style it. */
export function HowBuilt({ built, className }: { built: Built; className: string }) {
	const t = useTranslations("business.posts.built");
	return (
		<details className={className}>
			<summary>{t("title")}</summary>
			<dl>
				{BUILT.map((part) =>
					built[part] ? (
						<div key={part}>
							<dt>{t(part)}</dt>
							<dd>{built[part]}</dd>
						</div>
					) : null,
				)}
			</dl>
		</details>
	);
}

/** What posts of one kind usually get: their own, then their market's. */
export function KindScores({ kind }: { kind: KindScore }) {
	const t = useTranslations("business.kinds");
	return SCORED.map((whose) => {
		const score = kind[whose];
		return score ? <p key={whose}>{t.rich(whose, { times: timesTold(score.times), count: score.posts, b: (n) => <strong>{n}</strong> })}</p> : null;
	});
}
