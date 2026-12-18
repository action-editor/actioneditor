"use client";

/**
 * One list out of a person's connected AI account (avatars, voices, videos, files…), drawn from
 * `/api/providers/<id>/browse`: a paged grid with a search box where the vendor can search,
 * folders that open and a way back, and a tile per entry by what the list holds (a picture, a
 * clip that plays on hover or tap, a sound with a play button, or a plain row).
 *
 * Two uses share it. In the panel's tabs an importable entry has Add to library, then Add to
 * timeline. As a picker (`onPick`) each entry has Choose instead: that is how a form's
 * `browse` field picks an avatar or a voice.
 *
 * A vendor's thumbnail and preview addresses are short-lived: they are shown and never kept.
 */

import { ArrowLeft, Check, Folder, Loader2, Pause, Play, RefreshCw, Search } from "lucide-react";
import { useTranslations } from "use-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { create } from "zustand";
import type { ProviderBrowseItem, ProviderBrowseKind } from "@/lib/generators/types";
import { toast } from "../../stores/notification-store";
import { fetchBrowsePage, type ImportedProviderFile, importProviderEntry, ProviderApiError } from "./provider-api";
import { formatDuration, metaChips, previewIsVideo } from "./provider-form";
import { BUTTON_QUIET, FIELD_CLASS, ProviderAddToTimeline } from "./provider-ui";

const PAGE_SIZE = 24;
const SEARCH_DELAY_MS = 350;

type ImportState = { state: "busy" } | { state: "done"; file: ImportedProviderFile } | { state: "error"; message: string };

/**
 * What was added to the library this session, by entry, so the Add to timeline button is still
 * there after a change of tab. Our own library addresses only.
 */
const useImportsStore = create<{ byEntry: Record<string, ImportState>; set: (key: string, value: ImportState) => void }>((set) => ({
	byEntry: {},
	set: (key, value) => set((s) => ({ byEntry: { ...s.byEntry, [key]: value } })),
}));

const entryKey = (providerId: string, kind: string, id: string) => `${providerId}\u0000${kind}\u0000${id}`;

/** What a form keeps of a chosen entry: its id, and its name and picture to show beside the field. */
export interface PickedBrowseItem {
	id: string;
	name: string;
	thumbnailUrl?: string;
}

