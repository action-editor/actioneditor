"use client";

/**
 * Small shared parts of the AI accounts panel: the tab strip, the labels looked up by key, and
 * Add to timeline for a file that is already in the person's library.
 */

import { ListPlus, Loader2 } from "lucide-react";
import { useLocale, useTranslations } from "use-intl";
import type React from "react";
import { useCallback, useRef, useState } from "react";
import type { ProviderBrowseKind, ProviderModelField } from "@/lib/generators/types";
import { sourceAddKind } from "../../services/source-file-kind";
import { type SourceFileRef, sourcePage, sourceRowBlocked } from "../../services/source-timeline-add";
import { addSourceWithToast } from "../SourceAddToTimelineButton";
import type { ImportedProviderFile } from "./provider-api";
import { labelKey } from "./provider-form";

export const BUTTON_QUIET =
	"inline-flex min-h-7 items-center justify-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-11px font-medium text-text-secondary transition-colors hover:border-primary/50 hover:text-text-primary disabled:opacity-60";
// Hover is a ring, not a lighter green: white text on the lighter green is under 4.5:1 in the light theme.
export const BUTTON_PRIMARY =
	"inline-flex min-h-8 items-center justify-center gap-1.5 rounded-lg bg-primary px-3.5 py-1.5 text-1 font-semibold text-primary-foreground hover:ring-2 hover:ring-primary/40 disabled:opacity-60";
export const FIELD_CLASS =
	"w-full rounded-md border border-border bg-background px-2 py-1.5 text-2 text-text-primary placeholder:text-text-muted";

// ── Tabs ─────────────────────────────────────────────────────────────────────

export interface ProviderTab {
	id: string;
	label: string;
	/** A short note after the label, read with it ("Not connected"). */
	note?: string;
}

/**
 * A tab strip a keyboard can use: one stop in the tab order, arrow keys, Home and End move
 * between tabs and choose them. `idPrefix` ties each tab to its panel (`panelProps`).
 */
export function ProviderTabs({
	label,
	tabs,
	value,
	onChange,
	idPrefix,
	size = "normal",
}: {
	label: string;
	tabs: readonly ProviderTab[];
	value: string;
	onChange: (id: string) => void;
	idPrefix: string;
	size?: "normal" | "small";
}) {
	const listRef = useRef<HTMLDivElement | null>(null);
	const onKeyDown = (e: React.KeyboardEvent) => {
		const index = tabs.findIndex((tab) => tab.id === value);
		let next = -1;
		if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (index + 1) % tabs.length;
		else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (index - 1 + tabs.length) % tabs.length;
		else if (e.key === "Home") next = 0;
		else if (e.key === "End") next = tabs.length - 1;
		if (next < 0 || !tabs[next]) return;
		e.preventDefault();
		onChange(tabs[next].id);
		const id = tabId(idPrefix, tabs[next].id);
		requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`[id="${id}"]`)?.focus());
	};
	return (
		<div className="max-w-full overflow-x-auto">
			<div
				ref={listRef}
				role="tablist"
				aria-label={label}
				onKeyDown={onKeyDown}
				className="inline-flex min-w-full gap-1 rounded-md bg-muted p-1"
			>
				{tabs.map((tab) => {
					const selected = tab.id === value;
					return (
						<button
							key={tab.id}
							type="button"
							role="tab"
							id={tabId(idPrefix, tab.id)}
							aria-selected={selected}
							aria-controls={panelId(idPrefix, tab.id)}
							tabIndex={selected ? 0 : -1}
							data-provider-tab={tab.id}
							onClick={() => onChange(tab.id)}
							className={`flex-1 whitespace-nowrap rounded-sm px-3 font-medium transition-colors ${
								size === "small" ? "min-h-7 py-1 text-1" : "min-h-8 py-1.5 text-2"
							} ${selected ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"}`}
						>
							{tab.label}
							{tab.note ? <span className="ml-1.5 text-11px font-normal">({tab.note})</span> : null}
						</button>
					);
				})}
			</div>
		</div>
	);
}

