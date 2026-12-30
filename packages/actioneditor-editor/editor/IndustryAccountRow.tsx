"use client";

import { Button } from "@actioneditor/ui";
import { useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import type { IndustryAccount } from "@/lib/business/profile";
import { profilePlatformLabel } from "@/lib/social/typed-accounts";


/** One public account found for an industry, with a button that adds it to Following. `why`: what this person can learn from it. */
export function IndustryAccountRow({ account: a, why, onFollow }: { account: IndustryAccount; why?: string; onFollow: (account: IndustryAccount) => Promise<void> }) {
	const t = useTranslations("business");
	const format = useFormatter();
	const [followed, setFollowed] = useState(false);
	return (
		<li className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border p-3">
			<div className="min-w-0 flex-1 basis-48">
				<a href={a.profileUrl} target="_blank" rel="noopener noreferrer" className="break-words text-2 font-medium text-(--brand-text) underline underline-offset-2">
					{a.name}
				</a>
				<p className="break-words text-1 text-text-secondary">
					{[profilePlatformLabel(a.platform), a.area, a.lastPostOn && t("accounts.lastPost", { date: format.dateTime(new Date(`${a.lastPostOn}T00:00:00Z`), { dateStyle: "medium", timeZone: "UTC" }) }), a.usualViews && t("accounts.usualViews", { count: a.usualViews })].filter(Boolean).join(" · ")}
				</p>
				{a.about ? <p className="break-words text-1 text-text-primary">{a.about}</p> : null}
				{a.style ? <p className="break-words text-1 text-text-primary">{t("accounts.style", { style: a.style })}</p> : null}
				{why ? <p className="break-words text-1 text-text-primary">{why}</p> : null}
				<a href={a.sourceUrl} target="_blank" rel="noopener noreferrer" className="text-1 text-text-secondary underline underline-offset-2">
					{t("accounts.source")}
				</a>
			</div>
			<Button size="sm" variant="outline" disabled={followed} aria-label={followed ? undefined : t("accounts.followName", { name: a.name })} onClick={() => void onFollow(a).then(() => setFollowed(true), () => undefined)}>
				{followed ? t("accounts.followed") : t("accounts.follow")}
			</Button>
		</li>
	);
}
