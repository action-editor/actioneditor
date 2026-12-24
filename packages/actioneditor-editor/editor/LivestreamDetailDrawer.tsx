"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	ChevronDown,
	ChevronLeft,
	ChevronUp,
	Copy,
	Film,
	GripVertical,
	ImageIcon,
	Loader2,
	Music,
	Play,
	Plus,
	SkipForward,
	Trash2,
	X,
} from "lucide-react";
import { useTranslations } from "use-intl";
import type { PipelineConfig } from "./PipelineSidebar";
import { openTemplateInEditor } from "./host-open-template";
import {
	LibraryFilePicker,
	type LibraryFileKind,
	type LibraryPickedFile,
} from "./LibraryFilePicker";
import { LocalFilePicker, LocalPlayerPanel } from "./LocalLivestreamParts";
import { isLocalLivestreamId } from "@/lib/editor/session";
import {
	groupLookupFromPipelines,
	localPlaylistPayload,
	type LocalLivestreamRow,
	type LocalStreamOut,
} from "@/lib/livestream/local-playlist";
import {
	deleteLocalLivestream,
	patchLocalLivestreamRow,
	readLocalLivestream,
	resolveLocalPlayableUrl,
	subscribeLocalLivestreams,
} from "../services/local-livestreams";
import {
	DEFAULT_IMAGE_HOLD_SEC,
	LIVESTREAM_RATIO_PRESETS,
	canvasLabel,
	classifySourceMedia,
	isLivestreamPresetRatio,
	livestreamPollMs,
	parseCanvasRatio,
	parseIdleImageUrl,
	playlistCanvasPixels,
	ratioFromPixels,
	ratiosMatch,
	type CanvasRatio,
	type PlaylistItemKind,
	type SourceMediaKind,
} from "@/lib/livestream/settings";

type DrawerTab = "playlist" | "obs";

type ItemRow = {
	id: string;
	kind: PlaylistItemKind;
	name: string | null;
	pipelineId: string | null;
	groupId: string | null;
	fileId: string | null;
	url: string | null;
	localGroupId: string | null;
	rowCount: number;
	missing: boolean;
	mediaKind?: SourceMediaKind | null;
	durationSec?: number | null;
	assignedRatios?: string[];
	templateId?: string | null;
	previewUrl?: string | null;
	mismatch?: boolean;
};

type PickedMedia = {
	url: string;
	name: string;
	fileId?: string;
	mediaKind: SourceMediaKind;
};

const LIBRARY_MEDIA_ACCEPT: LibraryFileKind[] = ["video", "image", "audio"];

type PlaylistPayload = {
	id: string;
	name: string;
	settings: {
		canvasRatio: string;
		canvasWidth?: number;
		canvasHeight?: number;
		loop: boolean;
		enabled?: boolean;
		restartEveryHours?: number | null;
		liveStartedAt?: string | null;
		idleImageUrl?: string | null;
		idleImageName?: string | null;
		endItem: ItemRow | Record<string, unknown> | null;
		items?: unknown[];
		groups?: Record<string, unknown>;
	};
	playhead: {
		nowPlayingItemId: string | null;
		nowPlayingSlotIndex: number;
		skipEpoch: number;
	};
	items: ItemRow[];
};

function videoGroupsFromPipelines(
	pipelines: PipelineConfig[],
	canvas: CanvasRatio,
) {
	const out: Array<{
		pipelineId: string;
		pipelineName: string;
		groupId: string;
		name: string;
		templateId: string | null;
		assignedRatios: string[];
	}> = [];
	for (const p of pipelines) {
		const groups =
			((p.generation_settings as { bulkGenerate?: { groups?: Array<Record<string, unknown>> } })
				?.bulkGenerate?.groups) ?? [];
		for (const g of groups) {
			if (g.kind === "folder") continue;
			const id = typeof g.id === "string" ? g.id : "";
			if (!id) continue;
			const byRatio = (g.templatesByRatio ?? {}) as Record<string, string>;
			const assignedRatios = Object.entries(byRatio)
				.filter(([, tid]) => !!tid?.trim())
				.map(([r]) => r);
			out.push({
				pipelineId: p.id,
				pipelineName: p.name,
				groupId: id,
				name: typeof g.name === "string" ? g.name : "Group",
				templateId:
					byRatio[canvas] ||
					byRatio["16:9"] ||
					byRatio["9:16"] ||
					Object.values(byRatio)[0] ||
					null,
				assignedRatios,
			});
		}
	}
	return out;
}

function probeMediaRatio(
	url: string,
	kind: SourceMediaKind,
): Promise<CanvasRatio | null> {
	return new Promise((resolve) => {
		if (kind === "audio") {
			resolve(null);
			return;
		}
		const finish = (w: number, h: number) => resolve(ratioFromPixels(w, h));
		if (kind === "image") {
			const img = new Image();
			img.onload = () => finish(img.naturalWidth, img.naturalHeight);
			img.onerror = () => resolve(null);
			img.src = url;
			return;
		}
		const v = document.createElement("video");
		v.preload = "metadata";
		v.onloadedmetadata = () => finish(v.videoWidth, v.videoHeight);
		v.onerror = () => resolve(null);
		v.src = url;
	});
}

