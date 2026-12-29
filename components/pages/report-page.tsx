"use client";

/**
 * "Report this page" at the foot of a member's page (/u/<handle>) or of a
 * plan laid out with blocks (/plan/<name>): a short
 * reason, sent to the site's owner (/api/pages/report, /admin → Pages).
 */

import { useTranslations } from "use-intl";
import { useId, useState } from "react";

export function ReportPage(page: { handle: string } | { plan: string }) {
	const t = useTranslations("publicPages.memberPage");
	const [open, setOpen] = useState(false);
	const [reason, setReason] = useState("");
	const [state, setState] = useState<"idle" | "sending" | "sent" | "failed">("idle");
	const reasonId = useId();

	async function send() {
		setState("sending");
		const resp = await fetch("/api/pages/report", {
			method: "POST",
			credentials: "same-origin",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ...page, reason }),
		}).catch(() => null);
		setState(resp?.ok ? "sent" : "failed");
	}

	if (state === "sent") return <output className="ael-report-done">{t("reportSent")}</output>;
	if (!open) {
		return (
			<button type="button" className="ael-linkish" onClick={() => setOpen(true)}>
				{t("report")}
			</button>
		);
	}
	return (
		<form
			className="ael-report"
			onSubmit={(e) => {
				e.preventDefault();
				if (reason.trim()) void send();
			}}
		>
			<label htmlFor={reasonId}>{t("reportReason")}</label>
			<textarea id={reasonId} rows={3} maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} />
			<div className="ael-report-row">
				<button type="submit" className="ael-btn ael-btn-primary ael-btn-sm" disabled={!reason.trim() || state === "sending"}>
					{t("reportSend")}
				</button>
				<button type="button" className="ael-btn ael-btn-ghost ael-btn-sm" onClick={() => setOpen(false)}>
					{t("reportCancel")}
				</button>
			</div>
			{state === "failed" ? <p role="alert">{t("reportFailed")}</p> : null}
		</form>
	);
}
