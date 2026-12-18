"use client";

import { useTranslations } from "use-intl";
import { useEffect, useState } from "react";
import { type DesktopSiteChoice, desktopBridge } from "@/lib/desktop/bridge";
import { siteLabel } from "@/lib/desktop/site-choice";

/**
 * On the sign-in page, inside the desktop app only: which site the app signs
 * in to, and a way to name another Action Editor install
 * (lib/desktop/site-choice.ts). The app checks the address, asks, and
 * restarts on that site's sign-in page.
 */
export function DesktopSiteChooser() {
	const t = useTranslations("login.desktopSite");
	const [site, setSite] = useState<{ current: string; default: string } | null>(null);
	const [open, setOpen] = useState(false);
	const [address, setAddress] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		const bridge = desktopBridge()?.site;
		if (bridge) setSite({ current: bridge.current, default: bridge.default });
	}, []);

	if (!site) return null;
	const bridge = desktopBridge()?.site;
	if (!bridge) return null;

	const explain = (result: DesktopSiteChoice) => {
		if (result.ok || result.error === "cancelled") return null;
		if (result.error === "unreachable") return t("errorUnreachable");
		if (result.error === "not-action-editor") return t("errorNotActionEditor");
		if (result.error === "same") return t("errorSame");
		return t("errorAddress");
	};

	const run = async (choose: () => Promise<DesktopSiteChoice>) => {
		setBusy(true);
		setError(null);
		try {
			setError(explain(await choose()));
		} catch {
			setError(t("errorUnreachable"));
		} finally {
			setBusy(false);
		}
	};

	const muted = "text-gray-11";
	const link = "text-indigo-11 font-semibold disabled:opacity-60";

	return (
		<section aria-label={t("label")} className="mt-6 border-t border-gray-6 pt-4 text-2">
			<p className={`text-center ${muted}`}>
				{t("signingInTo", { site: siteLabel(site.current) })}{" "}
				{!open ? (
					<button type="button" className={link} onClick={() => setOpen(true)}>
						{t("another")}
					</button>
				) : null}
			</p>
			{open ? (
				<form
					className="mt-3 flex flex-col gap-2"
					onSubmit={(e) => {
						e.preventDefault();
						void run(() => bridge.choose(address));
					}}
				>
					<label htmlFor="desktop-site-address" className="text-gray-12 font-medium">
						{t("addressLabel")}
					</label>
					<input
						id="desktop-site-address"
						type="text"
						inputMode="url"
						autoComplete="url"
						autoCapitalize="none"
						spellCheck={false}
						placeholder={t("placeholder")}
						value={address}
						onChange={(e) => setAddress(e.target.value)}
						aria-invalid={error ? true : undefined}
						aria-describedby={error ? "desktop-site-error" : undefined}
						className="w-full rounded-xl border border-gray-6 bg-gray-1 px-4 py-3 text-gray-12"
					/>
					<div className="flex items-center justify-between gap-3">
						<button
							type="button"
							className={link}
							onClick={() => {
								setOpen(false);
								setError(null);
							}}
						>
							{t("cancel")}
						</button>
						<button
							type="submit"
							disabled={busy || !address.trim()}
							className="rounded-xl border border-gray-6 bg-gray-1 px-5 py-2 font-semibold text-gray-12 hover:border-gray-7 disabled:opacity-60"
						>
							{busy ? t("checking") : t("continue")}
						</button>
					</div>
				</form>
			) : null}
			{error ? (
				<p id="desktop-site-error" role="alert" className="mt-2 text-center text-red-11">
					{error}
				</p>
			) : null}
			{site.current !== site.default ? (
				<p className="mt-2 text-center">
					<button type="button" className={link} disabled={busy} onClick={() => void run(() => bridge.useDefault())}>
						{t("backTo", { site: siteLabel(site.default) })}
					</button>
				</p>
			) : null}
		</section>
	);
}