function toPickedMedia(file: LibraryPickedFile): PickedMedia {
	return {
		url: file.url,
		name: file.name,
		fileId: file.fileId,
		mediaKind: classifySourceMedia(
			file.name,
			file.url,
			file.contentType ?? "",
		),
	};
}

function sourceItemFromMedia(file: PickedMedia, durationSec?: number) {
	return {
		kind: "source" as const,
		pipelineId: null,
		fileId: file.fileId ?? null,
		url: file.url,
		name: file.name,
		mediaKind: file.mediaKind,
		durationSec:
			file.mediaKind === "image"
				? durationSec ?? DEFAULT_IMAGE_HOLD_SEC
				: durationSec,
	};
}

function MediaGlyph({ kind }: { kind: SourceMediaKind }) {
	if (kind === "image") return <ImageIcon size={14} className="text-emerald-11 shrink-0" />;
	if (kind === "audio") return <Music size={14} className="text-amber-11 shrink-0" />;
	return <Film size={14} className="text-violet-11 shrink-0" />;
}

function ItemPreview({
	item,
	src: srcProp,
	local = false,
}: {
	item: ItemRow;
	src?: string | null;
	local?: boolean;
}) {
	const t = useTranslations("editorPanelsA.livestreamDetailDrawer");
	const src = srcProp || item.previewUrl || item.url;
	if (!src) {
		return (
			<div className="w-full h-full flex items-center justify-center text-10px text-gray-11 px-3 text-center">
				{item.kind === "template_group"
					? local
						? t("previewLocalGroup")
						: t("previewNoBaked")
					: local
						? t("previewLocalMissing")
						: t("previewNoUrl")}
			</div>
		);
	}
	if (item.kind === "source" && item.mediaKind === "image") {
		return (
			<img src={src} alt="" className="w-full h-full object-contain" />
		);
	}
	if (item.kind === "source" && item.mediaKind === "audio") {
		return (
			<div className="w-full h-full flex flex-col items-center justify-center gap-2 px-3">
				<Music size={18} className="text-amber-11" />
				<audio src={src} controls className="w-full" />
			</div>
		);
	}
	return (
		<video
			src={src}
			controls
			playsInline
			className="w-full h-full object-contain"
		/>
	);
}

/** The list while a playlist is loading: one array, so effects keyed on it run once. */
const NO_ITEMS: ItemRow[] = [];

