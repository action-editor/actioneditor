"use client";

import { useTranslations } from "use-intl";
import { useEffect, useState } from "react";
import { CONTENT_REWARDS_UPDATES_LABEL } from "@/lib/marketing/copy";

type NewsletterState = {
	optIn: boolean | null;
	status: string | null;
	statusAt: string | null;
};

/**
 * Pure: the small-print wording for the newsletter status on record
 * (lib/marketing newsletterStatusForUser). The words are BeeHiiv's; a list
 * provider with its own words adds them here.
 */
export function describeNewsletterStatus(status: string | null | undefined): string {
	switch (status) {
		case "active":
			return "Subscribed";
		case "pending":
		case "validating":
			return "Pending confirmation";
		case "inactive":
		case "paused":
		case "invalid":
		case "needs_attention":
			return "Unsubscribed";
		default:
			return "Not subscribed";
	}
}

/**
 * The Settings "Email updates" card: the consent wording (`label`, passed in by
 * the server page from lib/marketing/copy.ts), a checkbox that posts to
 * /api/account/newsletter, and the newsletter status on record.
 */
/** The status word's message key, for the person's language (the English is describeNewsletterStatus's). */
function newsletterStatusKey(status: string | null | undefined): "subscribed" | "pending" | "unsubscribed" | "notSubscribed" {
	switch (describeNewsletterStatus(status)) {
		case "Subscribed":
			return "subscribed";
		case "Pending confirmation":
			return "pending";
		case "Unsubscribed":
			return "unsubscribed";
		default:
			return "notSubscribed";
	}
}

export function NewsletterToggle({ label }: { label: string }) {
	const t = useTranslations("workspace.newsletter");
	const [state, setState] = useState<NewsletterState | null>(null);
	const [loading, setLoading] = useState(true);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		fetch("/api/account/newsletter", { credentials: "same-origin" })
			.then(async (res) => {
				const data = (await res.json().catch(() => null)) as
					| (NewsletterState & { error?: string })
					| null;
				if (cancelled) return;
				if (!res.ok) {
					setError(data?.error ?? t("loadError"));
					return;
				}
				if (data) setState({ optIn: data.optIn, status: data.status, statusAt: data.statusAt });
			})
			.catch(() => {
				if (!cancelled) setError(t("loadError"));
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [t]);

	async function save(optIn: boolean) {
		const previous = state;
		setState((s) => ({ optIn, status: s?.status ?? null, statusAt: s?.statusAt ?? null }));
		setSaving(true);
		setError(null);
		try {
			const res = await fetch("/api/account/newsletter", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				credentials: "same-origin",
				body: JSON.stringify({ optIn }),
			});
			const data = (await res.json().catch(() => null)) as
				| (NewsletterState & { error?: string })
				| null;
			if (!res.ok) throw new Error(data?.error ?? t("saveFailed"));
			if (data) setState({ optIn: data.optIn, status: data.status, statusAt: data.statusAt });
		} catch (err) {
			setError(err instanceof Error ? err.message : t("saveFailed"));
			setState(previous);
		} finally {
			setSaving(false);
		}
	}

	const checked = state?.optIn === true;
	const disabled = loading || saving;

	return (
		<div className="flex flex-col gap-3">
			<label
				className={`flex items-start gap-3 rounded-lg border border-gray-a4 bg-gray-a1 p-4 ${
					disabled ? "opacity-60 cursor-wait" : "cursor-pointer hover:bg-gray-a2"
				}`}
			>
				<input
					type="checkbox"
					className="mt-1 h-4 w-4 shrink-0 accent-gray-12"
					checked={checked}
					disabled={disabled}
					onChange={(e) => save(e.target.checked)}
				/>
				<span className="flex flex-col gap-1">
					<span className="text-3 text-gray-12">
						{label === CONTENT_REWARDS_UPDATES_LABEL ? t("contentRewardsUpdatesLabel") : label}
					</span>
					<span className="text-1 text-gray-11">
						{loading ? t("loading") : t(`status.${newsletterStatusKey(state?.status)}`)}
					</span>
				</span>
			</label>
			{error && <p className="text-2 text-red-11">{error}</p>}
			{saving && <p className="text-2 text-gray-11">{t("saving")}</p>}
		</div>
	);
}
