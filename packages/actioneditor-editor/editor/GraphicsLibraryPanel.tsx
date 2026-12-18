/**
 * The Motion graphics panel: the catalog in groups (Media, Diagrams, Text,
 * Shapes, Particles, Lottie) plus the kinds saved as Mine and shared as Team.
 * Click a tile to insert it at the playhead: a MEDIA slot takes the item
 * highlighted in the Media Library, and a kind with text or a target opens its
 * form first (motion/GraphicForm.tsx). Or drag a tile onto a track, which
 * places the kind with placeholder values to edit afterwards.
 * The Look dropdown in the header is the project Look.
 */

import { listClipKinds, onClipKindsChanged } from "@actioneditor/core";
import { Loader2, Sparkles } from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { getEditorHost } from "@/packages/editor-host";
import { GRAPHIC_KIND_DEFS } from "@/lib/template/components/graphics-catalog";
import { previewZone } from "@/lib/template/components/graphics-recipes";
import { DEFAULT_LOOK, type Look, LOOKS } from "@/lib/template/components/motion";
import { toast } from "../stores/notification-store";
import { useProjectStore } from "../stores/project-store";
import { useTimelineStore } from "../stores/timeline-store";
import { useUIStore } from "../stores/ui-store";
import { getProjectMotionSettings, setProjectLook } from "./motion/apply-motion";
import { GraphicForm } from "./motion/GraphicForm";
import { callComponentTool } from "./motion/component-tools";
import { assetUrl } from "@actioneditor/core/utils/asset-origin";
import { ensureTrack } from "./motion/editor-clips";
import { useGraphicsSelectionStore } from "./motion/graphics-selection-store";
import { loadGuestGraphicKinds } from "./motion/guest-kinds";
import { insertGraphic } from "./motion/insert-graphic";
import {
	dragPayload,
	formFieldsFor,
	groupKinds,
	loadUserKinds,
	type PanelKind,
	type UserGraphicKind,
	valuesForClick,
} from "./motion/panel-model";
import { useGraphicText } from "./motion/use-graphic-text";
import { useClipKindText } from "../plugins/clip-kind-text";

function readLook(): Look {
	try {
		return getProjectMotionSettings().look;
	} catch {
		return DEFAULT_LOOK;
	}
}

/** A 16:9 box with a rounded rect where the kind rests, for tiles with no preview image. */
const DrawnThumb: React.FC<{ slug: string }> = ({ slug }) => {
	const zone = useMemo(() => {
		try {
			return previewZone(slug, "16:9");
		} catch {
			return { x: 0.6, y: 0.1, w: 0.3, h: 0.3 };
		}
	}, [slug]);
	return (
		<div className="relative w-full aspect-video rounded bg-background-tertiary border border-border overflow-hidden">
			<div
				className="absolute rounded-sm bg-primary/60 border border-primary"
				style={{
					left: `${zone.x * 100}%`,
					top: `${zone.y * 100}%`,
					width: `${zone.w * 100}%`,
					height: `${zone.h * 100}%`,
				}}
			/>
		</div>
	);
};

const Tile: React.FC<{
	kind: PanelKind;
	disabled: boolean;
	open: boolean;
	onClick: (kind: PanelKind) => void;
	onDragStart: (e: React.DragEvent, kind: PanelKind) => void;
	onDragEnd: () => void;
}> = ({ kind, disabled, open, onClick, onDragStart, onDragEnd }) => {
	const [imageFailed, setImageFailed] = useState(false);
	const text = useGraphicText();
	const description = text.description(kind);
	return (
		<button
			type="button"
			draggable
			disabled={disabled}
			data-graphic-kind={kind.slug}
			title={description}
			aria-expanded={formFieldsFor(kind).length > 0 ? open : undefined}
			onClick={() => onClick(kind)}
			onDragStart={(e) => onDragStart(e, kind)}
			onDragEnd={onDragEnd}
			className={`text-left rounded-lg border bg-background-tertiary hover:border-primary/50 transition-colors p-1.5 space-y-1 disabled:opacity-60 cursor-grab active:cursor-grabbing ${
				open ? "border-primary" : "border-border"
			}`}
		>
			{imageFailed ? (
				<DrawnThumb slug={kind.slug} />
			) : (
				// biome-ignore lint/performance/noImgElement: a preview gif served from public/, with a drawn fallback
				// biome-ignore lint/a11y/noNoninteractiveElementInteractions: onError only swaps in the drawn fallback when the gif fails to load; not a user interaction
				<img
					src={assetUrl(`/graphics-previews/${kind.slug}.gif`)}
					alt=""
					loading="lazy"
					draggable={false}
					onError={() => setImageFailed(true)}
					className="w-full aspect-video rounded object-cover bg-background-tertiary"
				/>
			)}
			<div className="text-10px font-medium text-text-primary truncate">{text.name(kind)}</div>
			<div className="text-9px text-text-muted truncate">{description}</div>
		</button>
	);
};

