"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Trash2 } from "lucide-react";
import { useTranslations } from "use-intl";
import { libraryTextText } from "@/lib/i18n/page-text";

/**
 * Removing a collaborator, invite or invite link from any share dialog:
 * the trash button asks inline first (no window.confirm, which blocks
 * automation), and a confirmed removal waits a few seconds behind an Undo
 * before the DELETE is sent. The row is hidden meanwhile. Closing the dialog
 * or leaving the page sends any waiting removal at once (keepalive), so a
 * removal the owner did not undo is never lost.
 */

export type RemovalCommit = (opts: { keepalive: boolean }) => Promise<void>;

/** A RemovalCommit that sends one request and throws the server's `error` text when it fails. */
export function removalRequest(url: string, init?: RequestInit): RemovalCommit {
	return async ({ keepalive }) => {
		const res = await fetch(url, { method: "DELETE", credentials: "include", ...init, keepalive });
		if (res.ok) return;
		let message = "";
		try {
			message = ((await res.json()) as { error?: string }).error ?? "";
		} catch {
			/* no JSON body */
		}
		throw new Error(message || libraryTextText("removal.couldNotRemove", { status: res.status }));
	};
}

export interface PendingRemoval {
	key: string;
	label: string;
}

interface Entry extends PendingRemoval {
	commit: RemovalCommit;
	timer: ReturnType<typeof setTimeout> | null;
}

export const UNDO_WINDOW_MS = 8000;

export function useUndoableRemoval(opts: {
	delayMs?: number;
	/** After a removal reached the server (reload the list here). */
	onCommitted?: (key: string) => void;
	/** A removal the server refused; the row is shown again. */
	onError?: (message: string, key: string) => void;
} = {}) {
	const t = useTranslations("editorDialogs.collaboratorRemoval");
	const couldNotRemove = useRef(t("couldNotRemove"));
	couldNotRemove.current = t("couldNotRemove");
	const delayMs = opts.delayMs ?? UNDO_WINDOW_MS;
	const [pending, setPending] = useState<PendingRemoval[]>([]);
	const entries = useRef(new Map<string, Entry>());
	const callbacks = useRef(opts);
	callbacks.current = opts;

	const drop = useCallback((key: string) => {
		const entry = entries.current.get(key);
		if (entry?.timer) clearTimeout(entry.timer);
		entries.current.delete(key);
		setPending((cur) => cur.filter((p) => p.key !== key));
		return entry;
	}, []);

	const commitNow = useCallback(
		async (key: string, keepalive: boolean) => {
			const entry = entries.current.get(key);
			if (!entry) return;
			if (entry.timer) clearTimeout(entry.timer);
			entry.timer = null;
			entries.current.delete(key);
			try {
				await entry.commit({ keepalive });
				setPending((cur) => cur.filter((p) => p.key !== key));
				callbacks.current.onCommitted?.(key);
			} catch (e) {
				setPending((cur) => cur.filter((p) => p.key !== key));
				callbacks.current.onError?.(e instanceof Error ? e.message : couldNotRemove.current, key);
			}
		},
		[],
	);

	const schedule = useCallback(
		(key: string, label: string, commit: RemovalCommit) => {
			if (entries.current.has(key)) return;
			const entry: Entry = { key, label, commit, timer: null };
			entry.timer = setTimeout(() => void commitNow(key, false), delayMs);
			entries.current.set(key, entry);
			setPending((cur) => [...cur.filter((p) => p.key !== key), { key, label }]);
		},
		[commitNow, delayMs],
	);

	const undo = useCallback((key: string) => void drop(key), [drop]);

	const isPending = useCallback((key: string) => pending.some((p) => p.key === key), [pending]);

	/** Send every waiting removal now. */
	const flush = useCallback(
		(keepalive = true) => {
			for (const key of [...entries.current.keys()]) void commitNow(key, keepalive);
		},
		[commitNow],
	);

	useEffect(() => {
		const onPageHide = () => flush(true);
		window.addEventListener("pagehide", onPageHide);
		return () => {
			window.removeEventListener("pagehide", onPageHide);
			flush(true);
		};
	}, [flush]);

	return { pending, schedule, undo, isPending, flush };
}

