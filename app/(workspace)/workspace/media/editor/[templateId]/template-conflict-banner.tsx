"use client";

import { useTranslations } from "use-intl";
import { type RefObject, useEffect, useRef, useState } from "react";

/**
 * Shown when this tab holds changes and the template was saved somewhere else
 * since it was loaded (an agent through the MCP, another tab, another device).
 * The tab's save was refused and autosave is paused, so nothing has been
 * overwritten on either side; it stays until the person chooses.
 *
 * Confirms are inline, not window.confirm: a native dialog blocks the page,
 * and the browser automation that tests this, with it.
 */

/** Where the banners across the top of the page end, in px, for overlays that open at the top. */
export const TOP_BANNER_HEIGHT_VAR = "--editor-top-banner-bottom";

/** The banners on screen: this one, and the one that offers unsaved changes (unsaved-copy-banner.tsx). */
const banners = new Set<HTMLElement>();

function publishBannerBottom(): void {
	const { style } = document.documentElement;
	if (banners.size === 0) {
		style.removeProperty(TOP_BANNER_HEIGHT_VAR);
		return;
	}
	const bottom = Math.max(...[...banners].map((el) => el.getBoundingClientRect().bottom));
	style.setProperty(TOP_BANNER_HEIGHT_VAR, `${Math.ceil(bottom)}px`);
}

/**
 * Toasts open at the top right, where a banner's text is: the save that
 * raised this one also raises "Could not save", which covered the end of the
 * sentence it points to. The banners' lower edge is published so the toast
 * region starts below it (packages/actioneditor-editor/Toast.tsx).
 */
export function useTopBannerHeight(ref: RefObject<HTMLElement | null>): void {
	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		banners.add(el);
		publishBannerBottom();
		const observer = typeof ResizeObserver === "function" ? new ResizeObserver(publishBannerBottom) : null;
		observer?.observe(el);
		window.addEventListener("resize", publishBannerBottom);
		return () => {
			observer?.disconnect();
			window.removeEventListener("resize", publishBannerBottom);
			banners.delete(el);
			publishBannerBottom();
		};
	}, [ref]);
}

export const BANNER_CLASS = "border-b border-amber-8/40 bg-amber-9/15 px-4 py-3 text-2 text-amber-12";
export const BANNER_BUTTON = "rounded-md px-3 py-1.5 text-2 font-medium disabled:opacity-50 disabled:cursor-not-allowed";

export interface TemplateConflict {
	templateId: string;
	name: string;
	/** `updated_at` of the newer row, as last read. */
	serverUpdatedAt: string;
}

type ConflictT = ReturnType<typeof useTranslations<"editorMisc.templateConflict">>;

export function ago(iso: string, t: ConflictT): string {
	const then = new Date(iso).getTime();
	if (!Number.isFinite(then)) return t("momentAgo");
	const s = Math.max(0, Math.round((Date.now() - then) / 1000));
	if (s < 60) return t("momentAgo");
	const m = Math.round(s / 60);
	if (m < 60) return t("minutesAgo", { count: m });
	const h = Math.round(m / 60);
	if (h < 24) return t("hoursAgo", { count: h });
	return t("onDate", { date: new Date(iso).toLocaleDateString() });
}

function clock(iso: string, t: ConflictT): string {
	const d = new Date(iso);
	return Number.isFinite(d.getTime())
		? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
		: t("then");
}

export function TemplateConflictBanner({
	conflict,
	onLoadNewer,
	onSaveCopy,
	onKeepMine,
}: {
	conflict: TemplateConflict;
	onLoadNewer: () => Promise<void>;
	onSaveCopy: () => Promise<void>;
	onKeepMine: () => Promise<void>;
}) {
	const t = useTranslations("editorMisc.templateConflict");
	const [confirming, setConfirming] = useState<"load" | "keep" | null>(null);
	const [busy, setBusy] = useState<"load" | "copy" | "keep" | null>(null);
	const [error, setError] = useState<string | null>(null);

	const run = async (kind: "load" | "copy" | "keep", action: () => Promise<void>) => {
		setBusy(kind);
		setError(null);
		try {
			await action();
			setConfirming(null);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(null);
		}
	};

	const bannerRef = useRef<HTMLDivElement | null>(null);
	useTopBannerHeight(bannerRef);
	const button = BANNER_BUTTON;

	return (
		<div
			ref={bannerRef}
			role="alert"
			data-testid="template-conflict-banner"
			className={BANNER_CLASS}
		>
			<p>
				{t("message", { name: conflict.name, when: ago(conflict.serverUpdatedAt, t) })}
			</p>
			{confirming === "load" ? (
				<div className="mt-2 flex flex-wrap items-center gap-2">
					<span>{t("confirmLoad")}</span>
					<button
						type="button"
						className={`${button} bg-amber-9 text-black`}
						disabled={busy !== null}
						onClick={() => run("load", onLoadNewer)}
					>
						{busy === "load" ? t("opening") : t("discardOpen")}
					</button>
					<button
						type="button"
						className={`${button} bg-gray-a3 text-amber-12`}
						disabled={busy !== null}
						onClick={() => setConfirming(null)}
					>
						{t("cancel")}
					</button>
				</div>
			) : confirming === "keep" ? (
				<div className="mt-2 flex flex-wrap items-center gap-2">
					<span>
						{t("confirmKeep", { time: clock(conflict.serverUpdatedAt, t) })}
					</span>
					<button
						type="button"
						className={`${button} bg-red-9 text-white`}
						disabled={busy !== null}
						onClick={() => run("keep", onKeepMine)}
					>
						{busy === "keep" ? t("replacing") : t("replace")}
					</button>
					<button
						type="button"
						className={`${button} bg-gray-a3 text-amber-12`}
						disabled={busy !== null}
						onClick={() => setConfirming(null)}
					>
						{t("cancel")}
					</button>
				</div>
			) : (
				<div className="mt-2 flex flex-wrap items-center gap-2">
					<button
						type="button"
						className={`${button} bg-amber-9 text-black`}
						disabled={busy !== null}
						onClick={() => setConfirming("load")}
					>
						{t("loadNewer")}
					</button>
					<button
						type="button"
						className={`${button} bg-gray-a3 text-amber-12`}
						disabled={busy !== null}
						onClick={() => run("copy", onSaveCopy)}
					>
						{busy === "copy" ? t("savingCopy") : t("saveCopy")}
					</button>
					<button
						type="button"
						className={`${button} bg-gray-a3 text-amber-12`}
						disabled={busy !== null}
						onClick={() => setConfirming("keep")}
					>
						{t("keepMine")}
					</button>
				</div>
			)}
			{error ? <p className="mt-2 text-red-12">{t("error", { error })}</p> : null}
		</div>
	);
}
