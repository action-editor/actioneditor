"use client";

import { useTranslations } from "use-intl";
import { Download } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import {
	answerDownloadAsk,
	downloadAskFor,
	downloadAskLines,
	registerDownloadAsker,
	subscribeDownloadAsks,
} from "@/lib/browser-ai/download-consent";

/**
 * The question before a model download (lib/browser-ai/download-consent.ts):
 * the model's name, what it is for, how large it is, and Download or Not now.
 * Nothing downloads until Download is pressed. BrowserAiBoot mounts one per
 * page; a second copy stays empty.
 *
 * On document.body above the editor's dialogs, pickers and the Browser AI
 * panel, with the editor's colour tokens (`openreel-editor`). Presses and focus
 * inside it stop here, so an open menu or the Director's chat under it does
 * not close because its own outside-click rule saw them.
 */
export function ModelDownloadConsent() {
	const t = useTranslations("browserAi.download");
	const [askerId, setAskerId] = useState<number | null>(null);
	useEffect(() => {
		const handle = registerDownloadAsker();
		setAskerId(handle.id);
		return () => handle.unregister();
	}, []);
	const getAsk = useCallback(() => (askerId === null ? null : downloadAskFor(askerId)), [askerId]);
	const ask = useSyncExternalStore(subscribeDownloadAsks, getAsk, () => null);
	const titleId = useId();
	const bodyId = useId();
	const notNowRef = useRef<HTMLButtonElement | null>(null);

	// Focus moves into the question (on Not now, so a stray Enter downloads
	// nothing) and goes back where it was once it is answered. Escape is Not now.
	useEffect(() => {
		if (!ask) return;
		const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		notNowRef.current?.focus();
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			e.preventDefault();
			e.stopPropagation();
			answerDownloadAsk(ask.id, false);
		};
		window.addEventListener("keydown", onKey, true);
		return () => {
			window.removeEventListener("keydown", onKey, true);
			if (before?.isConnected) before.focus();
		};
	}, [ask]);

	const regionRef = useCallback((region: HTMLDivElement | null) => {
		if (!region) return;
		const stop = (e: Event) => e.stopPropagation();
		for (const name of ["pointerdown", "mousedown", "touchstart", "focusin"]) region.addEventListener(name, stop);
	}, []);

	if (!ask || typeof document === "undefined") return null;
	const { title, lines, warning } = downloadAskLines(ask);
	return createPortal(
		// pointer-events-auto: an open modal (the Generate dialog) turns pointer
		// events off on the body, which left these buttons unclickable.
		// biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: backdrop click is Not now; the keyboard path is Escape (window keydown listener above) and the focused Not now button
		<div
			ref={regionRef}
			className="openreel-editor pointer-events-auto fixed inset-0 z-(--layer-consent) flex items-center justify-center bg-black/50 p-4"
			// A click on the dimmed page is Not now: the question covers the
			// run's own Cancel button, and this is how a person gets back to it.
			onClick={(e) => {
				if (e.target === e.currentTarget) answerDownloadAsk(ask.id, false);
			}}
		>
			<div
				role="alertdialog"
				aria-modal="true"
				aria-labelledby={titleId}
				aria-describedby={bodyId}
				className="w-full max-w-sm rounded-xl border border-border bg-background-secondary p-4 text-text-primary shadow-2xl"
			>
				<div className="flex items-start gap-3">
					<div className="shrink-0 rounded-lg bg-primary/10 p-2 text-primary">
						<Download size={18} aria-hidden />
					</div>
					<div className="min-w-0">
						<h2 id={titleId} className="text-2 font-semibold">
							{title}
						</h2>
						<div id={bodyId} className="mt-1.5 space-y-1.5 text-12px leading-relaxed text-text-secondary">
							{lines.map((line) => (
								<p key={line}>{line}</p>
							))}
							{warning ? <p className="text-amber-11">{warning}</p> : null}
						</div>
					</div>
				</div>
				<div className="mt-4 flex justify-end gap-2">
					<button
						ref={notNowRef}
						type="button"
						onClick={() => answerDownloadAsk(ask.id, false)}
						className="rounded-lg border border-border px-3 py-1.5 text-12px font-medium text-text-secondary transition-colors hover:text-text-primary"
					>
						{t("notNow")}
					</button>
					<button
						type="button"
						onClick={() => answerDownloadAsk(ask.id, true)}
						className="rounded-lg bg-primary px-3 py-1.5 text-12px font-semibold text-primary-foreground transition-opacity hover:opacity-90"
					>
						{t("download")}
					</button>
				</div>
			</div>
		</div>,
		document.body,
	);
}

export default ModelDownloadConsent;