export function ProviderBrowseGrid({
	providerId,
	providerLabel,
	kind,
	kindLabel,
	onPick,
	pickedId,
	onNotConnected,
}: {
	providerId: string;
	providerLabel: string;
	kind: ProviderBrowseKind;
	kindLabel: string;
	/** Picker mode: an entry is chosen, not imported. */
	onPick?: (item: PickedBrowseItem) => void;
	pickedId?: string;
	/** The server said this account has no working key (409). */
	onNotConnected?: () => void;
}) {
	const t = useTranslations("providerPanel");
	const picking = Boolean(onPick);
	const [items, setItems] = useState<ProviderBrowseItem[]>([]);
	const [nextCursor, setNextCursor] = useState<string | undefined>();
	const [loading, setLoading] = useState<"first" | "more" | null>("first");
	const [error, setError] = useState<string | null>(null);
	const [typed, setTyped] = useState("");
	const [query, setQuery] = useState("");
	const [folders, setFolders] = useState<{ id: string; name: string }[]>([]);
	const [reload, setReload] = useState(0);
	const [previewId, setPreviewId] = useState<string | null>(null);
	const [playingId, setPlayingId] = useState<string | null>(null);
	const [announce, setAnnounce] = useState("");
	const audioRef = useRef<HTMLAudioElement | null>(null);
	const requestRef = useRef(0);
	const imports = useImportsStore((s) => s.byEntry);
	const parentId = folders[folders.length - 1]?.id;
	const notConnectedRef = useRef(onNotConnected);
	notConnectedRef.current = onNotConnected;

	// Typed text narrows the list a moment after the last key.
	useEffect(() => {
		const handle = setTimeout(() => setQuery(typed.trim()), SEARCH_DELAY_MS);
		return () => clearTimeout(handle);
	}, [typed]);

	// The first page, whenever the list, the folder or the search changes.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `reload` is the Try again button.
	useEffect(() => {
		const controller = new AbortController();
		const request = ++requestRef.current;
		setLoading("first");
		setError(null);
		setItems([]);
		setNextCursor(undefined);
		fetchBrowsePage(providerId, { kind: kind.kind, parentId, q: query, limit: PAGE_SIZE }, { signal: controller.signal })
			.then((page) => {
				if (request !== requestRef.current) return;
				setItems(page.items);
				setNextCursor(page.nextCursor);
				setLoading(null);
				setAnnounce(page.items.length === 0 ? t("browse.announceEmpty") : t("browse.announceCount", { count: page.items.length }));
			})
			.catch((err: unknown) => {
				if (controller.signal.aborted || request !== requestRef.current) return;
				setLoading(null);
				if (err instanceof ProviderApiError && err.notConnected) {
					notConnectedRef.current?.();
					setError(t("browse.notConnected", { provider: providerLabel }));
					return;
				}
				setError(err instanceof Error && err.message ? err.message : t("browse.loadFailed"));
			});
		return () => controller.abort();
	}, [providerId, kind.kind, parentId, query, reload, providerLabel, t]);

	// A sound stops when the list goes away.
	useEffect(
		() => () => {
			audioRef.current?.pause();
			audioRef.current = null;
		},
		[],
	);

	const loadMore = useCallback(() => {
		if (!nextCursor || loading) return;
		const request = requestRef.current;
		setLoading("more");
		fetchBrowsePage(providerId, { kind: kind.kind, parentId, q: query, cursor: nextCursor, limit: PAGE_SIZE })
			.then((page) => {
				if (request !== requestRef.current) return;
				setItems((current) => {
					const seen = new Set(current.map((i) => i.id));
					const merged = [...current, ...page.items.filter((i) => !seen.has(i.id))];
					setAnnounce(t("browse.announceCount", { count: merged.length }));
					return merged;
				});
				setNextCursor(page.nextCursor);
				setLoading(null);
			})
			.catch((err: unknown) => {
				if (request !== requestRef.current) return;
				setLoading(null);
				toast.error(t("browse.loadFailed"), err instanceof Error ? err.message : undefined);
			});
	}, [nextCursor, loading, providerId, kind.kind, parentId, query, t]);

	const togglePlay = (item: ProviderBrowseItem) => {
		const src = item.previewUrl ?? item.mediaUrl;
		if (!src) return;
		if (playingId === item.id) {
			audioRef.current?.pause();
			setPlayingId(null);
			return;
		}
		audioRef.current?.pause();
		const audio = new Audio(src);
		audioRef.current = audio;
		audio.onended = () => setPlayingId((current) => (current === item.id ? null : current));
		audio.onerror = () => setPlayingId((current) => (current === item.id ? null : current));
		setPlayingId(item.id);
		void audio.play().catch(() => setPlayingId((current) => (current === item.id ? null : current)));
	};

	const addToLibrary = async (item: ProviderBrowseItem) => {
		const key = entryKey(providerId, kind.kind, item.id);
		const store = useImportsStore.getState();
		if (store.byEntry[key]?.state === "busy") return;
		store.set(key, { state: "busy" });
		setAnnounce(t("browse.adding", { name: item.name }));
		try {
			const { file, alreadyImported } = await importProviderEntry(providerId, { kind: kind.kind, id: item.id });
			useImportsStore.getState().set(key, { state: "done", file });
			setAnnounce(t(alreadyImported ? "browse.alreadyInLibrary" : "browse.added", { name: item.name }));
		} catch (err) {
			const message = err instanceof Error && err.message ? err.message : t("browse.addFailed");
			useImportsStore.getState().set(key, { state: "error", message });
			setAnnounce(message);
			if (err instanceof ProviderApiError && err.notConnected) notConnectedRef.current?.();
		}
	};

	const openFolder = (item: ProviderBrowseItem) => {
		setTyped("");
		setQuery("");
		setFolders((current) => [...current, { id: item.id, name: item.name }]);
	};

	const visual = kind.media === "image" || kind.media === "video";

	const chips = (item: ProviderBrowseItem) => {
		const duration = formatDuration(item.durationSec);
		const meta = metaChips(item.meta);
		if (!duration && !item.status && meta.length === 0) return null;
		return (
			<div className="flex flex-wrap items-center gap-1">
				{duration ? <span className="rounded bg-background-elevated px-1.5 py-0.5 text-10px text-text-secondary">{duration}</span> : null}
				{item.status ? (
					<span className="rounded border border-border bg-background-elevated px-1.5 py-0.5 text-10px font-semibold text-text-primary" data-provider-item-status>
						{item.status}
					</span>
				) : null}
				{meta.map((chip) => (
					<span key={chip} className="rounded bg-background-elevated px-1.5 py-0.5 text-10px text-text-secondary">
						{chip}
					</span>
				))}
			</div>
		);
	};

	const actions = (item: ProviderBrowseItem) => {
		if (item.isFolder) {
			return (
				<button type="button" className={BUTTON_QUIET} onClick={() => openFolder(item)} aria-label={t("named", { action: t("browse.open"), name: item.name })}>
					<Folder size={12} aria-hidden />
					{t("browse.open")}
				</button>
			);
		}
		if (picking) {
			const chosen = pickedId === item.id;
			return (
				<button
					type="button"
					className={BUTTON_QUIET}
					aria-pressed={chosen}
					aria-label={t("named", { action: t(chosen ? "browse.chosen" : "browse.choose"), name: item.name })}
					data-provider-choose
					onClick={() => onPick?.({ id: item.id, name: item.name, ...(item.thumbnailUrl ? { thumbnailUrl: item.thumbnailUrl } : {}) })}
				>
					{chosen ? <Check size={12} aria-hidden /> : null}
					{t(chosen ? "browse.chosen" : "browse.choose")}
				</button>
			);
		}
		if (!kind.importable) return null;
		const state = imports[entryKey(providerId, kind.kind, item.id)];
		if (state?.state === "done") {
			return (
				<div className="flex flex-wrap items-center gap-1.5">
					<span className="inline-flex items-center gap-1 text-11px text-text-secondary">
						<Check size={12} aria-hidden />
						{t("browse.inLibrary")}
					</span>
					<ProviderAddToTimeline file={state.file} />
				</div>
			);
		}
		return (
			<div className="flex flex-col items-start gap-1">
				<button
					type="button"
					className={BUTTON_QUIET}
					disabled={state?.state === "busy"}
					data-provider-import
					aria-label={t("named", { action: t(state?.state === "busy" ? "browse.addingShort" : "browse.addToLibrary"), name: item.name })}
					onClick={() => void addToLibrary(item)}
				>
					{state?.state === "busy" ? <Loader2 size={12} className="animate-spin" aria-hidden /> : null}
					{t(state?.state === "busy" ? "browse.addingShort" : "browse.addToLibrary")}
				</button>
				{state?.state === "error" ? <p className="text-11px text-red-11">{state.message}</p> : null}
			</div>
		);
	};

	const playButton = (item: ProviderBrowseItem) => {
		if (!(item.previewUrl ?? item.mediaUrl)) return null;
		const playing = playingId === item.id;
		return (
			<button
				type="button"
				onClick={() => togglePlay(item)}
				aria-pressed={playing}
				aria-label={t(playing ? "browse.pauseNamed" : "browse.playNamed", { name: item.name })}
				className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-border text-text-secondary hover:border-primary/50 hover:text-text-primary"
			>
				{playing ? <Pause size={13} aria-hidden /> : <Play size={13} aria-hidden />}
			</button>
		);
	};

	const tile = (item: ProviderBrowseItem) => {
		const clip = !item.isFolder && previewIsVideo(item, kind.media) ? item.previewUrl : undefined;
		const previewing = Boolean(clip) && previewId === item.id;
		return (
			<li
				key={item.id}
				data-provider-item={item.id}
				className={`flex min-w-0 flex-col gap-1.5 rounded-lg border bg-background/40 p-2 ${pickedId === item.id ? "border-primary" : "border-border"}`}
			>
				{/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: hover only starts the same preview the play button inside toggles from the keyboard. */}
				<div
					className="relative aspect-[4/3] overflow-hidden rounded-md bg-background-elevated"
					onMouseEnter={clip ? () => setPreviewId(item.id) : undefined}
					onMouseLeave={clip ? () => setPreviewId((current) => (current === item.id ? null : current)) : undefined}
				>
					{item.isFolder ? (
						<div className="flex h-full w-full items-center justify-center text-text-muted">
							<Folder size={28} aria-hidden />
						</div>
					) : item.thumbnailUrl ? (
						<img src={item.thumbnailUrl} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-full w-full object-cover" />
					) : null}
					{previewing ? (
						<video
							src={clip}
							autoPlay
							muted
							loop
							playsInline
							aria-hidden
							tabIndex={-1}
							className="absolute inset-0 h-full w-full bg-black object-cover"
						/>
					) : null}
					{clip ? (
						<button
							type="button"
							onClick={() => setPreviewId((current) => (current === item.id ? null : item.id))}
							aria-pressed={previewing}
							aria-label={t(previewing ? "browse.stopPreviewNamed" : "browse.previewNamed", { name: item.name })}
							className="absolute bottom-1.5 right-1.5 flex h-7 w-7 items-center justify-center rounded-full bg-black/70 text-white hover:bg-black"
						>
							{previewing ? <Pause size={12} aria-hidden /> : <Play size={12} aria-hidden />}
						</button>
					) : null}
				</div>
				<p className="truncate text-11px font-semibold text-text-primary" title={item.name}>
					{item.name}
				</p>
				{chips(item)}
				{actions(item)}
			</li>
		);
	};

	const row = (item: ProviderBrowseItem) => (
		<li
			key={item.id}
			data-provider-item={item.id}
			className={`flex min-w-0 flex-wrap items-center gap-2 rounded-lg border bg-background/40 px-2.5 py-2 ${pickedId === item.id ? "border-primary" : "border-border"}`}
		>
			{item.isFolder ? <Folder size={16} className="shrink-0 text-text-muted" aria-hidden /> : kind.media === "audio" ? playButton(item) : null}
			<div className="min-w-0 flex-1 basis-40 space-y-1">
				<p className="truncate text-11px font-semibold text-text-primary" title={item.name}>
					{item.name}
				</p>
				{chips(item)}
			</div>
			{actions(item)}
		</li>
	);

	return (
		<div className="flex min-w-0 flex-col gap-3" data-provider-browse={kind.kind}>
			<p role="status" aria-live="polite" className="sr-only">
				{loading === "first" ? t("browse.loading", { kind: kindLabel }) : announce}
			</p>

			{folders.length > 0 || kind.searchable ? (
				<div className="flex flex-wrap items-center gap-2">
					{folders.length > 0 ? (
						<>
							<button type="button" className={BUTTON_QUIET} onClick={() => setFolders((current) => current.slice(0, -1))}>
								<ArrowLeft size={12} aria-hidden />
								{t("browse.back")}
							</button>
							<span className="min-w-0 truncate text-11px text-text-secondary">{[kindLabel, ...folders.map((f) => f.name)].join(" / ")}</span>
						</>
					) : null}
					{kind.searchable ? (
						<div className="relative ml-auto min-w-0 flex-1 basis-48 sm:max-w-xs">
							<Search size={13} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-text-muted" aria-hidden />
							<input
								type="search"
								value={typed}
								onChange={(e) => setTyped(e.target.value)}
								aria-label={t("browse.search", { kind: kindLabel })}
								placeholder={t("browse.search", { kind: kindLabel })}
								className={`${FIELD_CLASS} pl-7`}
							/>
						</div>
					) : null}
				</div>
			) : null}

			{loading === "first" ? (
				<div className="flex items-center justify-center gap-2 py-10 text-1 text-text-secondary" aria-hidden>
					<Loader2 size={14} className="animate-spin" />
					{t("browse.loading", { kind: kindLabel })}
				</div>
			) : error ? (
				<div role="alert" className="flex flex-col items-center gap-2 py-8 text-center">
					<p className="max-w-sm text-1 text-red-11">{error}</p>
					<button type="button" className={BUTTON_QUIET} onClick={() => setReload((n) => n + 1)}>
						<RefreshCw size={12} aria-hidden />
						{t("tryAgain")}
					</button>
				</div>
			) : items.length === 0 ? (
				<p className="py-8 text-center text-1 text-text-secondary" data-provider-empty>
					{query ? t("browse.emptySearch", { query }) : t("browse.empty", { kind: kindLabel, provider: providerLabel })}
				</p>
			) : (
				<>
					<ul
						aria-label={kindLabel}
						className={visual ? "grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-4" : "flex flex-col gap-1.5"}
					>
						{items.map((item) => (visual ? tile(item) : row(item)))}
					</ul>
					{nextCursor ? (
						<div className="flex justify-center">
							<button type="button" className={BUTTON_QUIET} onClick={loadMore} disabled={loading === "more"} data-provider-load-more>
								{loading === "more" ? <Loader2 size={12} className="animate-spin" aria-hidden /> : null}
								{t(loading === "more" ? "browse.loadingMore" : "browse.loadMore")}
							</button>
						</div>
					) : null}
				</>
			)}
		</div>
	);
}