export function LivestreamDetailDrawer(props: {
	playlistId: string;
	pipelines: PipelineConfig[];
	onClose: () => void;
	onCollapse: () => void;
	onRenamed: (id: string, name: string) => void;
	onDeleted: (id: string) => void;
}) {
	const t = useTranslations("editorPanelsA.livestreamDetailDrawer");
	const [tab, setTab] = useState<DrawerTab>("playlist");
	const [data, setData] = useState<PlaylistPayload | null>(null);
	const [loading, setLoading] = useState(true);
	const [obsUrl, setObsUrl] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [picker, setPicker] = useState<"source" | "group" | "end" | "idle" | null>(null);
	const [libraryOpen, setLibraryOpen] = useState(false);
	const libraryPickedRef = useRef(false);
	const [pendingPhotos, setPendingPhotos] = useState<{
		files: PickedMedia[];
		durationSec: number;
		dest: "source" | "end";
	} | null>(null);
	const [nameDraft, setNameDraft] = useState("");
	const [renamingId, setRenamingId] = useState<string | null>(null);
	const [previewId, setPreviewId] = useState<string | null>(null);
	const [sourceRatios, setSourceRatios] = useState<
		Record<string, CanvasRatio | null>
	>({});
	const [customRatio, setCustomRatio] = useState("");
	const [customWidth, setCustomWidth] = useState("");
	const [customHeight, setCustomHeight] = useState("");
	const [convertingId, setConvertingId] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const [previewOverride, setPreviewOverride] = useState<string | null>(null);
	// A playlist saved in this browser (a guest's): read and changed here, never on the server.
	const local = isLocalLivestreamId(props.playlistId);
	const [streamOut, setStreamOut] = useState<LocalStreamOut | null>(null);
	const pipelinesRef = useRef(props.pipelines);
	pipelinesRef.current = props.pipelines;

	/** A local row as the drawer shows it: file srcs turned into ones this page can play. */
	const showLocal = useCallback(async (row: LocalLivestreamRow) => {
		const payload = localPlaylistPayload(row, groupLookupFromPipelines(pipelinesRef.current));
		const items = await Promise.all(
			payload.items.map(async (item) => {
				if (item.kind !== "source") return item;
				const playable = await resolveLocalPlayableUrl(item.url);
				return { ...item, url: playable, previewUrl: playable, missing: item.missing || !playable };
			}),
		);
		setData({ ...payload, items } as PlaylistPayload);
		setStreamOut(row.streamOut ?? null);
		setNameDraft((prev) => (document.activeElement?.tagName === "INPUT" ? prev : row.name));
	}, []);

	const load = useCallback(async (opts?: { items?: boolean }) => {
		if (local) {
			const row = await readLocalLivestream(props.playlistId);
			if (row) await showLocal(row);
			return;
		}
		const extra = opts?.items ? "&items=1" : "";
		const res = await fetch(
			`/api/livestream-playlists?id=${encodeURIComponent(props.playlistId)}${extra}`,
			{ credentials: "include" },
		);
		if (!res.ok) return;
		const json = await res.json();
		setData((prev) => {
			const next = json.playlist as PlaylistPayload | undefined;
			if (!next) return prev;
			return {
				...next,
				items: next.items ?? prev?.items ?? [],
			};
		});
		setNameDraft((prev) =>
			document.activeElement?.tagName === "INPUT" ? prev : json.playlist?.name ?? "",
		);
	}, [props.playlistId, local, showLocal]);

	const streamOn = Boolean(data?.settings.enabled);

	useEffect(() => {
		setLoading(true);
		void load({ items: true }).finally(() => setLoading(false));
	}, [load]);

	useEffect(() => {
		// A local playlist says when it changed (the player window moving on, another tab).
		if (local) {
			return subscribeLocalLivestreams((id) => {
				if (!id || id === props.playlistId) void load();
			});
		}
		const timer = setInterval(() => void load(), livestreamPollMs(streamOn));
		return () => clearInterval(timer);
	}, [load, streamOn, local, props.playlistId]);

	// A template group's row count and sizes come from the pipelines, which load after the drawer.
	useEffect(() => {
		if (local) void load();
	}, [local, load, props.pipelines]);

	const patch = useCallback(
		async (body: Record<string, unknown>) => {
			setBusy(true);
			try {
				if (local) {
					try {
						const row = await patchLocalLivestreamRow(
							props.playlistId,
							body,
							groupLookupFromPipelines(pipelinesRef.current),
						);
						setActionError(null);
						await showLocal(row);
						if (typeof body.name === "string") props.onRenamed(props.playlistId, row.name);
					} catch (e) {
						setActionError(e instanceof Error ? e.message : t("changeNotSaved"));
					}
					return;
				}
				const res = await fetch("/api/livestream-playlists", {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					credentials: "include",
					body: JSON.stringify({ id: props.playlistId, ...body }),
				});
				const json = await res.json();
				if (!res.ok) {
					setActionError(
						typeof json.error === "string" ? json.error : t("requestFailed"),
					);
					return;
				}
				setActionError(null);
				if (json.playlist) setData(json.playlist);
				if (json.obsUrl) {
					setObsUrl(json.obsUrl);
					void navigator.clipboard.writeText(json.obsUrl).catch(() => undefined);
				}
				if (typeof json.playlist?.name === "string") {
					props.onRenamed(props.playlistId, json.playlist.name);
				}
			} finally {
				setBusy(false);
			}
		},
		[props, local, showLocal, t],
	);

	const canvas: CanvasRatio = data?.settings.canvasRatio ?? "16:9";
	const canvasSize = playlistCanvasPixels({
		canvasRatio: canvas,
		canvasWidth: data?.settings.canvasWidth,
		canvasHeight: data?.settings.canvasHeight,
	});
	const canvasIsPreset =
		isLivestreamPresetRatio(canvas) &&
		!data?.settings.canvasWidth &&
		!data?.settings.canvasHeight;
	const groups = useMemo(
		() => videoGroupsFromPipelines(props.pipelines, canvas),
		[props.pipelines, canvas],
	);
	// One empty list for the whole time the playlist is loading. A new `[]` on
	// every render re-ran the ratio probe below, whose state write rendered
	// again, and the loop never let the load's own callback run: the tab hung.
	const items = data?.items ?? NO_ITEMS;
	const playing = data?.playhead.nowPlayingItemId;
	const previewItem = items.find((i) => i.id === previewId) ?? null;
	const previewSrc =
		previewOverride || previewItem?.previewUrl || previewItem?.url || null;

	useEffect(() => {
		if (!previewId) {
			setPreviewOverride(null);
			return;
		}
		const item = items.find((i) => i.id === previewId);
		if (!item || item.kind !== "template_group") {
			setPreviewOverride(null);
			return;
		}
		if (item.previewUrl) {
			setPreviewOverride(item.previewUrl);
			return;
		}
		// No rendered video to ask for: a local group plays through the compositor in the player window.
		if (local) {
			setPreviewOverride(null);
			return;
		}
		let cancelled = false;
		void fetch(
			`/api/livestream-playlists?id=${encodeURIComponent(props.playlistId)}&items=1&previewItemId=${encodeURIComponent(previewId)}`,
			{ credentials: "include" },
		)
			.then((r) => r.json())
			.then((json) => {
				if (cancelled) return;
				const hit = (json.playlist?.items as ItemRow[] | undefined)?.find(
					(i) => i.id === previewId,
				);
				setPreviewOverride(hit?.previewUrl ?? null);
			})
			.catch(() => undefined);
		return () => {
			cancelled = true;
		};
		// items is polled; only re-resolve when the selected row identity changes
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [previewId, props.playlistId, previewItem?.kind, previewItem?.previewUrl]);

	useEffect(() => {
		let cancelled = false;
		const sourcesToProbe = items.filter(
			(i) => i.kind === "source" && i.url && i.mediaKind !== "audio",
		);
		if (sourcesToProbe.length === 0) return;
		void Promise.all(
			sourcesToProbe.map(async (i) => {
				const ratio = await probeMediaRatio(i.url!, i.mediaKind ?? "video");
				return [i.id, ratio] as const;
			}),
		).then((pairs) => {
			if (cancelled) return;
			setSourceRatios((prev) => {
				if (pairs.every(([id, ratio]) => prev[id] === ratio)) return prev;
				const next = { ...prev };
				for (const [id, ratio] of pairs) next[id] = ratio;
				return next;
			});
		});
		return () => {
			cancelled = true;
		};
	}, [items]);

	const itemNeedsConvert = (item: ItemRow) => {
		if (item.kind === "template_group") return Boolean(item.mismatch);
		if (item.mediaKind === "audio") return false;
		const ratio = sourceRatios[item.id];
		return Boolean(ratio && !ratiosMatch(ratio, canvas));
	};

	useEffect(() => {
		if (!data) return;
		setCustomRatio(data.settings.canvasRatio);
		setCustomWidth(
			data.settings.canvasWidth ? String(data.settings.canvasWidth) : "",
		);
		setCustomHeight(
			data.settings.canvasHeight ? String(data.settings.canvasHeight) : "",
		);
	}, [
		data?.id,
		data?.settings.canvasRatio,
		data?.settings.canvasWidth ?? 0,
		data?.settings.canvasHeight ?? 0,
	]);

	const applyCustomCanvas = () => {
		const ratio = parseCanvasRatio(customRatio.trim()) ?? ratioFromPixels(
			Number(customWidth),
			Number(customHeight),
		);
		if (!ratio) return;
		const width = Number(customWidth);
		const height = Number(customHeight);
		void patch({
			canvasRatio: ratio,
			canvasWidth: Number.isFinite(width) && width >= 16 ? width : null,
			canvasHeight: Number.isFinite(height) && height >= 16 ? height : null,
		});
	};

	const convertItem = (itemId: string) => {
		setConvertingId(itemId);
		void patch({ op: "convert", itemId }).finally(() => setConvertingId(null));
	};

	const addMediaItems = (
		files: PickedMedia[],
		durationSec?: number,
		dest: "source" | "end" = "source",
		close = true,
	) => {
		if (files.length === 0) return;
		const nextItems = files.map((file) => sourceItemFromMedia(file, durationSec));
		if (dest === "end") {
			void patch({ endItem: nextItems[0], loop: false });
		} else {
			void patch({ op: "add", items: nextItems });
		}
		if (!close) return;
		setPendingPhotos(null);
		setPicker(null);
		setLibraryOpen(false);
	};

	const handleLibraryPick = (files: LibraryPickedFile[]) =>
		handlePickedMedia(files.map(toPickedMedia).filter((f) => f.url));

	const handlePickedMedia = (media: PickedMedia[]) => {
		libraryPickedRef.current = true;
		const dest =
			picker === "end" ? "end" : picker === "idle" ? "idle" : "source";
		if (local) setLibraryOpen(false);
		if (dest === "idle") {
			const img = media.find((f) => f.mediaKind === "image");
			const https = img ? parseIdleImageUrl(img.url) : null;
			if (!img || !https) {
				setActionError(t("offSlateNeedsHttps"));
				setPicker(null);
				return;
			}
			void patch({ idleImageUrl: https, idleImageName: img.name });
			setPicker(null);
			return;
		}
		if (dest === "end") {
			const first = media[0];
			if (!first) return;
			if (first.mediaKind === "image") {
				setPendingPhotos({
					files: [first],
					durationSec: DEFAULT_IMAGE_HOLD_SEC,
					dest: "end",
				});
				return;
			}
			addMediaItems([first], undefined, "end");
			return;
		}
		const photos = media.filter((f) => f.mediaKind === "image");
		const rest = media.filter((f) => f.mediaKind !== "image");
		if (rest.length) addMediaItems(rest, undefined, "source", photos.length === 0);
		if (photos.length) {
			setPendingPhotos({
				files: photos,
				durationSec: DEFAULT_IMAGE_HOLD_SEC,
				dest: "source",
			});
			setPicker("source");
		} else {
			setPicker(null);
		}
	};

	const openLibrary = (target: "source" | "end" | "idle") => {
		libraryPickedRef.current = false;
		setPendingPhotos(null);
		setPicker(target);
		setLibraryOpen(true);
	};

	const closeLibrary = () => {
		setLibraryOpen(false);
		if (libraryPickedRef.current) {
			libraryPickedRef.current = false;
			return;
		}
		if (picker !== "end") setPicker(null);
	};

	return (
		<div
			data-tour="livestream-drawer"
			className="w-ui-320 shrink-0 h-full min-h-0 bg-background-secondary border-r border-border flex flex-col"
		>
			<div className="shrink-0 flex items-center gap-1 px-2 py-2 border-b border-border">
				<input
					value={nameDraft}
					onChange={(e) => setNameDraft(e.target.value)}
					onBlur={() => {
						if (nameDraft.trim() && nameDraft !== data?.name) {
							void patch({ name: nameDraft.trim() });
						}
					}}
					className="flex-1 min-w-0 bg-transparent text-2 font-semibold px-1"
				/>
				<button
					type="button"
					title={t("skip")}
					className="p-1.5 rounded hover:bg-background-elevated text-text-secondary"
					onClick={() => void patch({ op: "skip" })}
				>
					<SkipForward size={14} />
				</button>
				<button
					type="button"
					title={t("collapsePanel")}
					className="p-1.5 rounded hover:bg-background-elevated text-text-secondary"
					onClick={props.onCollapse}
				>
					<ChevronLeft size={14} />
				</button>
				<button
					type="button"
					title={t("close")}
					className="p-1.5 rounded hover:bg-background-elevated text-text-secondary"
					onClick={props.onClose}
				>
					<X size={14} />
				</button>
			</div>
			<div className="shrink-0 px-2 py-2 border-b border-border space-y-1.5">
				<div className="flex items-center justify-between gap-2">
					<div className="text-10px uppercase tracking-wider text-text-muted font-semibold">
						{t("stream")}
					</div>
					<button
						type="button"
						disabled={busy || !data}
						onClick={() => void patch({ enabled: !streamOn })}
						className={`shrink-0 text-11px uppercase tracking-wide font-semibold px-2.5 py-1 rounded ${
							streamOn
								? "bg-emerald-9 text-white"
								: "bg-background-elevated text-text-secondary"
						}`}
					>
						{streamOn ? t("on") : t("off")}
					</button>
				</div>
				{!local && (
				<div className="flex items-center gap-2">
					{data?.settings.idleImageUrl ? (
						<img
							src={data.settings.idleImageUrl}
							alt=""
							className="w-10 h-10 rounded object-cover bg-black shrink-0"
						/>
					) : (
						<div className="w-10 h-10 rounded bg-background-elevated flex items-center justify-center shrink-0">
							<ImageIcon size={14} className="text-text-muted" />
						</div>
					)}
					<div className="min-w-0 flex-1">
						<div className="text-10px uppercase tracking-wider text-text-muted font-semibold">
							{t("offSlate")}
						</div>
						<div className="text-11px text-text-secondary truncate">
							{data?.settings.idleImageName ||
								(data?.settings.idleImageUrl ? t("stillImage") : t("noneTextCard"))}
						</div>
					</div>
					<button
						type="button"
						disabled={busy || !data}
						className="text-10px uppercase text-primary shrink-0"
						onClick={() => openLibrary("idle")}
					>
						{data?.settings.idleImageUrl ? t("change") : t("pick")}
					</button>
					{data?.settings.idleImageUrl && (
						<button
							type="button"
							disabled={busy}
							className="text-10px uppercase text-text-muted shrink-0"
							onClick={() =>
								void patch({ idleImageUrl: null, idleImageName: null })
							}
						>
							{t("clear")}
						</button>
					)}
				</div>
				)}
				<div className="flex items-center justify-between gap-2">
					<span className="text-10px uppercase tracking-wider text-text-muted font-semibold">
						{t("canvas")}
					</span>
					<span className="text-11px text-text-secondary tabular-nums">
						{canvasLabel(canvas, canvasSize)}
					</span>
				</div>
				<div className="flex flex-wrap gap-1">
					{LIVESTREAM_RATIO_PRESETS.map((r) => (
						<button
							key={r.id}
							type="button"
							title={r.label}
							onClick={() => {
								void patch({
									canvasRatio: r.id,
									canvasWidth: null,
									canvasHeight: null,
								});
							}}
							className={`text-10px px-1.5 py-1 rounded ${
								canvasIsPreset && canvas === r.id
									? "bg-primary text-primary-foreground"
									: "bg-background-elevated text-text-secondary hover:bg-background-tertiary"
							}`}
						>
							{r.id}
						</button>
					))}
				</div>
				<div className="flex items-center gap-1">
					<input
						value={customRatio}
						onChange={(e) => setCustomRatio(e.target.value)}
						placeholder="16:10"
						title={t("customRatio")}
						className="w-16 shrink-0 text-11px bg-background-elevated rounded px-1 py-1"
						onKeyDown={(e) => {
							if (e.key === "Enter") applyCustomCanvas();
						}}
					/>
					<input
						value={customWidth}
						onChange={(e) => setCustomWidth(e.target.value)}
						placeholder={t("widthShort")}
						inputMode="numeric"
						className="w-14 min-w-0 text-11px bg-background-elevated rounded px-1 py-1"
						onKeyDown={(e) => {
							if (e.key === "Enter") applyCustomCanvas();
						}}
					/>
					<span className="text-text-muted text-10px">×</span>
					<input
						value={customHeight}
						onChange={(e) => setCustomHeight(e.target.value)}
						placeholder={t("heightShort")}
						inputMode="numeric"
						className="w-14 min-w-0 text-11px bg-background-elevated rounded px-1 py-1"
						onKeyDown={(e) => {
							if (e.key === "Enter") applyCustomCanvas();
						}}
					/>
					<button
						type="button"
						className="text-10px uppercase text-primary shrink-0 px-1"
						onClick={applyCustomCanvas}
					>
						{t("set")}
					</button>
				</div>
			</div>
			<div className="shrink-0 flex border-b border-border">
				{(["playlist", "obs"] as const).map((id) => (
					<button
						key={id}
						type="button"
						onClick={() => setTab(id)}
						className={`flex-1 py-1.5 text-11px uppercase tracking-wider font-semibold ${
							tab === id ? "text-primary border-b-2 border-primary" : "text-text-muted"
						}`}
					>
						{id === "playlist" ? t("tabPlaylist") : local ? t("tabPlayer") : "OBS"}
					</button>
				))}
			</div>
			<div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-2">
				{actionError && (
					<p className="text-11px text-rose-11 leading-snug">{actionError}</p>
				)}
				{loading && !data ? (
					<div className="flex justify-center py-8">
						<Loader2 className="animate-spin" size={18} />
					</div>
				) : tab === "playlist" ? (
					<>
						<div
							className="rounded-lg border border-border bg-black overflow-hidden mx-auto w-full"
							style={{
								aspectRatio: `${canvasSize.width} / ${canvasSize.height}`,
								maxWidth: canvasSize.width < canvasSize.height ? 140 : "100%",
							}}
						>
							{previewItem ? (
								<ItemPreview item={previewItem} src={previewSrc} local={local} />
							) : (
								<div className="w-full h-full flex items-center justify-center text-10px text-gray-11 px-3 text-center">
									{t("previewEmpty")}
								</div>
							)}
						</div>
						<div className="flex gap-1">
							<button
								type="button"
								className="flex-1 text-1 py-1.5 rounded bg-background-elevated hover:bg-background-tertiary flex items-center justify-center gap-1"
								onClick={() => openLibrary("source")}
							>
								<Plus size={12} /> {t("addSource")}
							</button>
							<button
								type="button"
								className="flex-1 text-1 py-1.5 rounded bg-background-elevated hover:bg-background-tertiary flex items-center justify-center gap-1"
								onClick={() => setPicker("group")}
							>
								<Plus size={12} /> {t("addGroup")}
							</button>
						</div>
						{items.map((item, i) => (
							<div
								key={item.id}
								className={`rounded-lg border px-2 py-1.5 text-1 ${
									playing === item.id
										? "border-primary bg-primary/10"
										: "border-border"
								}`}
							>
								<div className="flex items-center gap-1">
									<GripVertical size={12} className="text-text-muted shrink-0" />
									<button
										type="button"
										aria-label={t("moveUp")}
										disabled={i === 0}
										onClick={() => {
											const ids = items.map((x) => x.id);
											[ids[i - 1], ids[i]] = [ids[i]!, ids[i - 1]!];
											void patch({ op: "reorder", itemIds: ids });
										}}
									>
										<ChevronUp size={12} />
									</button>
									<button
										type="button"
										aria-label={t("moveDown")}
										disabled={i === items.length - 1}
										onClick={() => {
											const ids = items.map((x) => x.id);
											[ids[i + 1], ids[i]] = [ids[i]!, ids[i + 1]!];
											void patch({ op: "reorder", itemIds: ids });
										}}
									>
										<ChevronDown size={12} />
									</button>
									<div className="flex-1 min-w-0">
										{renamingId === item.id ? (
											<input
												autoFocus
												defaultValue={item.name || ""}
												className="w-full bg-background-elevated rounded px-1 py-0.5 text-1"
												onBlur={(e) => {
													const name = e.target.value.trim();
													setRenamingId(null);
													if (name && name !== item.name) {
														void patch({
															op: "rename",
															itemId: item.id,
															name,
														});
													}
												}}
												onKeyDown={(e) => {
													if (e.key === "Enter") (e.target as HTMLInputElement).blur();
												}}
											/>
										) : (
											<button
												type="button"
												className="font-medium truncate text-left w-full"
												onClick={() => setRenamingId(item.id)}
												title={t("renameLabel")}
											>
												{item.name || (item.kind === "template_group" ? t("kindTemplateGroup") : t("kindSource"))}
											</button>
										)}
										<div className="text-text-muted flex items-center gap-1">
											{item.kind === "template_group" ? (
												<span>{t("rowCount", { count: item.rowCount })}</span>
											) : (
												<>
													<MediaGlyph kind={item.mediaKind ?? "video"} />
													<span>
														{item.mediaKind === "image"
															? t("mediaPhoto")
															: item.mediaKind === "audio"
																? t("mediaAudio")
																: t("mediaVideo")}
													</span>
													{(item.mediaKind === "image" ||
														item.mediaKind === "audio") && (
														<label className="ml-1 flex items-center gap-0.5">
															<input
																type="number"
																min={0.5}
																max={3600}
																step={0.5}
																defaultValue={
																	item.durationSec ??
																	(item.mediaKind === "image"
																		? DEFAULT_IMAGE_HOLD_SEC
																		: undefined)
																}
																className="w-12 bg-background-elevated rounded px-0.5 py-0 text-10px"
																title={t("howLongPlays")}
																onBlur={(e) => {
																	const n = Number(e.target.value);
																	if (!Number.isFinite(n) || n <= 0) return;
																	if (n === item.durationSec) return;
																	void patch({
																		op: "rename",
																		itemId: item.id,
																		durationSec: n,
																	});
																}}
															/>
															{t("secondsShort")}
														</label>
													)}
												</>
											)}
											{item.missing ? t("missingSuffix") : ""}
										</div>
									</div>
									<button
										type="button"
										title={t("preview")}
										className={`p-1 rounded ${
											previewId === item.id
												? "text-primary"
												: "text-text-muted hover:text-text-secondary"
										}`}
										onClick={() =>
											setPreviewId((id) => (id === item.id ? null : item.id))
										}
									>
										<Play size={12} />
									</button>
									{item.kind === "template_group" && (
										<>
											<button
												type="button"
												className="text-10px uppercase text-primary"
												onClick={() => {
													const ratio = data?.settings.canvasRatio ?? "16:9";
													const forked = item.localGroupId
														? (
																data?.settings.groups as
																	| Record<
																			string,
																			{ templatesByRatio?: Record<string, string> }
																	  >
																	| undefined
															)?.[item.localGroupId]
														: undefined;
													const tid =
														item.templateId ||
														forked?.templatesByRatio?.[ratio] ||
														groups.find(
															(x) =>
																x.groupId === item.groupId &&
																x.pipelineId === item.pipelineId,
														)?.templateId;
													if (tid) {
														openTemplateInEditor(tid, undefined, {
															pipelineId: item.pipelineId,
														});
													}
												}}
											>
												{t("load")}
											</button>
											{!local && (
											<button
												type="button"
												className="text-10px uppercase text-primary"
												title={t("forkTitle")}
												onClick={() => void patch({ op: "fork", itemId: item.id })}
											>
												{t("saveAsNewGroup")}
											</button>
											)}
										</>
									)}
									<button
										type="button"
										onClick={() => void patch({ op: "remove", itemIds: [item.id] })}
									>
										<Trash2 size={12} className="text-text-muted" />
									</button>
								</div>
								{itemNeedsConvert(item) && (
									<div className="mt-1.5 rounded bg-amber-9/10 border border-amber-8/30 px-1.5 py-1 space-y-1">
										<p className="text-10px text-amber-12 leading-snug">
											{item.kind === "template_group"
												? t("groupMismatch", {
														ratios: item.assignedRatios?.join(", ") || t("otherSizes"),
														canvas,
													})
												: t("fileMismatch", {
														ratio: sourceRatios[item.id] ?? t("differentShape"),
														canvas,
													})}
										</p>
										{local ? (
											<p className="text-10px text-amber-12/80 leading-snug">
												{t("localBars", { canvas })}
											</p>
										) : (
										<button
											type="button"
											disabled={busy || convertingId === item.id}
											className="w-full text-10px uppercase tracking-wide py-1 rounded bg-amber-9/20 text-amber-12 hover:bg-amber-10/30 disabled:opacity-50"
											onClick={() => convertItem(item.id)}
										>
											{convertingId === item.id
												? t("converting")
												: item.kind === "source"
													? t("makeGroup", { canvas })
													: t("addTemplate", { canvas })}
										</button>
										)}
									</div>
								)}
							</div>
						))}
					</>
				) : (
					<>
						<label className="flex items-center justify-between gap-2 text-2">
							<span>{t("restartEvery")}</span>
							<select
								className="bg-background-elevated rounded px-1.5 py-1 text-1"
								value={
									data?.settings.restartEveryHours == null
										? "0"
										: String(data.settings.restartEveryHours)
								}
								onChange={(e) => {
									const n = Number(e.target.value);
									void patch({
										restartEveryHours: n > 0 ? n : null,
									});
								}}
							>
								<option value="0">{t("off")}</option>
								<option value="12">{t("hours", { count: 12 })}</option>
								<option value="24">{t("hours", { count: 24 })}</option>
								<option value="48">{t("hours", { count: 48 })}</option>
							</select>
						</label>
						<p className="text-11px text-text-muted leading-snug">
							{local
								? t("restartLocalHint")
								: t("restartObsHint")}
						</p>
						<button
							type="button"
							disabled={busy || !data}
							className="w-full text-1 py-1.5 rounded bg-background-elevated hover:bg-background-tertiary"
							onClick={() => void patch({ op: "restart" })}
						>
							{t("restartNow")}
						</button>
						<label className="flex items-center gap-2 text-2">
							<input
								type="checkbox"
								checked={data?.settings.loop !== false}
								onChange={(e) => {
									if (!e.target.checked && !data?.settings.endItem) {
										openLibrary("end");
										return;
									}
									void patch({ loop: e.target.checked });
								}}
							/>
							{t("loopPlaylist")}
						</label>
						{data?.settings.loop === false && (
							<p className="text-11px text-text-muted">
								{t("bumperHint")}{" "}
								<button
									type="button"
									className="text-primary"
									onClick={() => openLibrary("end")}
								>
									{t("setBumper")}
								</button>
							</p>
						)}
						{local ? (
							<LocalPlayerPanel
								playlistId={props.playlistId}
								canvas={canvasSize}
								canvasText={canvasLabel(canvas, canvasSize)}
								streamOn={streamOn}
								streamOut={streamOut}
								onTurnOn={() => patch({ enabled: true })}
								onSaveStreamOut={(out) => void patch({ streamOut: out })}
							/>
						) : (
						<>
						<button
							type="button"
							disabled={busy}
							className="w-full text-2 py-2 rounded bg-primary text-primary-foreground flex items-center justify-center gap-1"
							onClick={() => void patch({ mintObs: true })}
						>
							<Copy size={14} /> {t("copyObsUrl")}
						</button>
						{obsUrl && (
							<textarea
								readOnly
								value={obsUrl}
								className="w-full text-10px bg-background-elevated rounded p-1 h-16"
							/>
						)}
						<ol className="text-11px text-text-secondary space-y-1 list-decimal pl-4">
							<li>{t("obsStep1", { size: canvasLabel(canvas, canvasSize) })}</li>
							<li>{t("obsStep2")}</li>
							<li>{t("obsStep3")}</li>
							<li>{t("obsStep4")}</li>
							<li>{t("obsStep5")}</li>
							<li>{t("obsStep6")}</li>
						</ol>
						</>
						)}
					</>
				)}
				{(pendingPhotos ||
					picker === "group" ||
					(picker === "end" && !libraryOpen)) && (
					<div className="rounded-lg border border-border p-2 space-y-2">
						<div className="flex justify-between text-10px uppercase text-text-muted">
							<span>
								{pendingPhotos
									? t("photoDuration")
									: picker === "end"
										? t("endBumper")
										: t("templateGroups")}
							</span>
							<button
								type="button"
								onClick={() => {
									setPicker(null);
									setPendingPhotos(null);
									setLibraryOpen(false);
								}}
							>
								{t("close")}
							</button>
						</div>
						{pendingPhotos && (
							<div className="rounded border border-border p-2 space-y-1.5">
								<div className="text-1 font-medium truncate">
									{pendingPhotos.files.length === 1
										? pendingPhotos.files[0].name
										: t("photosCount", { count: pendingPhotos.files.length })}
								</div>
								<label className="flex items-center gap-2 text-1 text-text-secondary">
									{t("showFor")}
									<input
										type="number"
										min={0.5}
										max={3600}
										step={0.5}
										value={pendingPhotos.durationSec}
										onChange={(e) =>
											setPendingPhotos({
												...pendingPhotos,
												durationSec:
													Number(e.target.value) || DEFAULT_IMAGE_HOLD_SEC,
											})
										}
										className="w-16 bg-background-elevated rounded px-1 py-0.5"
									/>
									{t("seconds")}
								</label>
								<button
									type="button"
									className="w-full text-1 py-1.5 rounded bg-primary text-primary-foreground"
									onClick={() =>
										addMediaItems(
											pendingPhotos.files,
											pendingPhotos.durationSec,
											pendingPhotos.dest,
										)
									}
								>
									{t("addPhotos", { count: pendingPhotos.files.length })}
								</button>
							</div>
						)}
						{(picker === "group" || (picker === "end" && !libraryOpen)) && (
							<>
								{picker === "end" && !pendingPhotos && (
									<button
										type="button"
										className="w-full text-1 py-1.5 rounded bg-background-elevated hover:bg-background-tertiary"
										onClick={() => {
											libraryPickedRef.current = false;
											setLibraryOpen(true);
										}}
									>
										{local ? t("pickFromComputer") : t("pickFromLibrary")}
									</button>
								)}
								<p className="text-10px text-text-muted">
									{picker === "end"
										? t("bumperGroupHint")
										: local
											? t("localGroupsHint")
											: t("groupsHint")}
								</p>
								<div className="max-h-48 overflow-y-auto space-y-0.5">
									{groups.map((g) => (
										<button
											key={`${g.pipelineId}:${g.groupId}`}
											type="button"
											className="w-full text-left text-1 py-1 hover:bg-background-elevated rounded px-1"
											onClick={() => {
												const item = {
													kind: "template_group" as const,
													pipelineId: g.pipelineId,
													groupId: g.groupId,
													name: g.name,
												};
												if (picker === "end") {
													void patch({ endItem: item, loop: false });
												} else {
													void patch({ op: "add", items: [item] });
												}
												setPicker(null);
												setPendingPhotos(null);
											}}
										>
											<div>{g.pipelineName} · {g.name}</div>
											<div className="text-10px text-text-muted">
												{g.assignedRatios.length
													? g.assignedRatios.join(", ")
													: t("noTemplates")}
												{g.assignedRatios.length > 0 &&
												!g.assignedRatios.includes(canvas)
													? t("missingRatio", { canvas })
													: ""}
											</div>
										</button>
									))}
									{groups.length === 0 && (
										<p className="text-11px text-text-muted">
											{t("noGroups")}
										</p>
									)}
								</div>
							</>
						)}
					</div>
				)}
				{local && libraryOpen && (picker === "source" || picker === "end") && (
					<LocalFilePicker
						title={picker === "end" ? t("endBumper") : t("addToLivestream")}
						accept={["video", "image", "audio"]}
						multiple={picker === "source"}
						onClose={closeLibrary}
						onPick={handlePickedMedia}
					/>
				)}
				{!local &&
					libraryOpen &&
					(picker === "source" || picker === "end" || picker === "idle") && (
						<LibraryFilePicker
							title={
								picker === "idle"
									? t("offSlatePickerTitle")
									: picker === "end"
										? t("endBumper")
										: t("addToLivestream")
							}
							accept={
								picker === "idle" ? ["image"] : LIBRARY_MEDIA_ACCEPT
							}
							multiple={picker === "source"}
							onClose={closeLibrary}
							onPick={handleLibraryPick}
						/>
					)}
			</div>
			<div className="shrink-0 p-2 border-t border-border">
				<button
					type="button"
					className="text-11px text-rose-11"
					onClick={async () => {
						if (local) {
							await deleteLocalLivestream(props.playlistId);
							props.onDeleted(props.playlistId);
							return;
						}
						const res = await fetch(
							`/api/livestream-playlists?id=${encodeURIComponent(props.playlistId)}`,
							{ method: "DELETE", credentials: "include" },
						);
						if (res.ok) props.onDeleted(props.playlistId);
					}}
				>
					{t("deletePlaylist")}
				</button>
			</div>
		</div>
	);
}
