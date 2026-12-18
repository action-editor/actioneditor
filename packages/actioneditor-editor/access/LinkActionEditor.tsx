"use client";

/**
 * Linking the member's account on a remote source to this site, shown with
 * that source's courses and boards:
 * someone who bought on actioneditor.com (or on another site the owner
 * allowed, `remote:<host>`) links once and what they hold opens here.
 * Linked, it offers Unlink instead. `source` says which site; Action Editor
 * when none is given. Another site is named by its host.
 * Works for any remote source in lib/learn/sources.ts: it is handed the
 * source's id and tests none (the component's name is from when there was one).
 */

import { Link2, Unlink } from "lucide-react";
import { useTranslations } from "use-intl";
import { useState } from "react";
import { ACTION_EDITOR_SOURCE, type LearnSource } from "@/lib/learn/sources";
import { learnRemoteHost, openLearnPopup, unlinkLearnSource } from "./learn-popup";

export function LinkActionEditor({
	linked,
	onChanged,
	compact,
	source = ACTION_EDITOR_SOURCE,
}: {
	/** Whether the member linked their account on THIS source's site. */
	linked: boolean;
	onChanged: () => void;
	compact?: boolean;
	/** The remote source the link is with. */
	source?: LearnSource;
}) {
	const t = useTranslations("access");
	// Another remote than Action Editor: the messages name Action Editor, so its host is shown instead.
	const host = learnRemoteHost(source);
	const [blocked, setBlocked] = useState(false);
	const [busy, setBusy] = useState(false);
	if (linked) {
		return (
			<p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-1 text-text-muted">
				<span>{host ?? t("linked")}</span>
				<button
					type="button"
					disabled={busy}
					onClick={async () => {
						setBusy(true);
						await unlinkLearnSource(source);
						setBusy(false);
						onChanged();
					}}
					className="flex items-center gap-1 underline hover:text-text-primary disabled:opacity-50"
				>
					<Unlink size={12} aria-hidden="true" />
					{t("unlink")}
				</button>
			</p>
		);
	}
	return (
		<div className="flex flex-col items-start gap-1">
			{compact || host ? null : <p className="text-2 text-text-secondary">{t("linkIntro")}</p>}
			<button
				type="button"
				onClick={() => setBlocked(!openLearnPopup(null, onChanged, source))}
				className="flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-2 text-text-primary hover:bg-background-tertiary"
			>
				<Link2 size={14} aria-hidden="true" />
				{host ?? t("linkAccount")}
			</button>
			{blocked ? (
				<p role="alert" className="text-2 text-red-11">
					{t("popupBlocked")}
				</p>
			) : null}
		</div>
	);
}
