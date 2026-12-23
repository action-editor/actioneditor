"use client";

import {
	DEFAULT_CONVERSION_EMOJI,
	PLACEHOLDER_SVG_CONTENT,
	stickerLibrary,
} from "@actioneditor/core";
import type { GraphicConversionTarget, ShapeType, Track } from "@actioneditor/core";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "@actioneditor/ui";
import {
	Captions,
	FileCode,
	Film,
	History,
	Image as ImageIcon,
	Layers,
	LayoutTemplate,
	Mic,
	Music,
	Plus,
	Shapes,
	Smile,
	Sparkles,
	Type,
	Upload,
	UserRound,
	Wand2,
} from "lucide-react";
import { useTranslations } from "use-intl";
import React, { useCallback, useMemo, useRef, useState } from "react";
import { groupSpan } from "@/lib/ai-scene/group";
import {
	addAiSceneHop,
	createAiImage,
	createAiScene,
	createTalkingPortrait,
	createVoiceover,
	placementTime,
	previousStillOnTrack,
	sceneHopTimings,
} from "../../services/ai-scene-actions";
import {
	importPickedLibraryFile,
	setClipLibraryFallback,
} from "../../services/library-footage-fallback";
import { importLocalFile } from "../../services/local-media-persist";
import { toast } from "../../stores/notification-store";
import { useProjectStore } from "../../stores/project-store";
import { useTimelineStore } from "../../stores/timeline-store";
import { useUIStore } from "../../stores/ui-store";
import { useAiRecipes } from "../ai-scene-ext";
import { TemplateComponentsModal } from "../TemplateComponentsModal";
import { openInspectorSection } from "../inspector/open-section";
import { CAPTION_FILE_ACCEPT } from "./caption-file";
import { addCaptionFile } from "./timeline-drops";
import {
	libraryLocalAccept,
	mediaItemHasSound,
	timelineLibraryAccept,
} from "../library-file-kind";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";

const AiHistoryPickerDialog = React.lazy(() =>
	import("../AiHistoryPickerDialog").then((m) => ({
		default: m.AiHistoryPickerDialog,
	})),
);

// Lazy so the sound library — which synthesizes its whole catalog on first use
// — stays out of the timeline bundle until someone opens the picker.
const MusicLibraryDialog = React.lazy(() =>
	import("../MusicLibraryDialog").then((m) => ({
		default: m.MusicLibraryDialog,
	})),
);

// Lazy with Music: LibraryFilePicker pulls browse/upload, and this dialog
// is only opened from From library.
const TimelineLibraryDialog = React.lazy(() =>
	import("../TimelineLibraryDialog").then((m) => ({
		default: m.TimelineLibraryDialog,
	})),
);

const SHAPES: Array<{ id: ShapeType; label: string }> = [
	{ id: "rectangle", label: "Rectangle" },
	{ id: "circle", label: "Circle" },
	{ id: "ellipse", label: "Ellipse" },
	{ id: "triangle", label: "Triangle" },
	{ id: "arrow", label: "Arrow" },
	{ id: "line", label: "Line" },
	{ id: "star", label: "Star" },
];

export type TrackAddVariant = "playhead" | "header" | "group-end";

/**
 * How close to a lane's start its `+` may be centred: half of the 24px press
 * area. The lane begins where the track names end, so a `+` centred on a
 * playhead at 0:00 had its left half under them, unseen and not pressable.
 */
const LANE_START_INSET = 12;

interface TrackAddButtonProps {
	track: Track;
	/** Timeline second the new item should land on. */
	time: number;
	variant: TrackAddVariant;
	/**
	 * Set on a group-end `+`, and on a playhead `+` sitting inside a group. The
	 * button then appends a hop to that scene instead of offering a type menu:
	 * inside a scene there is only one thing a `+` can sensibly mean.
	 */
	sceneId?: string;
	/** Absolute left offset in pixels, for the playhead and group-end variants. */
	left?: number;
	className?: string;
}

