"use client";

import { useLocale, useTranslations } from "use-intl";
import { useId } from "react";
import { isLocale, LOCALE_NAMES, LOCALES } from "@/lib/i18n/locales";
import { useSetLocale } from "@/lib/i18n/use-set-locale";

/**
 * The language picker. Each language is listed in its own words. Shared by
 * the account settings page and the editor's Settings → General. Under a
 * heading that already says "Language", pass `hideLabel` so it is not said twice
 * (the label stays for screen readers).
 */
export function LanguageSelect({ className, hideLabel = false }: { className?: string; hideLabel?: boolean }) {
	const id = useId();
	const t = useTranslations("language");
	const locale = useLocale();
	const { setLocale, pending } = useSetLocale();
	return (
		<div className="flex items-center gap-3">
			<label htmlFor={id} className={hideLabel ? "sr-only" : "text-2 whitespace-nowrap"}>
				{t("label")}
			</label>
			<select
				id={id}
				value={locale}
				disabled={pending}
				onChange={(e) => {
					if (isLocale(e.target.value)) setLocale(e.target.value);
				}}
				className={
					className ??
					"h-9 rounded-md border border-input bg-background px-3 text-2 text-foreground disabled:opacity-60"
				}
			>
				{LOCALES.map((code) => (
					<option key={code} value={code} lang={code}>
						{LOCALE_NAMES[code]}
					</option>
				))}
			</select>
		</div>
	);
}
