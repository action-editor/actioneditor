"use client";

/**
 * What a free account adds over guest mode (lib/editor/session.ts:
 * GUEST_BENEFITS, the English), as the account panel and the sign-up prompt
 * show it. The HighLevel and Upload-Post names are our affiliate links, and
 * say so; they open in a new tab.
 */

import React from "react";
import { useTranslations } from "use-intl";
import { HIGHLEVEL_REFERRAL_URL, UPLOAD_POST_REFERRAL_URL } from "@/lib/ghl/referral";

const link = (href: string) => (chunks: React.ReactNode) => (
	<a href={href} target="_blank" rel="noopener noreferrer sponsored" className="text-(--brand-text) underline underline-offset-2 hover:opacity-80">
		{chunks}
	</a>
);

export function GuestBenefits({ className }: { className?: string }) {
	const t = useTranslations("toolbar.accountHub.benefits");
	return (
		<ul className={className}>
			<li>{t("devices")}</li>
			<li>{t.rich("social", { hl: link(HIGHLEVEL_REFERRAL_URL), up: link(UPLOAD_POST_REFERRAL_URL) })}</li>
		</ul>
	);
}