function safeId(raw: string): string {
	return raw.replace(/[^A-Za-z0-9_-]+/g, "-");
}
export function tabId(prefix: string, id: string): string {
	return `${prefix}-tab-${safeId(id)}`;
}
export function panelId(prefix: string, id: string): string {
	return `${prefix}-panel-${safeId(id)}`;
}
/** The attributes of the panel a tab shows. */
export function panelProps(prefix: string, id: string): { role: "tabpanel"; id: string; "aria-labelledby": string } {
	return { role: "tabpanel", id: panelId(prefix, id), "aria-labelledby": tabId(prefix, id) };
}

// ── Labels ───────────────────────────────────────────────────────────────────

/**
 * Names for what a provider sends. A browse kind is looked up as `providers.<id>.browse.<kind>`
 * (the provider's own messages, when it ships some), then by its key under
 * `providerPanel.kinds`; a model field by its key under `providerPanel.fields`. The English
 * label from the data is the fallback, so a provider nobody translated still reads correctly.
 * In English the data's own label is the more exact one ("Image to remix" where the key only
 * says image), so it is shown as sent.
 */
export function useProviderLabels() {
	const root = useTranslations();
	const english = useLocale().toLowerCase().startsWith("en");
	const has = useCallback((key: string) => root.has(key as never), [root]);
	const say = useCallback((key: string) => root(key as never), [root]);

	const kindLabel = useCallback(
		(providerId: string, kind: Pick<ProviderBrowseKind, "kind" | "label">): string => {
			const own = `providers.${providerId}.browse.${kind.kind}`;
			if (/^[\w-]+$/.test(providerId) && /^[\w-]+$/.test(kind.kind) && has(own)) return say(own);
			if (english && kind.label) return kind.label;
			const key = labelKey(kind.kind);
			if (key && has(`providerPanel.kinds.${key}`)) return say(`providerPanel.kinds.${key}`);
			return kind.label || kind.kind;
		},
		[has, say, english],
	);

	const fieldLabel = useCallback(
		(field: Pick<ProviderModelField, "key" | "label">): string => {
			if (english && field.label) return field.label;
			const key = labelKey(field.key);
			if (key && has(`providerPanel.fields.${key}`)) return say(`providerPanel.fields.${key}`);
			return field.label || field.key;
		},
		[has, say, english],
	);

	return { kindLabel, fieldLabel };
}

// ── Add to timeline ──────────────────────────────────────────────────────────

/** A file in the person's library (My Files), as the Sources rows hand one to the timeline. */
export function libraryFileRef(file: Pick<ImportedProviderFile, "url" | "name" | "mime">): SourceFileRef {
	return { provider: "SharedStorage", name: file.name, url: file.url, ...(file.mime ? { contentType: file.mime } : {}) };
}

/**
 * Add to timeline for a file the panel has put in the library. It goes on through the same add
 * a Sources row uses (addSourceWithToast → addSourceFileToTimeline), which places a picture, a
 * video or a sound and says where it went. Nothing is drawn where no editor is open.
 */
export function ProviderAddToTimeline({ file, className }: { file: ImportedProviderFile; className?: string }) {
	const t = useTranslations("providerPanel");
	const [adding, setAdding] = useState(false);
	const ref = libraryFileRef(file);
	if (sourceRowBlocked(ref, sourcePage())) return null;
	if (!sourceAddKind(ref.name, ref.contentType, ref.url).ok) return null;
	return (
		<button
			type="button"
			disabled={adding}
			data-provider-add-to-timeline
			aria-label={t("named", { action: t("addToTimeline"), name: file.name })}
			onClick={() => {
				if (adding) return;
				setAdding(true);
				void addSourceWithToast(ref).finally(() => setAdding(false));
			}}
			className={className ?? BUTTON_QUIET}
		>
			{adding ? <Loader2 size={12} className="animate-spin" aria-hidden /> : <ListPlus size={12} aria-hidden />}
			{t("addToTimeline")}
		</button>
	);
}