/**
 * Clips drawn by a clip kind: one button per listed
 * kind, which places a clip at the playhead on a graphics row and selects it.
 */
const ClipKindTiles: React.FC = () => {
	const t = useTranslations("graphicsCatalog.panel");
	const kindText = useClipKindText();
	const [kinds, setKinds] = useState(() => listClipKinds().filter((k) => k.listed !== false));
	const [busy, setBusy] = useState<string | null>(null);
	useEffect(
		() => onClipKindsChanged(() => setKinds(listClipKinds().filter((k) => k.listed !== false))),
		[],
	);
	const add = useCallback(
		async (kindId: string) => {
			setBusy(kindId);
			try {
				const kind = listClipKinds().find((k) => k.kind === kindId);
				const startTime = useTimelineStore.getState().playheadPosition;
				// A graphics row with room for the whole clip, or a new one on top,
				// so the clip never lands on another graphic.
				const duration = Math.max(0.1, kind?.naturalDuration?.(kind.defaults()) ?? 5);
				const trackId = await ensureTrack("graphics", startTime, duration);
				const clip = await useProjectStore.getState().createPluginClip({
					kind: kindId,
					startTime,
					trackId,
				});
				if (!clip) {
					toast.error(kindText.label(kindId), t("insertFailed"));
					return;
				}
				useUIStore.getState().select({ type: "clip", id: clip.id, trackId: clip.trackId }, false);
			} finally {
				setBusy(null);
			}
		},
		[kindText, t],
	);
	if (kinds.length === 0) return null;
	return (
		<div>
			<h4 className="text-10px font-medium text-text-muted mb-1.5">{t("groups.clipKinds")}</h4>
			<div className="grid grid-cols-2 gap-1.5">
				{kinds.map((kind) => (
					<button
						key={kind.kind}
						type="button"
						disabled={busy !== null}
						data-clip-kind={kind.kind}
						onClick={() => void add(kind.kind)}
						className="flex items-center gap-1.5 text-left rounded-lg border border-border bg-background-tertiary hover:border-primary/50 transition-colors p-2 disabled:opacity-60"
					>
						<Sparkles size={12} className="text-primary flex-shrink-0" aria-hidden="true" />
						<span className="text-10px font-medium text-text-primary truncate">{kindText.label(kind.kind)}</span>
					</button>
				))}
			</div>
		</div>
	);
};

