"use client";

/**
 * Nudges people to post through their own HighLevel, where there is no limit on
 * social accounts on any plan, and offers our HighLevel referral link to those
 * who don't have HighLevel yet. Shown wherever posting or connecting accounts is
 * offered: To review, Social Accounts, and the social upgrade prompt.
 */

import { CONNECT_OWN_HIGHLEVEL_HREF, HIGHLEVEL_REFERRAL_URL } from "@/lib/ghl/referral";
import { useTranslations } from "use-intl";
import { openExternalUrl } from "./open-external-url";

export function OwnHighLevelPitch({
	signedIn,
	compact = false,
	className = "",
}: {
	/** Signed-in people get a Connect button; guests need an account first. */
	signedIn: boolean;
	compact?: boolean;
	className?: string;
}) {
	const t = useTranslations("socialAccounts.ownHighLevelPitch");
	return (
		<div
			data-own-highlevel-pitch
			className={`rounded-md border border-emerald-8/30 bg-emerald-9/5 p-2.5 text-11px leading-relaxed text-text-secondary ${className}`}
		>
			<p className="font-medium text-text-primary">{t("title")}</p>
			{compact ? null : (
				<p className="mt-0.5">{signedIn ? t("bodySignedIn") : t("bodyGuest")}</p>
			)}
			<div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
				{signedIn ? (
					<button
						type="button"
						onClick={() => openExternalUrl(CONNECT_OWN_HIGHLEVEL_HREF)}
						className="font-medium text-emerald-11 hover:underline"
					>
						{t("connect")}
					</button>
				) : null}
				<button
					type="button"
					data-highlevel-referral
					onClick={() => openExternalUrl(HIGHLEVEL_REFERRAL_URL)}
					className="font-medium text-emerald-11 hover:underline"
				>
					{t("getIt")}
				</button>
				<span className="text-text-muted">{t("affiliate")}</span>
			</div>
		</div>
	);
}