export type UndoableRemoval = ReturnType<typeof useUndoableRemoval>;

/**
 * A remove button that asks first, inline. The first click swaps it for
 * "Remove? [Remove] [Cancel]"; only the second click calls onConfirm.
 */
export function ConfirmRemoveButton({
	onConfirm,
	title: titleProp,
	prompt: promptProp,
	confirmText: confirmTextProp,
	disabled,
	className = "rounded p-1 text-text-muted hover:bg-red-3 hover:text-red-11",
	promptClassName = "text-1 text-text-muted",
	confirmClassName = "rounded bg-red-9 px-2 py-0.5 text-1 font-medium text-white hover:bg-red-10",
	cancelClassName = "rounded px-2 py-0.5 text-1 text-text-muted hover:text-text-primary",
	iconSize = 14,
	children,
}: {
	onConfirm: () => void;
	title?: string;
	prompt?: string;
	confirmText?: string;
	disabled?: boolean;
	className?: string;
	promptClassName?: string;
	confirmClassName?: string;
	cancelClassName?: string;
	iconSize?: number;
	/** Button content before the confirm step; a trash icon when omitted. */
	children?: ReactNode;
}) {
	const t = useTranslations("editorDialogs.collaboratorRemoval");
	const title = titleProp ?? t("remove");
	const prompt = promptProp ?? t("removePrompt");
	const confirmText = confirmTextProp ?? t("remove");
	const [asking, setAsking] = useState(false);
	if (!asking) {
		return (
			<button
				type="button"
				title={title}
				aria-label={title}
				disabled={disabled}
				className={className}
				onClick={() => setAsking(true)}
			>
				{children ?? <Trash2 size={iconSize} />}
			</button>
		);
	}
	return (
		// biome-ignore lint/a11y/noNoninteractiveElementInteractions: container keydown so Escape from either the Remove or the Cancel button inside backs out of the confirm; those buttons are the controls
		<span
			role="group"
			aria-label={t("confirmLabel", { title })}
			className="inline-flex shrink-0 items-center gap-1"
			onKeyDown={(e) => {
				if (e.key === "Escape") {
					e.stopPropagation();
					setAsking(false);
				}
			}}
		>
			<span className={promptClassName}>{prompt}</span>
			<button
				type="button"
				// biome-ignore lint/a11y/noAutofocus: focus moves to the button the click just revealed.
				autoFocus
				data-confirm-remove
				className={confirmClassName}
				onClick={() => {
					setAsking(false);
					onConfirm();
				}}
			>
				{confirmText}
			</button>
			<button type="button" className={cancelClassName} onClick={() => setAsking(false)}>
				{t("cancel")}
			</button>
		</span>
	);
}

/** "Removed Ann. Undo" lines for the removals still waiting to be sent. */
export function RemovalUndoBar({
	removal,
	className = "flex items-center justify-between gap-2 rounded-lg border border-border bg-background-tertiary px-3 py-2 text-1 text-text-primary",
	undoClassName = "rounded px-2 py-0.5 text-1 font-semibold text-primary hover:underline",
}: {
	removal: Pick<UndoableRemoval, "pending" | "undo">;
	className?: string;
	undoClassName?: string;
}) {
	const t = useTranslations("editorDialogs.collaboratorRemoval");
	if (removal.pending.length === 0) return null;
	return (
		<div role="status" aria-live="polite" className="space-y-1">
			{removal.pending.map((p) => (
				<div key={p.key} className={className}>
					<span className="min-w-0 truncate">{t("removed", { label: p.label })}</span>
					<button type="button" className={undoClassName} onClick={() => removal.undo(p.key)}>
						{t("undo")}
					</button>
				</div>
			))}
		</div>
	);
}
