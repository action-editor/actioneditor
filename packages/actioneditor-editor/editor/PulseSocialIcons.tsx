"use client";

import { useTranslations } from "use-intl";
import type { SyntheticEvent } from "react";
import { hasBrandTile, PlatformBrandIcon, platformProfileUrl } from "./platform-brand-icons";
import { openExternalUrl } from "./open-external-url";

export type PulseSocialAccount = {
	id?: string;
	platform: string | null;
	handle: string | null;
	url?: string | null;
	name?: string | null;
};

export function PulseSocialIcons({
	accounts,
	size = "md",
	onRemove,
}: {
	accounts: PulseSocialAccount[];
	size?: "sm" | "md";
	onRemove?: (account: PulseSocialAccount) => void;
}) {
	const sorted = [...accounts].sort((a, b) => {
		const aBrand = hasBrandTile(a.platform) ? 0 : 1;
		const bBrand = hasBrandTile(b.platform) ? 0 : 1;
		return aBrand - bBrand;
	});
	const cap = 8;
	const shown = sorted.slice(0, cap);
	const overflow = sorted.length - shown.length;
	const stop = (e: SyntheticEvent) => e.stopPropagation();
	const t = useTranslations("research.socialIcons");

	return (
		<div className="flex items-center gap-1 flex-wrap">
			{shown.map((a, i) => {
				const href = a.url?.trim() || platformProfileUrl(a.platform, a.handle) || "";
				const handle = (a.handle ?? "").replace(/^@/, "");
				const tip = handle ? `@${handle} · ${a.platform ?? t("profile")}` : a.platform ?? t("profile");
				const tile = <PlatformBrandIcon slug={a.platform} name={a.name ?? a.platform ?? undefined} size={size} />;
				const key = `${a.platform ?? "p"}-${a.handle ?? i}`;
				return (
					<span key={key} className="inline-flex items-center gap-0.5">
						{href ? (
							<button
								type="button"
								onClick={(e) => {
									stop(e);
									openExternalUrl(href);
								}}
								onMouseDown={stop}
								title={tip}
								aria-label={t("open", { account: tip })}
								className="inline-flex hover:opacity-80 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary rounded-md bg-transparent border-0 p-0 cursor-pointer"
							>
								{tile}
							</button>
						) : (
							<span title={tip}>{tile}</span>
						)}
						{onRemove ? (
							<button
								type="button"
								onClick={(e) => {
									e.stopPropagation();
									onRemove(a);
								}}
								className="text-10px text-text-muted hover:text-red-11 px-0.5"
								aria-label={t("remove", { account: tip })}
							>
								×
							</button>
						) : null}
					</span>
				);
			})}
			{overflow > 0 ? (
				<span className="h-6 min-w-6 px-1 rounded-md inline-grid place-items-center bg-background-elevated text-10px font-semibold text-text-secondary">
					+{overflow}
				</span>
			) : null}
		</div>
	);
}
