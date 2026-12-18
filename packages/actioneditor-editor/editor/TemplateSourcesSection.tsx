"use client";

/**
 * "From template packs" in the template menu (ProjectSwitcher): what the
 * site's template sources offer beyond its starters, and taking one.
 *
 * The starters are already in the list above it, read through the template
 * list, so a source that says it holds them (`capabilities.starters`) is not
 * shown a second time. Everything here comes through /api/template-sources
 * (lib/template/sources/catalog.ts), which is for accounts: a guest's menu
 * has no such section and asks for nothing.
 *
 * "Use this template" makes the person's own copy on the server and opens it
 * as the menu opens any other template.
 */

import { missingClipKinds, onClipKindsChanged } from "@actioneditor/core";
import { Loader2, Puzzle } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import type { TemplateCatalogItem, TemplateSourceSummary } from "@/lib/template/sources/catalog";
import { openEditorTab } from "../services/editor-tabs";

interface SourcePage {
	source: TemplateSourceSummary;
	items: TemplateCatalogItem[];
	nextCursor: string | null;
}

const SEARCH_WAIT_MS = 250;

async function readJson<T>(url: string, signal: AbortSignal): Promise<T | null> {
	const res = await fetch(url, { signal, headers: { Accept: "application/json" } });
	if (!res.ok) return null;
	return (await res.json()) as T;
}

function itemsUrl(sourceId: string, query: string, cursor?: string | null): string {
	const params = new URLSearchParams({ source: sourceId });
	if (query) params.set("q", query);
	if (cursor) params.set("cursor", cursor);
	return `/api/template-sources/items?${params.toString()}`;
}

/** The plugin clip kinds an item needs that are not loaded in this editor. */
function useMissingKinds(): (item: TemplateCatalogItem) => string[] {
	const [, setTick] = useState(0);
	useEffect(() => onClipKindsChanged(() => setTick((n) => n + 1)), []);
	return (item) => missingClipKinds((item.requires?.clipKinds ?? []).map((kind) => ({ kind })));
}

