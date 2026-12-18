"use client";

import { Images, Loader2, Share2, X } from "lucide-react";
import { useLocale, useTranslations } from "use-intl";
import { useId, useState, useSyncExternalStore } from "react";
import { getWpHost } from "@/integrations/wordpress/host/host-session";
import { canShareProject } from "@/integrations/wordpress/host/project-refs";
import type { WpProjectSync, WpSyncState } from "@/integrations/wordpress/host/project-sync";
import { WpMediaSource } from "./wp-media-source";
import { WpShareDialog } from "./wp-share-dialog";

function useSyncState(sync: WpProjectSync): WpSyncState {
	return useSyncExternalStore(sync.subscribe, sync.getState, sync.getState);
}

function timeOf(ms: number, locale: string): string {
	return new Date(ms).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
}

/**
 * The strip above the editor in WordPress mode: where this project is saved
 * (the site, or this computer only), what the last save did, and the site's
 * actions (Media Library, Share, Save a copy). Also the conflict dialog.
 */
export function WpProjectBar({ sync, onNavigate }: { sync: WpProjectSync; onNavigate: (localId: string) => void }) {
	const t = useTranslations("publicPages.wpProjectBar");
	const locale = useLocale();
	const state = useSyncState(sync);
	const host = getWpHost();
	const [share, setShare] = useState(false);
	const [library, setLibrary] = useState(false);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const conflictTitle = useId();
	if (!host) return null;
	const site = host.session.site;
	const { binding, status } = state;

	const act = async (label: string, fn: () => Promise<void>) => {
		setBusy(label);
		setError(null);
		try {
			await fn();
		} catch (err) {
			setError(err instanceof Error ? err.message : t("actionError"));
		} finally {
			setBusy(null);
		}
	};

	let text: string;
	let tone = "text-text-muted";
	switch (status.kind) {
		case "saving":
			text = status.detail;
			break;
		case "saved":
			text = t("savedAt", { site, time: timeOf(status.at, locale) });
			tone = "text-emerald-11";
			break;
		case "local-only":
			text = t("localOnly");
			break;
		case "view-only":
			text = binding?.owner?.name ? t("viewOnly", { owner: binding.owner.name }) : t("viewOnlyNoOwner");
			tone = "text-amber-11";
			break;
		case "conflict":
			text = t("conflict");
			tone = "text-amber-11";
			break;
		case "ended":
			text = t("ended", { site });
			tone = "text-amber-11";
			break;
		case "error":
			text = t("error", { site, message: status.message });
			tone = "text-red-11";
			break;
		default:
			text = binding?.projectId
				? binding.access === "editor"
					? binding.owner?.name
						? t("savedOnShared", { site, owner: binding.owner.name })
						: t("savedOnSharedNoOwner", { site })
					: t("savedOn", { site })
				: t("savesFirstTime", { site });
	}

	const canShare = !!binding?.projectId && canShareProject(binding.access, host.session.can?.share);

	// The editor's colour tokens are scoped to .openreel-editor; this strip and its dialogs sit above the editor's own root.
	return (
		<div className="openreel-editor">
			<div
				data-wp-project-bar
				data-wp-status={status.kind}
				className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-background-secondary px-3 py-1.5 text-1"
			>
				<span className="font-medium text-text-primary truncate max-w-[40%]">{binding?.name || "WordPress"}</span>
				<span className={`flex-1 min-w-[12rem] ${tone}`} data-wp-status-text>
					{status.kind === "saving" ? <Loader2 size={11} className="mr-1 inline animate-spin" /> : null}
					{text}
				</span>
				{busy ? <span className="text-text-muted">{busy}</span> : null}
				<button
					type="button"
					onClick={() => setLibrary(true)}
					className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-text-secondary hover:text-text-primary"
				>
					<Images size={12} /> {t("mediaLibrary")}
				</button>
				{canShare ? (
					<button
						type="button"
						data-wp-share
						onClick={() => setShare(true)}
						className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-text-secondary hover:text-text-primary"
					>
						<Share2 size={12} /> {t("share")}
					</button>
				) : null}
				{status.kind === "local-only" ? (
					<button
						type="button"
						disabled={!!busy}
						onClick={() => void act(t("busySaving"), sync.saveDraftToSite)}
						className="rounded-md bg-primary px-2 py-1 font-semibold text-primary-foreground hover:bg-primary/80 disabled:opacity-60"
					>
						{t("saveTo", { site })}
					</button>
				) : null}
				{status.kind === "view-only" ? (
					<button
						type="button"
						data-wp-save-copy
						disabled={!!busy}
						onClick={() => void act(t("busySavingCopy"), sync.saveCopy)}
						className="rounded-md bg-primary px-2 py-1 font-semibold text-primary-foreground hover:bg-primary/80 disabled:opacity-60"
					>
						{t("saveCopy")}
					</button>
				) : null}
				{state.keptLocal.length ? (
					<span className="basis-full text-amber-11">
						{host.session.can?.upload === false
							? t("keptLocalNoUpload", { count: state.keptLocal.length })
							: t("keptLocalFailed", { count: state.keptLocal.length })}
					</span>
				) : null}
				{state.notice ? (
					<span className="basis-full flex items-center gap-2 text-text-secondary" data-wp-notice>
						{state.notice}
						<button type="button" onClick={sync.dismissNotice} aria-label={t("dismiss")} className="text-text-muted">
							<X size={11} />
						</button>
					</span>
				) : null}
				{error ? <span className="basis-full text-red-11">{error}</span> : null}
			</div>

			{status.kind === "conflict" ? (
				<div
					role="alertdialog"
					aria-modal="true"
					aria-labelledby={conflictTitle}
					data-wp-conflict
					className="fixed inset-0 z-(--layer-hub) flex items-center justify-center bg-black/60 px-4"
				>
					<div className="w-full max-w-sm rounded-xl border border-border bg-background p-4 shadow-2xl space-y-3 text-text-primary">
						<h2 id={conflictTitle} className="text-2 font-semibold">
							{t("conflictTitle")}
						</h2>
						<p className="text-1 text-text-secondary">
							{t("conflictBody", { name: binding?.name ?? "", site })}
						</p>
						{error ? <p className="text-1 text-red-11">{error}</p> : null}
						<div className="flex flex-wrap justify-end gap-2">
							<button
								type="button"
								data-wp-reload-theirs
								disabled={!!busy}
								onClick={() =>
									void act(t("busyOpeningTheirs"), async () => {
										onNavigate(await sync.reloadTheirs());
									})
								}
								className="rounded-md border border-border px-3 py-1.5 text-1 hover:bg-background-secondary disabled:opacity-60"
							>
								{t("reloadTheirs")}
							</button>
							<button
								type="button"
								data-wp-save-mine
								disabled={!!busy}
								onClick={() => void act(t("busySavingCopy"), sync.saveCopy)}
								className="rounded-md bg-primary px-3 py-1.5 text-1 font-semibold text-primary-foreground hover:bg-primary/80 disabled:opacity-60"
							>
								{t("saveMineCopy")}
							</button>
						</div>
					</div>
				</div>
			) : null}

			{share && binding?.projectId ? (
				<WpShareDialog
					projectId={binding.projectId}
					projectName={binding.name}
					ownerName={binding.owner?.name ?? host.session.user.name}
					onClose={() => setShare(false)}
				/>
			) : null}

			{library ? (
				<div
					role="dialog"
					aria-modal="true"
					aria-label={t("libraryOf", { site })}
					className="fixed inset-0 z-(--layer-host-bar) flex items-center justify-center bg-black/60 px-4"
				>
					<div className="w-full max-w-3xl max-h-[85vh] overflow-y-auto rounded-xl border border-border bg-background shadow-2xl">
						<div className="flex items-center gap-2 border-b border-border px-3 py-2">
							<h2 className="flex-1 text-2 font-semibold text-text-primary">{t("libraryTitle", { site })}</h2>
							<button
								type="button"
								onClick={() => setLibrary(false)}
								aria-label={t("close")}
								className="p-1 text-text-muted hover:text-text-primary"
							>
								<X size={16} />
							</button>
						</div>
						<WpMediaSource />
					</div>
				</div>
			) : null}
		</div>
	);
}