export const GraphicsLibraryPanel: React.FC = () => {
	const t = useTranslations("graphicsCatalog.panel");
	const text = useGraphicText();
	const modifiedAt = useProjectStore((s) => s.project.modifiedAt);
	const mediaItems = useProjectStore((s) => s.project.mediaLibrary.items);
	const highlightedMediaId = useGraphicsSelectionStore((s) => s.highlightedMediaId);
	const startDrag = useUIStore((s) => s.startDrag);
	const endDrag = useUIStore((s) => s.endDrag);
	const [look, setLook] = useState<Look>(readLook);
	const [userKinds, setUserKinds] = useState<UserGraphicKind[]>([]);
	const [loadingKinds, setLoadingKinds] = useState(false);
	const [inserting, setInserting] = useState<string | null>(null);
	const [lookBusy, setLookBusy] = useState(false);
	/** The tile whose form is open, as `group:slug`: a kind can sit in one group only, but keys stay unique. */
	const [openForm, setOpenForm] = useState<string | null>(null);

	useEffect(() => {
		// The settings are not reactive: re-read whenever the project changes.
		void modifiedAt;
		setLook(readLook());
	}, [modifiedAt]);

	const refreshUserKinds = useCallback(async () => {
		setLoadingKinds(true);
		try {
			setUserKinds(
				await loadUserKinds({
					guest: !getEditorHost().storage.account,
					loadGuest: loadGuestGraphicKinds,
					callTool: callComponentTool,
				}),
			);
		} catch {
			setUserKinds([]);
		} finally {
			setLoadingKinds(false);
		}
	}, []);

	useEffect(() => {
		void refreshUserKinds();
	}, [refreshUserKinds]);

	const groups = useMemo(() => groupKinds(GRAPHIC_KIND_DEFS, userKinds), [userKinds]);

	const highlightedMedia = useMemo(() => {
		if (!highlightedMediaId) return null;
		const item = mediaItems.find((m) => m.id === highlightedMediaId);
		if (!item || item.type === "audio" || item.type === "model") return null;
		return { url: item.originalUrl ?? item.id, name: item.name };
	}, [highlightedMediaId, mediaItems]);
	const highlightedMediaUrl = highlightedMedia?.url ?? null;

	const changeLook = useCallback(async (next: Look) => {
		setLookBusy(true);
		try {
			await setProjectLook(next, { recompile: true });
			setLook(readLook());
		} catch (err) {
			toast.error(t("look"), err instanceof Error ? err.message : String(err));
		} finally {
			setLookBusy(false);
		}
	}, [t]);

	/** Insert at the playhead. Returns what went wrong, or null. */
	const insertAtPlayhead = useCallback(async (kind: PanelKind, values: Record<string, string | string[]>) => {
		setInserting(kind.slug);
		try {
			const res = await insertGraphic({
				kind: kind.slug,
				values,
				atTime: useTimelineStore.getState().playheadPosition,
			});
			return res.ok ? null : res.error || t("insertFailed");
		} catch (err) {
			return err instanceof Error ? err.message : String(err);
		} finally {
			setInserting(null);
		}
	}, [t]);

	const handleClick = useCallback(
		async (kind: PanelKind, formKey: string) => {
			if (formFieldsFor(kind).length > 0) {
				setOpenForm((open) => (open === formKey ? null : formKey));
				return;
			}
			setOpenForm(null);
			const filled = valuesForClick(kind, { highlightedMediaUrl });
			if (!filled.ok) {
				toast.info(t("toastTitle"), text.clickError(kind, filled, formFieldsFor(kind)));
				return;
			}
			const failure = await insertAtPlayhead(kind, filled.values);
			if (failure) toast.error(text.name(kind), failure);
		},
		[highlightedMediaUrl, insertAtPlayhead, t, text],
	);

	const handleDragStart = useCallback(
		(e: React.DragEvent, kind: PanelKind) => {
			e.dataTransfer.setData("application/json", JSON.stringify(dragPayload(kind)));
			e.dataTransfer.effectAllowed = "copy";
			startDrag("media", { graphicKind: kind.slug });
		},
		[startDrag],
	);

	return (
		<div className="space-y-3">
			<div className="flex items-center gap-2">
				<span className="text-10px text-text-secondary">{t("look")}</span>
				<select
					className="flex-1 text-11px px-2 py-1 rounded-lg border border-border bg-background text-text-primary"
					value={look}
					disabled={lookBusy}
					aria-label={t("look")}
					onChange={(e) => void changeLook(e.target.value as Look)}
				>
					{LOOKS.map((l) => (
						<option key={l} value={l}>
							{t(`looks.${l}`)}
						</option>
					))}
				</select>
				{(lookBusy || loadingKinds) && <Loader2 size={11} className="animate-spin text-primary" />}
			</div>
			<p className="text-10px text-text-muted">{t("hint")}</p>

			{groups.map((group) => (
				<div key={group.id}>
					<h4 className="text-10px font-medium text-text-muted mb-1.5">{t(`groups.${group.id}`)}</h4>
					{group.kinds.length === 0 ? (
						<p className="text-9px text-text-muted italic mb-1">
							{group.id === "mine" ? t("emptyMine") : group.id === "team" ? t("emptyTeam") : t("empty")}
						</p>
					) : (
						<div className="grid grid-cols-2 gap-1.5">
							{group.kinds.map((kind, index) => {
								const openIndex = group.kinds.findIndex((k) => `${group.id}:${k.slug}` === openForm);
								// The form takes a whole row, under the row its tile is on.
								const formAfterThis = openIndex >= 0 && index === Math.min(openIndex | 1, group.kinds.length - 1);
								const openKind = openIndex >= 0 ? group.kinds[openIndex] : null;
								const formKey = `${group.id}:${kind.slug}`;
								return (
									<Fragment key={formKey}>
										<Tile
											kind={kind}
											disabled={inserting !== null}
											open={openForm === formKey}
											onClick={(k) => void handleClick(k, formKey)}
											onDragStart={handleDragStart}
											onDragEnd={endDrag}
										/>
										{formAfterThis && openKind && (
											<GraphicForm
												key={openForm}
												kind={openKind}
												highlightedMediaUrl={highlightedMediaUrl}
												highlightedMediaName={highlightedMedia?.name ?? null}
												busy={inserting !== null}
												onSubmit={async (values) => {
													const failure = await insertAtPlayhead(openKind, values);
													if (!failure) setOpenForm(null);
													return failure;
												}}
												onCancel={() => setOpenForm(null)}
											/>
										)}
									</Fragment>
								);
							})}
						</div>
					)}
				</div>
			))}
			<ClipKindTiles />
		</div>
	);
};

export default GraphicsLibraryPanel;