/**
 * The `+` that answers "which track" and "when" in one click.
 *
 * Placed at the playhead on each lane (and mirrored on the track header for when
 * the playhead is scrolled off-screen). On an AI Scene it appends a hop; anywhere
 * else it opens a menu of the things that lane can hold.
 */
export const TrackAddButton: React.FC<TrackAddButtonProps> = ({
	track,
	time,
	variant,
	sceneId,
	left,
	className,
}) => {
	const t = useTranslations("timeline.addButton");
	// The Claude artifact has no library on a server: files come from this computer (Upload).
	const inArtifact = isClaudeArtifact();
	const tc = useTranslations("timeline.clip");
	const tDialogs = useTranslations("editorDialogs.trackAddButton");
	const { aiScenes } = useAiRecipes();
	const [busy, setBusy] = useState(false);
	const [historyOpen, setHistoryOpen] = useState(false);
	const [musicOpen, setMusicOpen] = useState(false);
	const [libraryOpen, setLibraryOpen] = useState(false);
	const [templateComponentOpen, setTemplateComponentOpen] = useState(false);
	const [libraryKind, setLibraryKind] = useState<"video" | "image" | "audio">(
		"video",
	);
	const fileInputRef = useRef<HTMLInputElement>(null);
	// A caption file (.srt, .vtt): the way in without a drag (timeline-drops.ts).
	const captionFileRef = useRef<HTMLInputElement>(null);
	const uploadKindRef = useRef<"video" | "image" | "audio">("video");

	const sceneClipIds = useMemo(() => {
		const ids = new Set<string>();
		for (const scene of Object.values(aiScenes)) {
			for (const id of scene.clipIds) ids.add(id);
		}
		return ids;
	}, [aiScenes]);

	const select = useUIStore((s) => s.select);
	const revealTime = useTimelineStore((s) => s.revealTime);

	/**
	 * Select what was just added and scroll it into view.
	 *
	 * The scroll is the part that matters. A `+` at the playhead lands past any
	 * clip already sitting there, so on a lane with footage the new block is
	 * routinely inserted outside the visible window — and a lane that looks
	 * unchanged is indistinguishable from a button that did nothing.
	 */
	const landed = useCallback(
		(clipId: string | null, startTime: number) => {
			if (clipId) select({ type: "clip", id: clipId, trackId: track.id });
			revealTime(startTime);
		},
		[select, revealTime, track.id],
	);

	const insertAt = useCallback(
		() => placementTime(track.id, time, sceneClipIds),
		[track.id, time, sceneClipIds],
	);

	/** "at 12.0s" — or "at 12.0s, after the clip already at the playhead". */
	const where = useCallback(
		(start: number) =>
			start > time + 0.001
				? t("addedAtAfter", { time: start.toFixed(1) })
				: t("addedAt", { time: start.toFixed(1) }),
		[time, t],
	);

	const run = useCallback(async (fn: () => Promise<void>) => {
		setBusy(true);
		try {
			await fn();
		} catch (err) {
			toast.error(
				t("couldNotAdd"),
				err instanceof Error ? err.message : String(err),
			);
		} finally {
			setBusy(false);
		}
	}, [t]);

	// ── Append a hop, the only meaning a `+` has inside a scene ──
	const appendHop = useCallback(() => {
		if (!sceneId) return;
		void run(async () => {
			const { clipId } = await addAiSceneHop(sceneId);
			const hop = useProjectStore
				.getState()
				.project.timeline.tracks.flatMap((t) => t.clips)
				.find((c) => c.id === clipId);
			landed(clipId, hop?.startTime ?? time);
		});
	}, [sceneId, run, landed, time]);

	// ── Uploads ──
	const pickFile = (kind: "video" | "image" | "audio") => {
		uploadKindRef.current = kind;
		// Set on the element: the attribute below is read at render, and a ref
		// does not render, so the dialog could open with the last kind's filter.
		if (fileInputRef.current) {
			fileInputRef.current.accept = libraryLocalAccept(
				timelineLibraryAccept(kind),
			);
		}
		fileInputRef.current?.click();
	};

	const onFilesPicked = useCallback(
		(files: FileList | null) => {
			if (!files || files.length === 0) return;
			void run(async () => {
				const { addClip } = useProjectStore.getState();
				let cursor = insertAt();
				for (const file of Array.from(files)) {
					// Imports, refuses a file with no sound for an audio track (a
					// video with sound gives its sound there, a screen capture often
					// has none), and starts the upload the saved template needs
					// (services/local-media-persist.ts).
					const created = await importLocalFile(file, {
						audioLane: track.type === "audio",
					});
					if (!created) continue;
					await addClip(track.id, created.id, cursor);
					const clip = useProjectStore
						.getState()
						.project.timeline.tracks.find((t) => t.id === track.id)
						?.clips.find((c) => c.mediaId === created.id);
					if (clip) {
						landed(clip.id, clip.startTime);
						cursor = clip.startTime + clip.duration;
					}
				}
			});
		},
		[insertAt, run, track.id, track.type, landed],
	);

	// ── Library (user media, not the project's already-imported items) ──
	const openLibrary = (kind: "video" | "image" | "audio") => {
		setLibraryKind(kind);
		setLibraryOpen(true);
	};

	const addFromPickedFiles = useCallback(
		async (files: Array<{ url: string; name: string; contentType?: string }>) => {
			await run(async () => {
				let cursor = insertAt();
				let lastStart = cursor;
				for (const file of files) {
					const knownMedia = new Set(
						useProjectStore
							.getState()
							.project.mediaLibrary.items.map((i) => i.id),
					);
					const mediaId = await importPickedLibraryFile(file);
					if (!mediaId) continue;
					if (
						track.type === "audio" &&
						!mediaItemHasSound(
							useProjectStore.getState().getMediaItem(mediaId),
						)
					) {
						// Only remove what this pick imported, never an item the
						// project already used.
						if (!knownMedia.has(mediaId)) {
							await useProjectStore.getState().deleteMedia(mediaId);
						}
						toast.error(
							t("noSound"),
							t("noSoundMessage", { name: file.name }),
						);
						continue;
					}
					const before = new Set(
						useProjectStore
							.getState()
							.project.timeline.tracks.find((t) => t.id === track.id)
							?.clips.map((c) => c.id) ?? [],
					);
					await useProjectStore.getState().addClip(track.id, mediaId, cursor);
					const created = useProjectStore
						.getState()
						.project.timeline.tracks.find((t) => t.id === track.id)
						?.clips.find((c) => !before.has(c.id));
					if (!created) continue;
					setClipLibraryFallback(created.id, libraryKind, file.url);
					landed(created.id, created.startTime);
					lastStart = created.startTime;
					cursor = created.startTime + created.duration;
				}
				toast.success(
					t("defaultFootage"),
					t("defaultFootageMessage", { where: where(lastStart) }),
				);
			});
			setLibraryOpen(false);
		},
		[insertAt, run, track.id, track.type, landed, where, libraryKind, t],
	);

	// ── AI Scene ──
	const newAiScene = useCallback(
		(mode: "t2v" | "i2v" | "local") => {
			void run(async () => {
				const start = insertAt();
				// Both still-driven modes chain off whatever ended before them.
				const startFrameUrl =
					mode === "t2v" ? undefined : previousStillOnTrack(track.id, start);
				const { clipId } = await createAiScene({
					trackId: track.id,
					startTime: start,
					mode,
					startFrameUrl,
				});
				landed(clipId, start);
				toast.success(
					mode === "t2v"
						? t("aiSceneT2vToast")
						: mode === "i2v"
							? t("aiSceneI2vToast")
							: t("aiSceneLocalToast"),
					mode === "local"
						? t("aiSceneLocalMessage", { where: where(start) })
						: t("aiSceneMessage", { where: where(start) }),
				);
			});
		},
		[insertAt, run, track.id, landed, where, t],
	);

	// ── AI Image ──
	const newAiImage = useCallback(
		(mode: "t2i" | "i2i" | "compose") => {
			void run(async () => {
				const start = insertAt();
				const { clipId } = await createAiImage({
					trackId: track.id,
					startTime: start,
					recipe: { mode, prompt: "", status: "idle" },
				});
				landed(clipId, start);
				toast.success(
					t("aiImageToast"),
					t("aiImageMessage", { where: where(start) }),
				);
			});
		},
		[insertAt, run, track.id, landed, where, t],
	);

	// ── AI voiceover ──
	const newVoiceover = useCallback(() => {
		void run(async () => {
			const start = insertAt();
			const { clipId } = await createVoiceover({
				trackId: track.id,
				startTime: start,
			});
			landed(clipId, start);
			toast.success(
				t("voiceoverToast"),
				t("voiceoverMessage", { where: where(start) }),
			);
		});
	}, [insertAt, run, track.id, landed, where, t]);

	// ── Local talking portrait ──
	const newTalkingPortrait = useCallback(() => {
		void run(async () => {
			const start = insertAt();
			const { clipId } = await createTalkingPortrait({
				trackId: track.id,
				startTime: start,
			});
			landed(clipId, start);
			toast.success(
				t("localTalkingPortrait"),
				t("talkingPortraitMessage", { where: where(start) }),
			);
		});
	}, [insertAt, run, track.id, landed, where, t]);

	// ── Typed clips ──
	const addTitle = useCallback(() => {
		void run(async () => {
			const start = insertAt();
			const clip = useProjectStore
				.getState()
				.createTextClip(track.id, start, "New title");
			if (clip) select({ type: "text-clip", id: clip.id, trackId: track.id });
			revealTime(start);
		});
	}, [insertAt, run, track.id, select, revealTime]);

	const addShape = useCallback(
		(shapeType: ShapeType) => {
			void run(async () => {
				const start = insertAt();
				const clip = useProjectStore
					.getState()
					.createShapeClip(track.id, start, shapeType);
				if (clip)
					select({ type: "shape-clip", id: clip.id, trackId: track.id });
				revealTime(start);
			});
		},
		[insertAt, run, track.id, select, revealTime],
	);

	/**
	 * Put a graphic of `kind` on the lane, ready to be authored in the Inspector.
	 *
	 * Neither arrives with real content — an SVG gets the placeholder glyph, an
	 * emoji the default face — because choosing the file or the character is the
	 * Inspector's job, and asking for it here would mean a second picker for the
	 * same question. Each kind still goes through its own create path rather than
	 * being converted from a shape, so one add stays one undo.
	 */
	const addGraphic = useCallback(
		(kind: Exclude<GraphicConversionTarget, "shape">) => {
			void run(async () => {
				const start = insertAt();
				const store = useProjectStore.getState();
				const clip =
					kind === "svg"
						? store.importSVG(PLACEHOLDER_SVG_CONTENT, track.id, start)
						: store.createStickerClip(
								stickerLibrary.createEmojiClip(
									{
										id: `emoji-${DEFAULT_CONVERSION_EMOJI}`,
										emoji: DEFAULT_CONVERSION_EMOJI,
										name: DEFAULT_CONVERSION_EMOJI,
										category: "emojis",
									},
									track.id,
									start,
									5,
								),
							);
				if (!clip) return;
				select({ type: "shape-clip", id: clip.id, trackId: track.id });
				revealTime(start);
				toast.success(
					kind === "svg" ? "SVG" : t("emoji"),
					kind === "svg"
						? t("svgMessage", { where: where(start) })
						: t("emojiMessage", { where: where(start) }),
				);
			});
		},
		[insertAt, run, track.id, select, revealTime, where, t],
	);

	const addCaption = useCallback(() => {
		void run(async () => {
			const start = insertAt();
			const id = `sub-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
			await useProjectStore.getState().addSubtitle({
				id,
				text: tDialogs("newCaption"),
				startTime: start,
				endTime: start + 2,
				trackId: track.id,
			});
			select({ type: "subtitle", id });
			revealTime(start);
		});
	}, [insertAt, run, track.id, select, revealTime, tDialogs]);

	if (track.locked) return null;

	const label =
		variant === "group-end"
			? t("addAnotherSegment")
			: sceneId
				? t("addSegmentUnderPlayhead")
				: t("addTo", { track: track.name || track.type });

	const button = (
		<button
			type="button"
			data-tour={sceneId ? "track-add-scene-hop" : "track-add"}
			data-track-type={track.type}
			disabled={busy}
			title={label}
			aria-label={label}
			onClick={(e) => {
				e.stopPropagation();
				if (sceneId) appendHop();
			}}
			onMouseDown={(e) => e.stopPropagation()}
			className={[
				"flex items-center justify-center rounded-full border transition-all",
				"bg-background-secondary/95 border-primary/40 text-primary",
				"hover:bg-primary hover:text-white hover:border-primary",
				"shadow-sm disabled:opacity-40",
				// The press area is 24px (WCAG 2.5.8) around a smaller circle: an
				// unseen edge, so the tight track header keeps its layout. It is
				// measured from inside the 1px border, hence 5px and 3px.
				"relative after:absolute after:content-['']",
				variant === "header" ? "w-4 h-4 after:-inset-[5px]" : "w-5 h-5 after:-inset-[3px]",
				className ?? "",
			].join(" ")}
		>
			<Plus size={variant === "header" ? 10 : 12} />
		</button>
	);

	// Inside a scene the button acts immediately, so there is no menu to open.
	const trigger = sceneId ? (
		button
	) : (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
			<DropdownMenuContent
				side="top"
				align="start"
				sideOffset={6}
				className="w-56"
				onClick={(e) => e.stopPropagation()}
			>
				<DropdownMenuLabel className="text-10px uppercase tracking-wider">
					{t("addAtTime", { time: time.toFixed(2) })}
				</DropdownMenuLabel>
				<DropdownMenuSeparator />
				<DropdownMenuItem
					data-tour="add-track-template-component"
					onClick={() => setTemplateComponentOpen(true)}
				>
					<LayoutTemplate size={14} className="text-violet-11" />
					<span>{t("templateComponent")}</span>
				</DropdownMenuItem>
				<DropdownMenuSeparator />
				{track.type === "video" && (
					<>
						<DropdownMenuItem onClick={() => pickFile("video")}>
							<Upload size={14} className="text-green-11" />
							<span>{t("uploadVideo")}</span>
						</DropdownMenuItem>
						{!inArtifact && (
							<DropdownMenuItem onClick={() => openLibrary("video")}>
								<Film size={14} className="text-green-11" />
								<span>{t("fromLibrary")}</span>
							</DropdownMenuItem>
						)}
						<DropdownMenuItem onClick={() => setHistoryOpen(true)}>
							<History size={14} className="text-cyan-11" />
							<span>{t("useExisting")}</span>
						</DropdownMenuItem>
						<DropdownMenuSeparator />
						{/* Text and image to video run on a cloud worker or GPU, which the Claude artifact cannot reach. */}
						{!inArtifact && (
							<>
								<DropdownMenuItem onClick={() => newAiScene("t2v")}>
									<Sparkles size={14} className="text-fuchsia-11" />
									<span>{t("aiSceneT2v")}</span>
								</DropdownMenuItem>
								<DropdownMenuItem onClick={() => newAiScene("i2v")}>
									<Sparkles size={14} className="text-fuchsia-11" />
									<span>{t("aiSceneI2v")}</span>
								</DropdownMenuItem>
							</>
						)}
						<DropdownMenuItem onClick={() => newAiScene("local")}>
							<Sparkles size={14} className="text-fuchsia-11/60" />
							<span>{t("aiSceneLocal")}</span>
						</DropdownMenuItem>
						<DropdownMenuItem onClick={newTalkingPortrait}>
							<UserRound size={14} className="text-sky-11" />
							<span>{t("localTalkingPortrait")}</span>
						</DropdownMenuItem>
					</>
				)}
				{track.type === "image" && (
					<>
						<DropdownMenuItem onClick={() => pickFile("image")}>
							<Upload size={14} className="text-purple-11" />
							<span>{t("uploadImage")}</span>
						</DropdownMenuItem>
						{!inArtifact && (
							<DropdownMenuItem onClick={() => openLibrary("image")}>
								<ImageIcon size={14} className="text-purple-11" />
								<span>{t("fromLibrary")}</span>
							</DropdownMenuItem>
						)}
						{/* AI pictures are made on a cloud worker or GPU, which the Claude artifact cannot reach. */}
						{!inArtifact && (
							<>
								<DropdownMenuSeparator />
								<DropdownMenuItem onClick={() => newAiImage("t2i")}>
									<Wand2 size={14} className="text-fuchsia-11" />
									<span>{t("textToImage")}</span>
								</DropdownMenuItem>
								<DropdownMenuItem onClick={() => newAiImage("i2i")}>
									<Wand2 size={14} className="text-fuchsia-11" />
									<span>{t("imageToImage")}</span>
								</DropdownMenuItem>
								<DropdownMenuItem onClick={() => newAiImage("compose")}>
									<Layers size={14} className="text-fuchsia-11" />
									<span>{t("composeScene")}</span>
								</DropdownMenuItem>
							</>
						)}
					</>
				)}
				{track.type === "audio" && (
					<>
						<DropdownMenuItem onClick={() => pickFile("audio")}>
							<Upload size={14} className="text-accent-11" />
							<span>{t("uploadAudio")}</span>
						</DropdownMenuItem>
						{!inArtifact && (
							<DropdownMenuItem onClick={() => openLibrary("audio")}>
								<Music size={14} className="text-accent-11" />
								<span>{t("fromLibrary")}</span>
							</DropdownMenuItem>
						)}
						<DropdownMenuItem onClick={() => setMusicOpen(true)}>
							<Music size={14} className="text-pink-11" />
							<span>{t("musicAndSounds")}</span>
						</DropdownMenuItem>
						<DropdownMenuSeparator />
						<DropdownMenuItem onClick={newVoiceover}>
							<Mic size={14} className="text-fuchsia-11" />
							<span>{t("aiVoiceover")}</span>
						</DropdownMenuItem>
					</>
				)}
				{track.type === "text" && (
					<DropdownMenuItem onClick={addTitle}>
						<Type size={14} className="text-yellow-11" />
						<span>{t("addTitle")}</span>
					</DropdownMenuItem>
				)}
				{track.type === "graphics" && (
					<>
						<DropdownMenuSub>
							<DropdownMenuSubTrigger>
								<Shapes size={14} className="text-pink-11" />
								<span>{t("shape")}</span>
							</DropdownMenuSubTrigger>
							<DropdownMenuSubContent className="w-40">
								{SHAPES.map((shape) => (
									<DropdownMenuItem
										key={shape.id}
										onClick={() => addShape(shape.id)}
									>
										<span>{tc.has(`shapeTypes.${shape.id}` as never) ? tc(`shapeTypes.${shape.id}` as never) : shape.label}</span>
									</DropdownMenuItem>
								))}
							</DropdownMenuSubContent>
						</DropdownMenuSub>
						<DropdownMenuItem onClick={() => addGraphic("svg")}>
							<FileCode size={14} className="text-pink-11" />
							<span>{t("svgImport")}</span>
						</DropdownMenuItem>
						<DropdownMenuItem onClick={() => addGraphic("sticker")}>
							<Smile size={14} className="text-pink-11" />
							<span>{t("emoji")}</span>
						</DropdownMenuItem>
					</>
				)}
				{track.type === "captions" && (
					<>
						<DropdownMenuItem onClick={addCaption}>
							<Captions size={14} className="text-amber-11" />
							<span>{t("addCaption")}</span>
						</DropdownMenuItem>
						<DropdownMenuItem onClick={() => captionFileRef.current?.click()}>
							<Upload size={14} className="text-amber-11" />
							<span>{t("importCaptionFile")}</span>
						</DropdownMenuItem>
						{/*
							No "Generate from audio…" here: this track's header carries the
							Captions button immediately beside this `+`, and that opens the
							source picker over every audible track. The item used to send
							people to the Inspector's clip-scoped section instead, which
							needed a clip selected and read only that one clip.
						*/}
					</>
				)}
				{track.type === "presenter" && (
					<>
						<DropdownMenuItem
							onClick={() => openInspectorSection("presenter-add")}
						>
							<UserRound size={14} className="text-cyan-11" />
							<span>{t("addPresenter")}</span>
						</DropdownMenuItem>
						<DropdownMenuItem onClick={newTalkingPortrait}>
							<UserRound size={14} className="text-sky-11" />
							<span>{t("localTalkingPortrait")}</span>
						</DropdownMenuItem>
					</>
				)}
				{(track.type === "scene3d" || track.type === "object3d") && (
					<DropdownMenuItem
						onClick={() => openInspectorSection("scene3d-properties")}
					>
						<Sparkles size={14} className="text-cyan-11" />
						<span>{t("open3dTools")}</span>
					</DropdownMenuItem>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);

	return (
		<>
			{variant === "header" ? (
				trigger
			) : (
				<div
					className="absolute z-30 -translate-x-1/2"
					style={{ left: `${Math.max(left ?? 0, LANE_START_INSET)}px`, top: "50%", marginTop: -10 }}
				>
					{trigger}
				</div>
			)}
			<input
				ref={captionFileRef}
				type="file"
				accept={CAPTION_FILE_ACCEPT}
				className="hidden"
				data-caption-file-input={track.id}
				onChange={(e) => {
					const file = e.target.files?.[0];
					e.target.value = "";
					if (file) {
						void run(async () => {
							await addCaptionFile(file, insertAt());
						});
					}
				}}
			/>
			<input
				ref={fileInputRef}
				type="file"
				multiple
				accept={libraryLocalAccept(
					timelineLibraryAccept(uploadKindRef.current),
				)}
				className="hidden"
				onChange={(e) => {
					onFilesPicked(e.target.files);
					e.target.value = "";
				}}
			/>
			{libraryOpen && (
				<React.Suspense fallback={null}>
					<TimelineLibraryDialog
						kind={libraryKind}
						onClose={() => setLibraryOpen(false)}
						onPickFiles={addFromPickedFiles}
					/>
				</React.Suspense>
			)}
			{musicOpen && (
				<React.Suspense fallback={null}>
					<MusicLibraryDialog
						trackId={track.id}
						startTime={insertAt()}
						onClose={() => setMusicOpen(false)}
						onPlaced={(clipId) => {
							setMusicOpen(false);
							const clip = clipId
								? useProjectStore
										.getState()
										.project.timeline.tracks.flatMap((t) => t.clips)
										.find((c) => c.id === clipId)
								: undefined;
							landed(clipId ?? null, clip?.startTime ?? time);
						}}
					/>
				</React.Suspense>
			)}
			<TemplateComponentsModal
				open={templateComponentOpen}
				onClose={() => setTemplateComponentOpen(false)}
				atTime={time}
			/>
			{historyOpen && (
				<React.Suspense fallback={null}>
					<AiHistoryPickerDialog
						trackId={track.id}
						startTime={insertAt()}
						onClose={() => setHistoryOpen(false)}
						onPlaced={(clipId) => {
							setHistoryOpen(false);
							landed(clipId ?? null, insertAt());
						}}
					/>
				</React.Suspense>
			)}
		</>
	);
};

/**
 * Which scene, if any, the playhead is sitting inside on this track.
 *
 * Drives the `+`'s meaning: inside a scene it appends a hop, outside it opens
 * the type menu.
 */
export function useSceneUnderTime(
	trackClipIds: string[],
	time: number,
): string | undefined {
	const { aiScenes } = useAiRecipes();
	return useMemo(() => {
		for (const [sceneId, scene] of Object.entries(aiScenes)) {
			if (!scene.clipIds.some((id) => trackClipIds.includes(id))) continue;
			const span = groupSpan(sceneHopTimings(scene));
			if (span && time >= span.start && time < span.end) return sceneId;
		}
		return undefined;
	}, [aiScenes, trackClipIds, time]);
}
