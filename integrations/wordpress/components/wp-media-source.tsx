"use client";

import { Film, Image as ImageIcon, Loader2, Music, Plus, Search } from "lucide-react";
import { useTranslations } from "use-intl";
import { useCallback, useEffect, useState } from "react";
import { getWpHost } from "@/integrations/wordpress/host/host-session";
import { measureMedia, mediaKindOf } from "@/integrations/wordpress/host/measure-media";
import { formatBytes } from "@/integrations/wordpress/host/project-refs";
import { getWpProjectSync } from "@/integrations/wordpress/host/project-sync";
import type { WpMediaItem, WpMediaPage, WpMediaType } from "@/integrations/wordpress/host/site-client";

const PER_PAGE = 24;
/** Above this, adding a file asks first: it is downloaded whole into this browser. */
const ASK_ABOVE_BYTES = 200 * 1024 * 1024;

/** Puts a Media Library file on the timeline, after what is there, and remembers which attachment it came from. */
export async function addWpMediaToProject(
	item: WpMediaItem,
	onProgress?: (got: number, total: number) => void,
	texts: { notWordPress: string; wrongKind: string } = {
		notWordPress: "This editor was not opened from a WordPress site.",
		wrongKind: "Only video, image and audio files can go on the timeline.",
	},
): Promise<void> {
	const sync = getWpProjectSync();
	if (!sync) throw new Error(texts.notWordPress);
	const kind = mediaKindOf(item.mime);
	if (!kind) throw new Error(texts.wrongKind);
	const blob = await sync.libraryFileBlob(item, onProgress);
	const duration =
		kind === "image" ? 5 : item.duration && item.duration > 0 ? item.duration : (await measureMedia(blob, kind)).duration;
	const [{ useProjectStore }, { editorAddMedia }] = await Promise.all([
		import("@/packages/actioneditor-editor/stores/project-store"),
		import("@/packages/actioneditor-editor/services/mcp-editor-ops"),
	]);
	const start = Math.max(0, useProjectStore.getState().project.timeline.duration || 0);
	const url = URL.createObjectURL(blob);
	try {
		const added = await editorAddMedia({ kind, src: url, name: item.title, start, duration, fit: "contain" });
		sync.rememberMedia(added.mediaId, { id: item.id, size: item.size || blob.size, name: item.title });
	} finally {
		URL.revokeObjectURL(url);
	}
}

function KindIcon({ mime }: { mime: string }) {
	const kind = mediaKindOf(mime);
	const Icon = kind === "video" ? Film : kind === "audio" ? Music : ImageIcon;
	return <Icon size={16} className="text-text-muted" />;
}

/**
 * "WordPress": the site's Media Library inside the editor. Search, a type
 * filter and pages, as the plugin's GET /media serves them (a user who cannot
 * edit others' posts sees their own uploads); Add fetches the file through
 * the plugin and puts it on the timeline.
 */