export function TemplateSourcesSection({
	search,
	disabled,
	onBusyChange,
}: {
	/** The menu's own search box. */
	search: string;
	disabled?: boolean;
	onBusyChange?: (busy: boolean) => void;
}) {
	const t = useTranslations("editorPanelsB.projectSwitcher");
	const [pages, setPages] = useState<SourcePage[]>([]);
	const [chosen, setChosen] = useState<string | null>(null);
	const [loadingMore, setLoadingMore] = useState(false);
	const [taking, setTaking] = useState<string | null>(null);
	const [failed, setFailed] = useState<string | null>(null);
	const missingOf = useMissingKinds();
	const query = search.trim().slice(0, 100);
	const alive = useRef(true);
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);

	useEffect(() => {
		const abort = new AbortController();
		const timer = window.setTimeout(async () => {
			try {
				const listed = await readJson<{ sources?: TemplateSourceSummary[] }>("/api/template-sources", abort.signal);
				const sources = (listed?.sources ?? []).filter((s) => s && typeof s.id === "string" && !s.capabilities?.starters);
				const read = await Promise.all(
					sources.map(async (source) => {
						const page = await readJson<{ items?: TemplateCatalogItem[]; nextCursor?: string | null }>(itemsUrl(source.id, query), abort.signal).catch(() => null);
						return { source, items: Array.isArray(page?.items) ? page.items : [], nextCursor: page?.nextCursor ?? null };
					}),
				);
				if (!abort.signal.aborted) setPages(read.filter((p) => p.items.length > 0));
			} catch {
				// Signed out, offline or closed: the menu simply has no such section.
				if (!abort.signal.aborted) setPages([]);
			}
		}, SEARCH_WAIT_MS);
		return () => {
			window.clearTimeout(timer);
			abort.abort();
		};
	}, [query]);

	const shown = pages.find((p) => p.source.id === chosen) ?? pages[0] ?? null;

	const handleMore = useCallback(async () => {
		if (!shown?.nextCursor) return;
		setLoadingMore(true);
		try {
			const page = await readJson<{ items?: TemplateCatalogItem[]; nextCursor?: string | null }>(
				itemsUrl(shown.source.id, query, shown.nextCursor),
				new AbortController().signal,
			);
			if (!alive.current) return;
			const more = Array.isArray(page?.items) ? page.items : [];
			setPages((prev) =>
				prev.map((p) => {
					if (p.source.id !== shown.source.id) return p;
					const have = new Set(p.items.map((i) => i.id));
					return { ...p, items: [...p.items, ...more.filter((i) => !have.has(i.id))], nextCursor: page?.nextCursor ?? null };
				}),
			);
		} catch {
			/* the button stays: the person can ask again */
		} finally {
			if (alive.current) setLoadingMore(false);
		}
	}, [shown, query]);

	const handleUse = useCallback(
		async (sourceId: string, item: TemplateCatalogItem) => {
			setTaking(item.id);
			setFailed(null);
			onBusyChange?.(true);
			try {
				const res = await fetch("/api/template-sources/instantiate", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ sourceId, itemId: item.id }),
				});
				const made = res.ok ? ((await res.json()) as { id?: string; name?: string }) : null;
				if (!made?.id) throw new Error(`instantiate failed: ${res.status}`);
				// Opens as a tab, as choosing a template in the list above does.
				await openEditorTab({ templateId: made.id, title: made.name ?? item.title });
			} catch (err) {
				console.error("[TemplateSourcesSection] Failed to use template:", err);
				if (alive.current) setFailed(item.id);
			} finally {
				if (alive.current) setTaking(null);
				onBusyChange?.(false);
			}
		},
		[onBusyChange],
	);

	if (!shown) return null;

	return (
		<div data-template-sources>
			<div className="px-3 py-2 border-t border-border space-y-2">
				<div className="text-1 font-medium text-text-muted uppercase tracking-wider flex items-center gap-2">
					<Puzzle className="w-3 h-3" />
					{t("sourcesTitle")}
				</div>
				{pages.length > 1 ? (
					<div className="flex flex-wrap gap-1" role="group" aria-label={t("sourcesSwitcher")}>
						{pages.map((p) => (
							<button
								key={p.source.id}
								type="button"
								aria-pressed={p.source.id === shown.source.id}
								onClick={() => setChosen(p.source.id)}
								className={`text-10px px-1.5 py-0.5 rounded-full ${p.source.id === shown.source.id ? "bg-primary/15 text-primary" : "bg-background-tertiary text-text-muted"}`}
							>
								{p.source.label}
							</button>
						))}
					</div>
				) : null}
			</div>
			<div className="max-h-64 overflow-y-auto px-2 pb-2 space-y-1">
				{shown.items.map((item) => {
					const missing = missingOf(item);
					const busy = taking === item.id;
					return (
						<div key={item.id} data-template-source-item={item.id} className="flex items-start gap-3 px-3 py-2.5 rounded-lg hover:bg-background-secondary">
							<div className="w-12 h-12 shrink-0 rounded-md bg-background-tertiary overflow-hidden flex items-center justify-center text-text-muted">
								{item.thumbnail ? (
									<img src={item.thumbnail} alt="" loading="lazy" referrerPolicy="no-referrer" className="w-full h-full object-cover" />
								) : (
									<Puzzle className="w-4 h-4" />
								)}
							</div>
							<div className="flex-1 min-w-0">
								<div className="text-2 font-medium text-text-primary truncate">{item.title}</div>
								<div className="text-10px text-text-muted flex flex-wrap items-center gap-x-2 gap-y-1">
									{item.ratio ? <span>{item.ratio}</span> : null}
									{item.duration ? <span>{t("sourcesSeconds", { count: Math.round(item.duration) })}</span> : null}
									{missing.length > 0 ? (
										<span data-template-needs-plugin title={t("sourcesNeedsPluginHint", { kinds: missing.join(", ") })} className="px-1.5 py-0.5 rounded bg-amber-9/15 text-amber-11">
											{t("sourcesNeedsPlugin")}
										</span>
									) : null}
								</div>
								{missing.length > 0 ? <p className="mt-1 text-10px text-text-muted">{t("sourcesNeedsPluginHint", { kinds: missing.join(", ") })}</p> : null}
								<button
									type="button"
									onClick={() => void handleUse(shown.source.id, item)}
									disabled={disabled || taking !== null}
									className="mt-1.5 inline-flex items-center gap-1.5 text-10px font-medium px-2 py-1 rounded-md bg-primary text-primary-foreground hover:bg-primary-hover disabled:opacity-50"
								>
									{busy ? <Loader2 className="w-3 h-3 animate-spin" /> : null}
									{busy ? t("sourcesUsing") : t("sourcesUse")}
								</button>
								{failed === item.id ? (
									<p role="alert" className="mt-1 text-10px text-red-11">
										{t("sourcesUseFailed")}
									</p>
								) : null}
							</div>
						</div>
					);
				})}
				{shown.nextCursor ? (
					<button
						type="button"
						onClick={() => void handleMore()}
						disabled={loadingMore}
						className="w-full text-10px px-3 py-2 rounded-lg text-text-muted hover:bg-background-secondary disabled:opacity-50"
					>
						{loadingMore ? t("loading") : t("sourcesMore")}
					</button>
				) : null}
			</div>
		</div>
	);
}