export function WpMediaSource({ compact = false }: { compact?: boolean }) {
	const t = useTranslations("publicPages.wpMediaSource");
	const host = getWpHost();
	const [search, setSearch] = useState("");
	const [query, setQuery] = useState("");
	const [type, setType] = useState<WpMediaType | "">("");
	const [page, setPage] = useState(1);
	const [data, setData] = useState<WpMediaPage | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [adding, setAdding] = useState<Record<number, { busy: boolean; text: string }>>({});
	const [open, setOpen] = useState(!compact);

	useEffect(() => {
		const timer = setTimeout(() => {
			setQuery(search);
			setPage(1);
		}, 300);
		return () => clearTimeout(timer);
	}, [search]);

	useEffect(() => {
		if (!host || !open) return;
		let cancelled = false;
		setLoading(true);
		setError(null);
		host.client
			.mediaPage({ search: query, type, page, perPage: PER_PAGE })
			.then((d) => {
				if (!cancelled) setData(d);
			})
			.catch((err) => {
				if (!cancelled) setError(err instanceof Error ? err.message : t("noAnswer"));
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [host, open, query, type, page, t]);

	const add = useCallback(async (item: WpMediaItem) => {
		if (item.size > ASK_ABOVE_BYTES && !window.confirm(t("confirmLarge", { title: item.title, size: formatBytes(item.size) }))) {
			return;
		}
		const show = (busy: boolean, text: string) => setAdding((a) => ({ ...a, [item.id]: { busy, text } }));
		show(true, t("downloading"));
		try {
			await addWpMediaToProject(
				item,
				(got, total) =>
					show(
						true,
						total
							? t("downloadingPercent", { percent: Math.round((got / total) * 100) })
							: t("downloadingBytes", { size: formatBytes(got) }),
					),
				{ notWordPress: t("notWordPress"), wrongKind: t("wrongKind") },
			);
			show(false, t("added"));
			setTimeout(
				() =>
					setAdding((a) => {
						const { [item.id]: _done, ...rest } = a;
						return rest;
					}),
				2000,
			);
		} catch (err) {
			show(false, err instanceof Error ? err.message : t("addError"));
		}
	}, [t]);

	if (!host) return null;

	return (
		<div data-wp-media-source className="border-b border-border">
			{compact ? (
				<button
					type="button"
					aria-expanded={open}
					onClick={() => setOpen((v) => !v)}
					className="w-full px-3 py-2.5 flex items-center gap-2 text-left hover:bg-background-tertiary transition-colors"
				>
					<span className="text-11px text-text-primary font-medium flex-1 min-w-0 truncate">
						WordPress · {host.session.site}
					</span>
					<span className="text-10px text-text-muted">{t("mediaLibrary")}</span>
				</button>
			) : null}
			{open ? (
				<div className="px-3 pb-3 pt-1 space-y-2">
					<div className="flex items-center gap-1.5">
						<div className="relative flex-1 min-w-0">
							<Search size={12} className="absolute left-2 top-1/2 -translate-y-1/2 text-text-muted" />
							<input
								type="search"
								value={search}
								onChange={(e) => setSearch(e.target.value)}
								placeholder={t("search")}
								aria-label={t("search")}
								className="w-full rounded-md border border-border bg-background-secondary py-1.5 pl-6 pr-2 text-11px text-text-primary"
							/>
						</div>
						<select
							value={type}
							onChange={(e) => {
								setType(e.target.value as WpMediaType | "");
								setPage(1);
							}}
							aria-label={t("fileType")}
							className="rounded-md border border-border bg-background-secondary px-1.5 py-1.5 text-11px text-text-primary"
						>
							<option value="">{t("typeAll")}</option>
							<option value="video">{t("typeVideo")}</option>
							<option value="image">{t("typeImages")}</option>
							<option value="audio">{t("typeAudio")}</option>
						</select>
					</div>
					{error ? <p className="text-11px text-red-11">{error}</p> : null}
					{loading && !data ? (
						<div className="flex items-center gap-2 py-4 text-11px text-text-muted">
							<Loader2 size={12} className="animate-spin" /> {t("loading")}
						</div>
					) : data && data.items.length === 0 ? (
						<p className="py-3 text-11px text-text-muted">{query ? t("noMatch", { query }) : t("noFiles")}</p>
					) : (
						<ul className={`grid gap-1.5 ${compact ? "grid-cols-2" : "grid-cols-2 sm:grid-cols-3 md:grid-cols-4"}`}>
							{(data?.items ?? []).map((item) => {
								const state = adding[item.id];
								const busy = state?.busy === true;
								return (
									<li
										key={item.id}
										data-wp-media-item={item.id}
										className="rounded-md border border-border bg-background-secondary overflow-hidden flex flex-col"
									>
										<div className="aspect-video bg-background-tertiary flex items-center justify-center overflow-hidden">
											{item.thumb ? (
												// biome-ignore lint/performance/noImgElement: a site's own thumbnail, any host.
												<img src={item.thumb} alt="" className="h-full w-full object-cover" loading="lazy" />
											) : mediaKindOf(item.mime) === "video" ? (
												<video
													src={`${host.client.fileUrl(item.id)}#t=0.5`}
													preload="metadata"
													muted
													playsInline
													className="h-full w-full object-cover"
												/>
											) : (
												<KindIcon mime={item.mime} />
											)}
										</div>
										<div className="p-1.5 space-y-1 min-w-0">
											<div className="text-11px text-text-primary truncate" title={item.title}>
												{item.title}
											</div>
											<div className="text-10px text-text-muted truncate">
												{formatBytes(item.size)}
												{item.duration ? ` · ${Math.round(item.duration)} s` : ""}
												{item.width && item.height ? ` · ${item.width}×${item.height}` : ""}
											</div>
											<button
												type="button"
												disabled={busy}
												onClick={() => void add(item)}
												className="w-full flex items-center justify-center gap-1 rounded border border-dashed border-border px-1.5 py-1 text-10px text-text-secondary hover:text-text-primary hover:border-primary/50 disabled:opacity-60"
											>
												{busy ? <Loader2 size={10} className="animate-spin" /> : <Plus size={10} />}
												{state?.text ?? t("add", { size: formatBytes(item.size) })}
											</button>
										</div>
									</li>
								);
							})}
						</ul>
					)}
					{data && data.pages > 1 ? (
						<div className="flex items-center justify-between text-10px text-text-muted">
							<button
								type="button"
								disabled={page <= 1 || loading}
								onClick={() => setPage((p) => Math.max(1, p - 1))}
								className="px-2 py-1 rounded border border-border disabled:opacity-40"
							>
								{t("previous")}
							</button>
							<span>
								{t("pageOf", { page: data.page, pages: data.pages, count: data.total })}
							</span>
							<button
								type="button"
								disabled={page >= data.pages || loading}
								onClick={() => setPage((p) => p + 1)}
								className="px-2 py-1 rounded border border-border disabled:opacity-40"
							>
								{t("next")}
							</button>
						</div>
					) : data ? (
						<p className="text-10px text-text-muted">
							{t("fileCount", { count: data.total })}
						</p>
					) : null}
				</div>
			) : null}
		</div>
	);
}
