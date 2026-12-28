/**
 * One export dialog for every kind of output: type → format → size.
 *
 * This used to be "Export Video": container, codec, and a fixed preset
 * resolution dropdown. There was no way to type a width, changing one side
 * never scaled the other, and stills, animated GIFs and audio were not offered
 * at all. The shape is now the same one MCP exposes — kind, then format, then
 * either a quality tier or custom pixels — so "1000 wide" means the same thing
 * in the UI and in a tool call.
 *
 * The other new block is Sources. A 720p clip exported at 4K used to be
 * stretched by a per-frame Lanczos pass that compared the export size to the
 * CANVAS, so a 480p AI clip on a 1080p canvas never even triggered it, and the
 * soft result was recomputed on every export. Now the footage itself is
 * upscaled once on a GPU box and kept.
 */

import {
	Archive,
	CheckCircle,
	Clock,
	Cpu,
	Download,
	FastForward,
	Film,
	Gauge,
	Globe,
	HardDrive,
	Image as ImageIcon,
	Info,
	Link2,
	Link2Off,
	Monitor,
	Music,
	Play,
	Settings,
	Share2,
	Sparkles,
	Star,
	Video,
	Zap,
} from "lucide-react";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import {
	Button,
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
	Input,
	Label,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Slider,
	Switch,
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "@actioneditor/ui";
import {
	applyVideoExportCaps,
	bitrateForCappedExport,
	clampGifExportRange,
	containerCodec,
	containerCodecs,
	DEFAULT_GIF_SETTINGS,
	EXPORT_QUALITY_IDS,
	estimateExportTime,
	FAST_EXPORT_LONG_SECONDS,
	findSourcesNeedingUpscale,
	formatDeviceSummary,
	formatDimensions,
	formatVideoSize,
	getCodecRecommendations,
	getDeviceProfile,
	getEncodeCeiling,
	getExportEngine,
	GIF_FRAME_RATE_OPTIONS,
	GIF_SIZE_WARNING_LONG_EDGE,
	MAX_GIF_DURATION_SECONDS,
	partnerDimension,
	planVideoExportCap,
	PRORES_CAP_REASON,
	resolveExportDimensions,
	runBenchmark,
	shouldRecommendBenchmark,
	uncompressedSoundCodec,
	videoExportCaps,
} from "@actioneditor/core";
import type {
	AudioExportSettings,
	BenchmarkProgress,
	CodecRecommendation,
	CopyJoinPlan,
	CopyJoinRefusal,
	DeviceProfile,
	EncodeCeiling,
	ExportQualityId,
	GifExportSettings,
	ImageExportSettings,
	SourceUpscaleScan,
	TimeEstimate,
	UpscaleQuality,
	VideoExportCaps,
	VideoExportSettings,
} from "@actioneditor/core";
import {
	exportPresetsManager,
	type PlatformExportPreset,
} from "../services/export-presets";
import { useProjectStore } from "../stores/project-store";
import { withEngineProjectState } from "../stores/engine-project-state";
import { getEditorHost } from "@/packages/editor-host";
import type { ExportKind, ExportRequest } from "./export-request";
import { RunLater } from "./RunLater";
import type { ScheduledRunOn } from "@/lib/mcp/scheduled-run-on";
import { pickSourceUpscaler, type SourceUpscaler } from "../services/export-source-prepare";
import { StorageDestinationChips } from "./StorageDestinationChips";
import { anySpaceFor } from "@/lib/node-link/browser-spaces";

interface ExportDialogProps {
	isOpen: boolean;
	onClose: () => void;
	onExport: (request: ExportRequest) => void;
	duration?: number;
	projectWidth?: number;
	projectHeight?: number;
	/** Current playhead, used to prefill the still time and the GIF in-point. */
	playheadTime?: number;
	/** Which kind the dialog opens on, so the menu can jump straight to Image. */
	initialKind?: ExportKind;
	/**
	 * Run later for a video: save, then render the saved project on a render
	 * machine at that time. Absent when the editor cannot do it (no pipeline to
	 * file the render in), and the control is hidden.
	 */
	onRunLater?: (settings: VideoExportSettings, at: Date, runOn?: ScheduledRunOn) => Promise<string | void>;
}

type AspectRatioType = "vertical" | "square" | "horizontal";

function getAspectRatioType(width: number, height: number): AspectRatioType {
	const ratio = width / height;
	if (ratio < 0.9) return "vertical";
	if (ratio > 1.1) return "horizontal";
	return "square";
}

function getRecommendedPresetsForAspectRatio(
	presets: PlatformExportPreset[],
	aspectType: AspectRatioType,
): PlatformExportPreset[] {
	const aspectRatioMap: Record<string, AspectRatioType> = {
		"9:16": "vertical",
		"1:1": "square",
		"16:9": "horizontal",
		"4:5": "vertical",
	};

	return presets.filter((preset) => {
		if (!preset.aspectRatio) return false;
		return aspectRatioMap[preset.aspectRatio] === aspectType;
	});
}

const PLATFORM_ICONS: Record<string, React.ReactNode> = {
	YouTube: <Video size={16} />,
	Instagram: <Share2 size={16} />,
	Twitter: <Share2 size={16} />,
	TikTok: <Music size={16} />,
	Facebook: <Share2 size={16} />,
	LinkedIn: <Share2 size={16} />,
	Broadcast: <Monitor size={16} />,
	Web: <Globe size={16} />,
	Archive: <Archive size={16} />,
	Audio: <Music size={16} />,
	Custom: <Settings size={16} />,
};

/** Tier names are pixel counts; only "project" is a word, and it is translated where shown. */
const QUALITY_LABELS: Record<string, string> = {
	"480p": "480p",
	"720p": "720p",
	"1080p": "1080p",
	"1440p": "1440p",
	"4k": "4K",
};

function formatClock(seconds: number): string {
	const total = Math.max(0, seconds);
	const mins = Math.floor(total / 60);
	const secs = Math.floor(total % 60);
	return `${mins}:${secs.toString().padStart(2, "0")}`;
}

const CODEC_LABELS: Record<VideoExportSettings["codec"], string> = {
	h264: "H.264",
	h265: "H.265",
	vp8: "VP8",
	vp9: "VP9",
	av1: "AV1",
	prores: "ProRes",
};

function sentence(text: string): string {
	return text ? `${text[0]?.toUpperCase()}${text.slice(1)}.` : "";
}

/**
 * What the engine will write for these settings, by ExportEngine.exportVideo's
 * rules: a codec the container takes (ProRes becomes H.264), then the size and
 * frame rate are held to the ceiling (export-size.ts). The line above Start
 * Export, the preset cards and the frame-rate menu all read this, so what the
 * dialog promises is the file.
 */
function planDialogVideo(settings: VideoExportSettings, durationSec: number) {
	const prores = settings.codec === "prores";
	const codec = containerCodec(settings.format, settings.codec);
	const plan = planVideoExportCap({
		width: settings.width,
		height: settings.height,
		frameRate: settings.frameRate,
		codec,
		durationSec,
	});
	return {
		...plan,
		codec,
		format: settings.format,
		prores,
		reasons: prores ? [PRORES_CAP_REASON, ...plan.reasons] : plan.reasons,
		/** Anything about the file differs from what was chosen. */
		changed: prores || plan.capped,
	};
}

// ── Size picker ───────────────────────────────────────────────────────────────

interface SizeState {
	quality: ExportQualityId;
	/** Empty string means "use the quality tier". */
	customWidth: string;
	customHeight: string;
	lockAspect: boolean;
}

const DEFAULT_SIZE: SizeState = {
	quality: "project",
	customWidth: "",
	customHeight: "",
	lockAspect: true,
};

function resolveSize(
	size: SizeState,
	projectWidth: number,
	projectHeight: number,
	even: boolean,
): { width: number; height: number } {
	const width = size.customWidth.trim() ? Number(size.customWidth) : undefined;
	const height = size.customHeight.trim()
		? Number(size.customHeight)
		: undefined;
	// With the aspect locked, a stale value in the other box must not turn into
	// a squash — one axis wins and the other is derived.
	const useBoth = !size.lockAspect && width && height;
	return resolveExportDimensions({
		projectWidth,
		projectHeight,
		quality: size.quality,
		width,
		height: useBoth ? height : width ? undefined : height,
		even,
	});
}


/** A Hugging Face Space is linked in this browser, so renders this device cannot write go there. */
function ownSpaceLinked(): boolean {
	return typeof window !== "undefined" && anySpaceFor("export");
}

const SizePicker: React.FC<{
	size: SizeState;
	onChange: (next: SizeState) => void;
	projectWidth: number;
	projectHeight: number;
	even: boolean;
	/** Video only: what the encoder will actually honour for this codec/length. */
	caps?: VideoExportCaps;
	/**
	 * Video only: which sizes THIS machine can encode. Two different ceilings —
	 * `caps` is a browser memory guard that a render box shares, so routing the
	 * job elsewhere does not lift it; this one is per-machine, and is the only
	 * thing that makes a size cheaper here than in the queue.
	 */
	ceiling?: EncodeCeiling | null;
}> = ({ size, onChange, projectWidth, projectHeight, even, caps, ceiling }) => {
	const t = useTranslations("exportMenu.dialog");
	const resolved = resolveSize(size, projectWidth, projectHeight, even);
	const usingCustom = Boolean(
		size.customWidth.trim() || size.customHeight.trim(),
	);
	// Nothing to say until the probe lands, and nothing honest to say when it
	// could not run at all.
	const tagTiers = Boolean(ceiling?.measured);
	// A guest has no render machine: a size past this device's encoder needs an account.
	const noCloud = !getEditorHost().compute.cloud;
	// …but the person's own Hugging Face Space renders what this device cannot (services/space-render.ts).
	const onSpace = noCloud && ownSpaceLinked();
	const localQualities = new Set(
		ceiling?.tiers.filter((t) => t.local).map((t) => t.quality) ?? [],
	);
	// Frame rate 0 never trips the fps ceiling, so this is size-only. The cap is
	// a long edge and a short edge — a portrait 4K frame (2160×3840) fits the
	// same 4K budget as 3840×2160.
	const overCap = (w: number, h: number) =>
		Boolean(caps && applyVideoExportCaps(w, h, 0, caps).capped);
	const fitted = caps
		? applyVideoExportCaps(resolved.width, resolved.height, 0, caps)
		: null;
	const customOverCap = usingCustom && overCap(resolved.width, resolved.height);
	const ceilingLabel = (() => {
		if (!caps) return null;
		const fourK = resolveExportDimensions({
			projectWidth,
			projectHeight,
			quality: "4k",
			even,
		});
		const atCeiling = applyVideoExportCaps(fourK.width, fourK.height, 0, caps);
		return formatDimensions(atCeiling.width, atCeiling.height);
	})();

	const resolvedLabel = formatDimensions(resolved.width, resolved.height);

	const partner = (axis: "width" | "height") =>
		partnerDimension(
			axis === "width" ? size.customWidth : size.customHeight,
			axis,
			projectWidth,
			projectHeight,
			even,
		);

	return (
		<div data-tour="export-size" className="space-y-3">
			<Label className="block text-1 font-medium text-text-secondary">
				{t("size.label")}
			</Label>
			<div className="flex flex-wrap gap-2">
				{EXPORT_QUALITY_IDS.map((quality) => {
					const dims = resolveExportDimensions({
						projectWidth,
						projectHeight,
						quality,
						even,
					});
					const active = !usingCustom && size.quality === quality;
					// The encoder would rescale this on the way out. Say so here
					// rather than letting someone pick 4K and receive 1080p.
					const blocked = overCap(dims.width, dims.height);
					const showTag = tagTiers && !blocked;
					const local = localQualities.has(quality);
					return (
						<button
							key={quality}
							type="button"
							disabled={blocked}
							title={
								blocked
									? t("notAvailable", { reasons: caps?.reasons.join("; ") ?? "" })
									: showTag
										? local
											? t("size.localTip")
											: onSpace
												? t("size.spaceTip")
												: noCloud
													? t("size.guestRemoteTip")
													: t("size.remoteTip")
										: undefined
							}
							onClick={() =>
								onChange({
									...size,
									quality,
									customWidth: "",
									customHeight: "",
								})
							}
							className={`px-3 py-1.5 text-1 rounded border transition-colors ${
								blocked
									? "border-border/50 text-text-muted opacity-40 cursor-not-allowed line-through"
									: active
										? "border-primary bg-primary/10 text-primary"
										: "border-border text-text-secondary hover:border-primary/50"
							}`}
						>
							<span className="font-medium">
								{quality === "project" ? t("size.project") : QUALITY_LABELS[quality]}
							</span>
							<span className="ml-1.5 text-10px text-text-muted">
								{formatDimensions(dims.width, dims.height)}
							</span>
							{showTag && (
								<span
									className={`ml-1.5 text-10px px-1.5 py-0.5 rounded ${
										local
											? "bg-primary/20 text-primary"
											: "bg-gray-8/20 text-text-muted"
									}`}
								>
									{local ? t("size.tagLocal") : onSpace ? t("size.tagSpace") : noCloud ? t("size.tagGuest") : t("size.tagQueued")}
								</span>
							)}
						</button>
					);
				})}
			</div>

			{tagTiers && ceiling && (
				<p className="text-11px text-text-muted leading-relaxed">
					{onSpace
						? ceiling.maxShortSide > 0
							? t("size.spaceCeiling", { shortSide: ceiling.maxShortSide })
							: t("size.spaceNoEncoder")
						: noCloud
						? ceiling.maxShortSide > 0
							? t("size.guestCeiling", { shortSide: ceiling.maxShortSide })
							: t("size.guestNoEncoder")
						: ceiling.maxShortSide > 0
							? t("size.ceiling", { shortSide: ceiling.maxShortSide })
							: t("size.noEncoder")}
				</p>
			)}

			{caps && caps.reasons.length > 0 && ceilingLabel && (
				<p className="text-11px text-amber-11/90 leading-relaxed">
					{Number.isFinite(caps.maxFrameRate)
						? t("size.capNoteFps", {
								reasons: caps.reasons.join(", and "),
								size: ceilingLabel,
								fps: caps.maxFrameRate,
							})
						: t("size.capNote", { reasons: caps.reasons.join(", and "), size: ceilingLabel })}
				</p>
			)}
			{customOverCap && fitted && (
				<p className="text-11px text-amber-11">
					{t("size.customFitted", {
						chosen: formatDimensions(resolved.width, resolved.height),
						fitted: formatDimensions(fitted.width, fitted.height),
					})}
				</p>
			)}

			<div className="flex items-end gap-2">
				<div className="flex-1">
					<Label className="block text-10px text-text-muted mb-1">
						{t("size.customWidth")}
					</Label>
					<Input
						type="number"
						min={2}
						placeholder={String(resolved.width)}
						value={size.customWidth}
						onChange={(e) =>
							onChange({
								...size,
								customWidth: e.target.value,
								customHeight: size.lockAspect ? "" : size.customHeight,
							})
						}
						className="bg-background-tertiary border-border text-text-primary"
					/>
				</div>
				<button
					type="button"
					title={
						size.lockAspect ? t("size.aspectLocked") : t("size.aspectUnlocked")
					}
					onClick={() => onChange({ ...size, lockAspect: !size.lockAspect })}
					className={`mb-1 p-2 rounded border transition-colors ${
						size.lockAspect
							? "border-primary/50 bg-primary/10 text-primary"
							: "border-border text-text-muted hover:border-primary/50"
					}`}
				>
					{size.lockAspect ? <Link2 size={14} /> : <Link2Off size={14} />}
				</button>
				<div className="flex-1">
					<Label className="block text-10px text-text-muted mb-1">
						{t("size.customHeight")}
					</Label>
					<Input
						type="number"
						min={2}
						placeholder={String(resolved.height)}
						value={size.customHeight}
						onChange={(e) =>
							onChange({
								...size,
								customHeight: e.target.value,
								customWidth: size.lockAspect ? "" : size.customWidth,
							})
						}
						className="bg-background-tertiary border-border text-text-primary"
					/>
				</div>
			</div>

			<p className="text-10px text-text-muted">
				{usingCustom && size.lockAspect
					? size.customWidth.trim() && partner("width") != null
						? t("size.exportingAtTall", { size: resolvedLabel, other: partner("width") ?? 0 })
						: size.customHeight.trim() && partner("height") != null
							? t("size.exportingAtWide", { size: resolvedLabel, other: partner("height") ?? 0 })
							: t("size.exportingAtRatio", { size: resolvedLabel })
					: t("size.exportingAt", { size: resolvedLabel })}
				{even ? ` ${t("size.evenPixels")}` : ""}
			</p>
		</div>
	);
};

// ── Sources block ─────────────────────────────────────────────────────────────

const SourcesBlock: React.FC<{
	scan: SourceUpscaleScan | null;
	prepare: boolean;
	onPrepareChange: (next: boolean) => void;
	boxReady: boolean | null;
	/** Where sharpening runs, once known. */
	where?: SourceUpscaler["where"] | null;
}> = ({ scan, prepare, onPrepareChange, boxReady, where }) => {
	const t = useTranslations("exportMenu.dialog.sources");
	if (!scan) return null;
	// Without an account there are no GPU boxes of ours to wait for: the section
	// is shown only when this computer or the person's Hugging Face can do it.
	if (!getEditorHost().compute.cloud && boxReady !== true) return null;
	const unknown = scan.skipped.filter((s) => s.reason === "unknown-size");
	const blocked = scan.skipped.filter(
		(s) => s.reason === "exceeds-worker-limit",
	);
	if (scan.needs.length === 0 && unknown.length === 0 && blocked.length === 0) {
		return null;
	}

	return (
		<div data-tour="export-sources" className="col-span-2 border-t border-border pt-4 mt-2 space-y-3">
			<div className="flex items-center justify-between">
				<div className="flex items-center gap-2">
					<Sparkles size={14} className="text-primary" />
					<Label
						htmlFor="prepare-sources"
						className="text-1 font-medium text-text-secondary"
					>
						{t("sharpenFirst")}
					</Label>
				</div>
				<Switch
					id="prepare-sources"
					checked={prepare && boxReady === true}
					disabled={boxReady !== true || scan.needs.length === 0}
					onCheckedChange={onPrepareChange}
				/>
			</div>

			{scan.needs.length > 0 && (
				<div className="space-y-1.5 pl-6">
					{scan.needs.map((need) => (
						<div
							key={need.key}
							className="flex items-center justify-between text-11px"
						>
							<span className="text-text-primary truncate max-w-[55%]">
								{need.parentName}
							</span>
							<span className="text-text-muted">
								{formatDimensions(need.parentWidth, need.parentHeight)} →{" "}
								{formatDimensions(need.targetWidth, need.targetHeight)}
								{need.windowDurationSec > 0
									? ` · ${formatClock(need.windowDurationSec)}`
									: ""}
								{need.action === "retarget" ? ` · ${t("alreadyBuilt")}` : ""}
							</span>
						</div>
					))}
					<p className="text-10px text-text-muted pt-1">
						{t("keptNote")}
					</p>
				</div>
			)}

			{boxReady === true && where === "computer" && (
				<p className="text-10px text-text-muted pl-6">{t("onComputer")}</p>
			)}
			{boxReady === true && where === "huggingface" && (
				<p className="text-10px text-text-muted pl-6">{t("onHuggingFace")}</p>
			)}
			{boxReady === false && (
				<p className="text-10px text-yellow-11 pl-6">
					{t("noBox")}
				</p>
			)}
			{unknown.length > 0 && (
				<p className="text-10px text-text-muted pl-6">
					{t("unknownSize", { count: unknown.length })}
				</p>
			)}
			{blocked.length > 0 && (
				<p className="text-10px text-text-muted pl-6">
					{t("overLimit", { count: blocked.length })}
				</p>
			)}
		</div>
	);
};

// ── Fast export block ─────────────────────────────────────────────────────────

const COPY_CODEC_TO_EXPORT: Record<CopyJoinPlan["codec"], VideoExportSettings["codec"]> = {
	avc: "h264",
	hevc: "h265",
	vp8: "vp8",
	vp9: "vp9",
	av1: "av1",
};

/** Past this an export held in memory before it is saved is likely to fail. */
const FAST_EXPORT_LARGE_BYTES = 1.5 * 1024 * 1024 * 1024;

/**
 * The file a fast export writes: the footage's own size (as shown, so phone
 * video recorded on its side reads upright), codec and frame rate.
 */
function fastExportOutput(plan: CopyJoinPlan) {
	const sideways = plan.rotation === 90 || plan.rotation === 270;
	return {
		width: sideways ? plan.height : plan.width,
		height: sideways ? plan.width : plan.height,
		frameRate: plan.frameRate,
		codec: COPY_CODEC_TO_EXPORT[plan.codec],
	};
}

/**
 * Fast export: copy untouched source video, encode only what has to be drawn
 * (copy-join-plan.ts). The block says how the timeline splits before anything
 * starts, or why it cannot be done, in which case the normal export runs.
 */
const FastExportBlock: React.FC<{
	enabled: boolean;
	onEnabledChange: (next: boolean) => void;
	plan: CopyJoinPlan | CopyJoinRefusal | null;
	planning: boolean;
	/** Timeline length when it is long enough for fast export to be offered unasked. */
	longSeconds: number | null;
	/** The dialog turned the switch on itself, because the video is long. */
	auto: boolean;
}> = ({ enabled, onEnabledChange, plan, planning, longSeconds, auto }) => {
	const t = useTranslations("exportMenu.dialog.fast");
	const suggested = !enabled && longSeconds !== null && plan?.ok ? fastExportOutput(plan) : null;
	const estimatedBytes =
		plan?.ok && plan.bitrate ? (plan.bitrate * plan.duration) / 8 : 0;
	return (
		<div data-fast-export className="col-span-2 border-t border-border pt-4 space-y-2">
			<div className="flex items-center justify-between">
				<div className="flex items-center gap-2">
					<FastForward size={14} className="text-primary" />
					<Label
						htmlFor="fast-export-switch"
						className="text-1 font-medium text-text-secondary"
					>
						{t("label")}
					</Label>
				</div>
				<Switch
					id="fast-export-switch"
					checked={enabled}
					onCheckedChange={onEnabledChange}
				/>
			</div>
			<p className="text-10px text-text-muted pl-6">{t("note")}</p>
			{suggested && plan?.ok && longSeconds !== null && (
				<p data-fast-export-suggested className="text-11px text-text-primary pl-6">
					{t("suggest", {
						length: formatClock(longSeconds),
						copied: formatClock(plan.copySeconds),
						size: `${suggested.width}×${suggested.height}`,
					})}
				</p>
			)}
			{enabled && auto && longSeconds !== null && (
				<p data-fast-export-auto className="text-11px text-text-muted pl-6">
					{t("autoOn", { length: formatClock(longSeconds) })}
				</p>
			)}
			{enabled && planning && (
				<p className="text-11px text-text-muted pl-6">{t("checking")}</p>
			)}
			{enabled && !planning && plan?.ok && (
				<div className="pl-6 space-y-1">
					<p data-fast-export-plan className="text-11px text-text-primary">
						{plan.renderSeconds >= 0.5
							? t("split", {
									copied: formatClock(plan.copySeconds),
									encoded: formatClock(plan.renderSeconds),
								})
							: t("allCopied", { copied: formatClock(plan.copySeconds) })}
					</p>
					{(plan.savedRenderSeconds ?? 0) >= 0.5 && (
						<p data-fast-export-saved className="text-11px text-text-muted">
							{t("saved", { saved: formatClock(plan.savedRenderSeconds ?? 0) })}
						</p>
					)}
					{(plan.audioCopySeconds ?? 0) >= 1 && (
						<p data-fast-export-sound className="text-11px text-text-muted">
							{t("soundCopied", { copied: formatClock(plan.audioCopySeconds ?? 0) })}
						</p>
					)}
					{estimatedBytes > FAST_EXPORT_LARGE_BYTES && (
						<p className="text-11px text-amber-11">{t("largeFile")}</p>
					)}
				</div>
			)}
			{enabled && !planning && plan && !plan.ok && (
				<div data-fast-export-refused className="pl-6 space-y-1 text-11px text-amber-11">
					<p>{t("notPossible", { reason: plan.reason })}</p>
					{plan.clipNotes.slice(0, 3).map((note) => (
						<p key={note.clipId} className="text-10px">
							{sentence(note.reason)}
						</p>
					))}
				</div>
			)}
		</div>
	);
};

// ── Dialog ────────────────────────────────────────────────────────────────────

export const ExportDialog: React.FC<ExportDialogProps> = ({
	isOpen,
	onClose,
	onExport,
	duration = 0,
	projectWidth = 1920,
	projectHeight = 1080,
	playheadTime = 0,
	initialKind = "video",
	onRunLater,
}) => {
	const t = useTranslations("exportMenu.dialog");
	const format = useFormatter();
	const [kind, setKind] = useState<ExportKind>(initialKind);
	const [videoTab, setVideoTab] = useState<"settings" | "presets">("settings");
	const [selectedPlatform, setSelectedPlatform] = useState<string | null>(
		"recommended",
	);
	const [selectedPreset, setSelectedPreset] =
		useState<PlatformExportPreset | null>(null);
	const [presets, setPresets] = useState<PlatformExportPreset[]>([]);
	const [platforms, setPlatforms] = useState<string[]>([]);
	const [size, setSize] = useState<SizeState>(DEFAULT_SIZE);
	const [prepareSources, setPrepareSources] = useState(true);
	// Where sharpening runs (this computer, the person's Hugging Face, our
	// boxes), null for nowhere, undefined while it is being asked.
	const [upscaler, setUpscaler] = useState<SourceUpscaler | null | undefined>(undefined);
	const boxReady = upscaler === undefined ? null : upscaler !== null;
	const [fastExport, setFastExport] = useState(false);
	const [fastPlan, setFastPlan] = useState<CopyJoinPlan | CopyJoinRefusal | null>(null);
	const [fastPlanning, setFastPlanning] = useState(false);
	// Whether the person has set the switch themselves, and whether the dialog
	// set it for them because the video is long.
	const [fastTouched, setFastTouched] = useState(false);
	const [fastAuto, setFastAuto] = useState(false);
	const longSeconds = duration >= FAST_EXPORT_LONG_SECONDS ? duration : null;

	const aspectType = getAspectRatioType(projectWidth, projectHeight);

	const [videoSettings, setVideoSettings] = useState<VideoExportSettings>({
		format: "mp4",
		codec: "h264",
		width: projectWidth,
		height: projectHeight,
		frameRate: 30,
		bitrate: 15000,
		bitrateMode: "vbr",
		quality: 90,
		keyframeInterval: 60,
		audioSettings: {
			format: "aac",
			sampleRate: 48000,
			bitDepth: 24,
			bitrate: 256,
			channels: 2,
		},
		upscaling: { enabled: false, quality: "balanced", sharpening: 0.3 },
	});

	const [audioSettings, setAudioSettings] = useState<AudioExportSettings>({
		format: "wav",
		sampleRate: 48000,
		bitDepth: 24,
		bitrate: 320,
		channels: 2,
	});

	const [imageFormat, setImageFormat] =
		useState<ImageExportSettings["format"] | "gif">("png");
	const [imageQuality, setImageQuality] = useState(92);
	const [stillTime, setStillTime] = useState(playheadTime);
	const [gifStart, setGifStart] = useState(playheadTime);
	const [gifEnd, setGifEnd] = useState(
		Math.min(playheadTime + 5, duration || playheadTime + 5),
	);
	const [gifFrameRate, setGifFrameRate] = useState(
		DEFAULT_GIF_SETTINGS.frameRate,
	);
	const [gifLoop, setGifLoop] = useState(true);

	const [deviceProfile, setDeviceProfile] = useState<DeviceProfile | null>(null);
	const [ceiling, setCeiling] = useState<EncodeCeiling | null>(null);
	const [timeEstimate, setTimeEstimate] = useState<TimeEstimate | null>(null);
	const [codecRecommendations, setCodecRecommendations] = useState<
		CodecRecommendation[]
	>([]);
	const [isBenchmarking, setIsBenchmarking] = useState(false);
	const [benchmarkProgress, setBenchmarkProgress] =
		useState<BenchmarkProgress | null>(null);
	const [showDeviceInfo, setShowDeviceInfo] = useState(false);

	const isGif = kind === "image" && imageFormat === "gif";
	// The presets tab has audio presets too, and those write an audio file.
	const presetSettings = kind === "video" && videoTab === "presets" ? selectedPreset?.settings : undefined;
	const audioPreset =
		presetSettings && !("width" in presetSettings) ? (presetSettings as AudioExportSettings) : null;
	const effectiveKind: ExportKind = isGif ? "gif" : audioPreset ? "audio" : kind;
	// Stills are the one output that tolerates an odd pixel count.
	const evenPixels = effectiveKind !== "image";

	const resolved = useMemo(
		() => resolveSize(size, projectWidth, projectHeight, evenPixels),
		[size, projectWidth, projectHeight, evenPixels],
	);

	// Only video is capped — a still or a GIF is one frame at a time, so neither
	// the codec's memory ceiling nor the long-timeline rule applies.
	// The codec is the one the format is written with: a WebM holds no H.264.
	const videoCodec = containerCodec(videoSettings.format, videoSettings.codec);
	const caps = useMemo(
		() => videoExportCaps({ codec: videoCodec, durationSec: duration }),
		[videoCodec, duration],
	);

	// The video Start Export would ask for, and what the engine will write for
	// it. A platform preset brings its own pixels; the size picker only counts
	// on the settings tab.
	const videoRequest = useMemo<VideoExportSettings>(
		() =>
			videoTab === "presets" && selectedPreset && "width" in selectedPreset.settings
				? (selectedPreset.settings as VideoExportSettings)
				: { ...videoSettings, codec: videoCodec, ...resolved },
		[videoTab, selectedPreset, videoSettings, videoCodec, resolved],
	);
	const videoPlan = planDialogVideo(videoRequest, duration);
	const uncompressedSound = uncompressedSoundCodec(videoSettings.format, videoSettings.audioSettings) !== null;

	// Fast export is a settings-tab choice: a platform preset names its own
	// size and codec, which a copy of the footage does not promise.
	const fastOutput =
		fastExport && videoTab === "settings" && !fastPlanning && fastPlan?.ok
			? fastExportOutput(fastPlan)
			: null;

	const fastTouchedRef = useRef(fastTouched);
	fastTouchedRef.current = fastTouched;
	const chosenSizeRef = useRef({ width: resolved.width, height: resolved.height });
	chosenSizeRef.current = { width: resolved.width, height: resolved.height };

	// How the timeline splits, read from the files' own key-frame indexes;
	// nothing is decoded. Only the container changes the answer.
	const container = videoSettings.format;
	useEffect(() => {
		// A long video is checked without being asked, so the switch can be
		// offered, or turned on, before the person goes looking for it.
		if (!isOpen || (!fastExport && longSeconds === null)) {
			setFastPlan(null);
			setFastPlanning(false);
			return;
		}
		let stale = false;
		setFastPlanning(true);
		void (async () => {
			let plan: CopyJoinPlan | CopyJoinRefusal;
			try {
				const engine = getExportEngine();
				await engine.initialize();
				plan = await engine.planVideoCopyJoin(
					withEngineProjectState(useProjectStore.getState().project),
					{ format: container, copyJoin: "source" },
				);
			} catch (error) {
				plan = {
					ok: false,
					reason: error instanceof Error ? error.message : String(error),
					clipNotes: [],
				};
			}
			if (stale) return;
			setFastPlan(plan);
			setFastPlanning(false);
			// On by itself for a long video, but only when the file comes out
			// the size already chosen: a fast export keeps the footage's size,
			// and changing what was picked is the person's call.
			if (plan.ok && longSeconds !== null && !fastExport && !fastTouchedRef.current) {
				const out = fastExportOutput(plan);
				if (out.width === chosenSizeRef.current.width && out.height === chosenSizeRef.current.height) {
					setFastAuto(true);
					setFastExport(true);
				}
			}
		})();
		return () => {
			stale = true;
		};
	}, [isOpen, fastExport, container, longSeconds]);

	// A preset pack that goes in or out while the dialog is open (a plugin
	// switched on or off adds or takes its pack): the list follows, as the
	// inspector's pickers do through usePresetList.
	useEffect(() => {
		if (!isOpen) return;
		const off = exportPresetsManager.subscribe(() => {
			setPresets(exportPresetsManager.getAllPresets());
			setPlatforms(exportPresetsManager.getPlatforms());
		});
		return () => {
			off();
		};
	}, [isOpen]);

	useEffect(() => {
		if (!isOpen) return;
		setKind(initialKind);
		setPresets(exportPresetsManager.getAllPresets());
		setPlatforms(exportPresetsManager.getPlatforms());
		setSelectedPlatform("recommended");
		setSelectedPreset(null);
		setStillTime(playheadTime);
		setGifStart(playheadTime);
		setGifEnd(Math.min(playheadTime + 5, duration || playheadTime + 5));

		getDeviceProfile().then((profile) => {
			setDeviceProfile(profile);
			setCodecRecommendations(
				getCodecRecommendations(profile, {
					width: projectWidth,
					height: projectHeight,
				}),
			);
		});
		setUpscaler(undefined);
		void pickSourceUpscaler()
			.then(setUpscaler)
			.catch(() => setUpscaler(null));
		// Deliberately not awaited before the dialog paints. The first probe on a
		// machine can spend a few seconds doing real encodes; the tags simply
		// appear when it lands, and after that it is a cached read.
		void getEncodeCeiling(projectWidth, projectHeight).then(setCeiling);
	}, [isOpen, initialKind, playheadTime, duration, projectWidth, projectHeight]);

	// Scan the timeline against the size actually chosen. Audio has no pixels.
	// What would be sharpened at this size. Whether it can be, and where, is
	// `upscaler`: a guest with neither Local AI nor a Hugging Face connection is
	// shown nothing and nothing is prepared (the encode scales on this device).
	const scan = useMemo<SourceUpscaleScan | null>(() => {
		if (!isOpen || effectiveKind === "audio") return null;
		try {
			return findSourcesNeedingUpscale(
				useProjectStore.getState().project,
				resolved.width,
				resolved.height,
			);
		} catch {
			return null;
		}
	}, [isOpen, effectiveKind, resolved.width, resolved.height]);

	useEffect(() => {
		if (!deviceProfile || duration <= 0 || effectiveKind !== "video") {
			setTimeEstimate(null);
			return;
		}
		// Estimated for what will be written, not for a 4K request held to 1080p.
		const planned = planDialogVideo(videoRequest, duration);
		setTimeEstimate(
			estimateExportTime(deviceProfile, {
				width: planned.width,
				height: planned.height,
				frameRate: planned.frameRate,
				duration,
				codec: planned.codec as "h264" | "h265" | "vp9" | "av1",
			}),
		);
	}, [deviceProfile, duration, effectiveKind, videoRequest]);

	const handleRunBenchmark = useCallback(async () => {
		if (isBenchmarking) return;
		setIsBenchmarking(true);
		setBenchmarkProgress(null);
		try {
			await runBenchmark(setBenchmarkProgress);
			const updated = await getDeviceProfile(true);
			setDeviceProfile(updated);
			setCodecRecommendations(
				getCodecRecommendations(updated, {
					width: projectWidth,
					height: projectHeight,
				}),
			);
		} catch (error) {
			console.error("Benchmark failed:", error);
		} finally {
			setIsBenchmarking(false);
			setBenchmarkProgress(null);
		}
	}, [isBenchmarking, projectWidth, projectHeight]);

	// Preset names, descriptions and platforms live in a data module shared with
	// the engine; translate where shown, falling back to its English.
	const platformLabel = (platform: string) => {
		const key = `presets.platforms.${platform.toLowerCase()}`;
		return t.has(key as never) ? t(key as never) : platform;
	};
	const presetDescription = (preset: PlatformExportPreset) => {
		const key = `presets.descriptions.${preset.id}`;
		return t.has(key as never) ? t(key as never) : preset.description;
	};
	// Brand names (YouTube 4K, TikTok) have no key and stay as written.
	const tPresetNames = useTranslations("catalogs.exportPresets");
	const presetName = (preset: PlatformExportPreset) => {
		const key = `${preset.id}.name`;
		return tPresetNames.has(key as never) ? tPresetNames(key as never) : preset.name;
	};

	const recommendedForVideo = getRecommendedPresetsForAspectRatio(
		presets,
		aspectType,
	);
	const filteredPresets =
		selectedPlatform === "recommended"
			? recommendedForVideo.length > 0
				? recommendedForVideo
				: exportPresetsManager.getRecommendedPresets()
			: selectedPlatform
				? presets.filter((p) => p.platform === selectedPlatform)
				: exportPresetsManager.getRecommendedPresets();

	const gifRange = useMemo(
		() => clampGifExportRange(gifStart, gifEnd, duration),
		[gifStart, gifEnd, duration],
	);

	// Only once the probe has said a box is up: until it answers, nothing is
	// promised and an export started meanwhile uploads nothing.
	const wantsPrepare =
		prepareSources && boxReady === true && (scan?.needs.length ?? 0) > 0;

	const videoSettingsForExport = (): VideoExportSettings => ({
		...videoRequest,
		// The size, codec and rate the copy will have, so the result is not
		// reported as different from what was chosen.
		...(fastOutput ? { ...fastOutput, copyJoin: "source" as const } : {}),
	});

	const handleExport = () => {
		if (effectiveKind === "audio") {
			onExport({ kind: "audio", settings: audioPreset ?? audioSettings, prepareSources: false });
			onClose();
			return;
		}

		if (effectiveKind === "gif") {
			const settings: GifExportSettings = {
				...DEFAULT_GIF_SETTINGS,
				width: resolved.width,
				height: resolved.height,
				frameRate: gifFrameRate,
				startTime: gifRange.startTime,
				endTime: gifRange.endTime,
				loop: gifLoop,
			};
			onExport({ kind: "gif", settings, prepareSources: wantsPrepare });
			onClose();
			return;
		}

		if (effectiveKind === "image") {
			onExport({
				kind: "image",
				settings: {
					format: imageFormat as ImageExportSettings["format"],
					quality: imageQuality,
					width: resolved.width,
					height: resolved.height,
				},
				time: Math.max(0, stillTime),
				prepareSources: wantsPrepare,
			});
			onClose();
			return;
		}

		// A fast export keeps the footage as it is: nothing is sharpened first.
		onExport({
			kind: "video",
			settings: videoSettingsForExport(),
			prepareSources: fastOutput ? false : wantsPrepare,
		});
		onClose();
	};

	const formatFileSize = (bitrate: number, durationSec: number): string => {
		const bytes = (bitrate * 1000 * durationSec) / 8;
		const fixed = (n: number, digits: number) =>
			format.number(n, { minimumFractionDigits: digits, maximumFractionDigits: digits });
		if (bytes < 1024 * 1024) return `${fixed(bytes / 1024, 1)} KB`;
		if (bytes < 1024 * 1024 * 1024) return `${fixed(bytes / (1024 * 1024), 1)} MB`;
		return `${fixed(bytes / (1024 * 1024 * 1024), 2)} GB`;
	};

	if (!isOpen) return null;

	const gifLongEdge = Math.max(resolved.width, resolved.height);
	const canExport = !(videoTab === "presets" && kind === "video" && !selectedPreset);

	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent data-tour="export-dialog" className="max-w-4xl max-h-[90vh] p-0 gap-0 bg-background-secondary border-border overflow-hidden flex flex-col">
				<DialogHeader className="p-4 border-b border-border bg-background-tertiary space-y-0">
					<div className="flex items-center gap-3">
						<Download size={20} className="text-primary" />
						<DialogTitle className="text-4 font-bold text-text-primary">
							{t("title")}
						</DialogTitle>
					</div>
				</DialogHeader>

				<Tabs
					value={kind === "gif" ? "image" : kind}
					onValueChange={(v) => setKind(v as ExportKind)}
					className="flex-1 flex flex-col overflow-hidden"
				>
					<TabsList className="flex border-b border-border bg-transparent rounded-none">
						{(
							[
								["video", Video],
								["audio", Music],
								["image", ImageIcon],
							] as const
						).map(([value, Icon]) => (
							<TabsTrigger
								key={value}
								value={value}
								className="flex-1 flex items-center justify-center gap-2 p-3 text-2 font-medium rounded-none border-b-2 border-transparent data-[state=active]:border-primary data-[state=active]:text-primary text-text-secondary hover:text-text-primary"
							>
								<Icon size={16} />
								{t(`tabs.${value}`)}
							</TabsTrigger>
						))}
					</TabsList>

					{/* ── Video ── */}
					<TabsContent
						value="video"
						className="flex-1 overflow-y-auto mt-0 min-h-ui-300"
					>
						<div className="flex border-b border-border">
							{(
								[
									["settings", Settings],
									["presets", Star],
								] as const
							).map(([value, Icon]) => (
								<button
									key={value}
									type="button"
									onClick={() => setVideoTab(value)}
									className={`flex-1 flex items-center justify-center gap-2 p-2.5 text-1 font-medium border-b-2 transition-colors ${
										videoTab === value
											? "border-primary text-primary"
											: "border-transparent text-text-secondary hover:text-text-primary"
									}`}
								>
									<Icon size={14} />
									{t(`videoTabs.${value}`)}
								</button>
							))}
						</div>

						{videoTab === "presets" ? (
							<div className="flex min-h-ui-300">
								<div className="w-48 border-r border-border overflow-y-auto">
									<button
										type="button"
										onClick={() => setSelectedPlatform("recommended")}
										className={`w-full flex flex-col items-start p-3 text-2 transition-colors ${
											selectedPlatform === "recommended"
												? "bg-primary/10 text-primary border-r-2 border-primary"
												: "text-text-secondary hover:bg-background-tertiary"
										}`}
									>
										<div className="flex items-center gap-2">
											<Zap size={14} />
											<span className="font-medium">{t("presets.forYourVideo")}</span>
										</div>
										<span className="text-10px text-text-muted mt-0.5 ml-5">
											{t(`presets.aspect.${aspectType}`)}
										</span>
									</button>
									<div className="h-px bg-border my-1" />
									{platforms.map((platform) => (
										<button
											key={platform}
											type="button"
											onClick={() => setSelectedPlatform(platform)}
											className={`w-full flex items-center gap-2 p-3 text-2 transition-colors ${
												selectedPlatform === platform
													? "bg-primary/10 text-primary border-r-2 border-primary"
													: "text-text-secondary hover:bg-background-tertiary"
											}`}
										>
											{PLATFORM_ICONS[platform] || <Globe size={14} />}
											{platformLabel(platform)}
										</button>
									))}
								</div>

								<div className="flex-1 overflow-y-auto p-4">
									<div className="grid grid-cols-2 gap-3">
										{filteredPresets.map((preset) => {
											// Held like the size chips: a preset the encoder would
											// write smaller or slower cannot be picked, and says why.
											const presetPlan =
												"width" in preset.settings
													? planDialogVideo(
															preset.settings as VideoExportSettings,
															duration,
														)
													: null;
											const blocked = presetPlan?.capped === true;
											return (
											<button
												key={preset.id}
												type="button"
												disabled={blocked}
												title={
													blocked
														? t("notAvailable", { reasons: presetPlan?.reasons.join("; ") ?? "" })
														: undefined
												}
												onClick={() => setSelectedPreset(preset)}
												className={`p-4 rounded-lg border text-left transition-colors ${
													blocked
														? "border-border/50 opacity-50 cursor-not-allowed"
														: selectedPreset?.id === preset.id
															? "border-primary bg-primary/10"
															: "border-border hover:border-primary/50"
												}`}
											>
												<div className="flex items-start justify-between mb-2">
													<div className="flex items-center gap-2">
														{PLATFORM_ICONS[preset.platform]}
														<span className="font-medium text-text-primary">
															{presetName(preset)}
														</span>
													</div>
													{preset.recommended && (
														<Star
															size={12}
															className="text-yellow-11 fill-yellow-9"
														/>
													)}
												</div>
												<p className="text-10px text-text-muted mb-2">
													{presetDescription(preset)}
												</p>
												{"width" in preset.settings && (
													<div className="flex items-center gap-3 text-10px text-text-secondary">
														<span>
															{(preset.settings as VideoExportSettings).width}x
															{(preset.settings as VideoExportSettings).height}
														</span>
														<span>
															{
																(preset.settings as VideoExportSettings)
																	.frameRate
															}
															fps
														</span>
														<span>{preset.aspectRatio}</span>
													</div>
												)}
												{presetPlan?.changed && (
													<div className="mt-1 text-10px text-amber-11">
														{presetPlan.capped
															? t("notAvailable", { reasons: presetPlan.reasons.join("; ") })
															: sentence(presetPlan.reasons.join("; "))}
													</div>
												)}
												{preset.maxDuration && (
													<div className="flex items-center gap-1 mt-1 text-10px text-yellow-11">
														<Clock size={10} />
														{t("presets.maxDuration", { seconds: preset.maxDuration })}
													</div>
												)}
											</button>
											);
										})}
									</div>
								</div>
							</div>
						) : (
							<div className="grid grid-cols-2 gap-4 p-4">
								<div>
									<Label className="block text-1 font-medium text-text-secondary mb-2">
										{t("video.format")}
									</Label>
									<Select
										value={videoSettings.format}
										onValueChange={(value) =>
											setVideoSettings({
												...videoSettings,
												format: value as VideoExportSettings["format"],
											})
										}
									>
										<SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary">
											<SelectValue />
										</SelectTrigger>
										<SelectContent className="bg-background-secondary border-border">
											<SelectItem value="mp4">MP4</SelectItem>
											<SelectItem value="webm">WebM</SelectItem>
											<SelectItem value="mov">MOV</SelectItem>
										</SelectContent>
									</Select>
								</div>

								<div>
									<Label className="block text-1 font-medium text-text-secondary mb-2">
										{t("video.codec")}
									</Label>
									<Select
										value={videoCodec}
										onValueChange={(value) =>
											setVideoSettings({
												...videoSettings,
												codec: value as VideoExportSettings["codec"],
											})
										}
									>
										<SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary">
											<SelectValue />
										</SelectTrigger>
										{/* What the format holds. ProRes is not offered: no browser
										    encodes it, so the engine writes H.264. */}
										<SelectContent className="bg-background-secondary border-border">
											{containerCodecs(videoSettings.format)
												.filter((codec) => codec !== "vp8")
												.map((codec) => (
													<SelectItem key={codec} value={codec}>
														{codec === "h265" ? "H.265 (HEVC)" : CODEC_LABELS[codec]}
													</SelectItem>
												))}
										</SelectContent>
									</Select>
								</div>

								<div className="col-span-2">
									<SizePicker
										size={size}
										onChange={setSize}
										projectWidth={projectWidth}
										projectHeight={projectHeight}
										even
										caps={caps}
										ceiling={ceiling}
									/>
								</div>

								<div>
									<Label className="block text-1 font-medium text-text-secondary mb-2">
										{t("video.frameRate")}
									</Label>
									<Select
										value={String(videoSettings.frameRate)}
										onValueChange={(value) =>
											setVideoSettings({
												...videoSettings,
												frameRate: Number(value),
											})
										}
									>
										<SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary">
											<SelectValue />
										</SelectTrigger>
										<SelectContent className="bg-background-secondary border-border">
											{[24, 25, 30, 50, 60].map((fps) => {
												// Over two minutes the encoder writes at most 30 fps.
												const overCap = fps > caps.maxFrameRate;
												return (
													<SelectItem
														key={fps}
														value={String(fps)}
														disabled={overCap}
														title={
															overCap
																? t("notAvailable", { reasons: caps.reasons.join("; ") })
																: undefined
														}
													>
														{overCap
															? t("video.fpsOptionCapped", { fps, max: caps.maxFrameRate })
															: t("video.fpsOption", { fps })}
													</SelectItem>
												);
											})}
										</SelectContent>
									</Select>
								</div>

								<div>
									<Label className="block text-1 font-medium text-text-secondary mb-2">
										{t("video.bitrateKbps")}
									</Label>
									<Input
										type="number"
										value={videoSettings.bitrate}
										onChange={(e) =>
											setVideoSettings({
												...videoSettings,
												bitrate: Number(e.target.value),
											})
										}
										className="bg-background-tertiary border-border text-text-primary"
										min={1000}
										max={150000}
										step={1000}
									/>
								</div>

								<div className="col-span-2">
									<Label className="block text-1 font-medium text-text-secondary mb-2">
										{t("video.quality")}
									</Label>
									<Slider
										value={[videoSettings.quality]}
										onValueChange={(value) =>
											setVideoSettings({ ...videoSettings, quality: value[0] })
										}
										min={50}
										max={100}
										step={1}
										className="w-full"
									/>
									<div className="flex justify-between text-10px text-text-muted mt-1">
										<span>{t("video.smaller")}</span>
										<span>{videoSettings.quality}%</span>
										<span>{t("video.better")}</span>
									</div>
								</div>

								<div className="col-span-2">
									<Label className="block text-1 font-medium text-text-secondary mb-2">
										{t("video.audioTrack")}
									</Label>
									<div className="grid grid-cols-3 gap-2">
										<Select
											value={uncompressedSound ? "wav" : "aac"}
											onValueChange={(value) =>
												setVideoSettings({
													...videoSettings,
													audioSettings: {
														...videoSettings.audioSettings,
														format: value as AudioExportSettings["format"],
													},
												})
											}
										>
											<SelectTrigger className="bg-background-tertiary border-border text-text-primary text-1">
												<SelectValue />
											</SelectTrigger>
											{/* What the engine writes in this format (sound-codec.ts). */}
											<SelectContent className="bg-background-secondary border-border">
												<SelectItem value="aac">
													{videoSettings.format === "webm" ? "Opus" : "AAC"}
												</SelectItem>
												{videoSettings.format === "mov" && (
													<SelectItem value="wav">{t("audio.wavUncompressed")}</SelectItem>
												)}
											</SelectContent>
										</Select>
										<Select
											value={String(videoSettings.audioSettings.sampleRate)}
											onValueChange={(value) =>
												setVideoSettings({
													...videoSettings,
													audioSettings: {
														...videoSettings.audioSettings,
														sampleRate: Number(
															value,
														) as AudioExportSettings["sampleRate"],
													},
												})
											}
										>
											<SelectTrigger className="bg-background-tertiary border-border text-text-primary text-1">
												<SelectValue />
											</SelectTrigger>
											<SelectContent className="bg-background-secondary border-border">
												<SelectItem value="44100">44.1 kHz</SelectItem>
												<SelectItem value="48000">48 kHz</SelectItem>
											</SelectContent>
										</Select>
										{uncompressedSound ? (
											<Select
												value={String(videoSettings.audioSettings.bitDepth)}
												onValueChange={(value) =>
													setVideoSettings({
														...videoSettings,
														audioSettings: {
															...videoSettings.audioSettings,
															bitDepth: Number(value) as AudioExportSettings["bitDepth"],
														},
													})
												}
											>
												<SelectTrigger className="bg-background-tertiary border-border text-text-primary text-1">
													<SelectValue />
												</SelectTrigger>
												<SelectContent className="bg-background-secondary border-border">
													<SelectItem value="16">16-bit</SelectItem>
													<SelectItem value="24">24-bit</SelectItem>
													<SelectItem value="32">{t("audio.bit32Float")}</SelectItem>
												</SelectContent>
											</Select>
										) : (
											<Select
												value={String(videoSettings.audioSettings.bitrate)}
												onValueChange={(value) =>
													setVideoSettings({
														...videoSettings,
														audioSettings: {
															...videoSettings.audioSettings,
															bitrate: Number(value),
														},
													})
												}
											>
												<SelectTrigger className="bg-background-tertiary border-border text-text-primary text-1">
													<SelectValue />
												</SelectTrigger>
												<SelectContent className="bg-background-secondary border-border">
													{[128, 192, 256, 320].map((kbps) => (
														<SelectItem key={kbps} value={String(kbps)}>
															{kbps} kbps
														</SelectItem>
													))}
												</SelectContent>
											</Select>
										)}
									</div>
								</div>

								<SourcesBlock
									scan={scan}
									prepare={prepareSources}
									onPrepareChange={setPrepareSources}
									boxReady={boxReady}
									where={upscaler?.where ?? null}
								/>

								<FastExportBlock
									enabled={fastExport}
									onEnabledChange={(next) => {
										setFastTouched(true);
										setFastAuto(false);
										setFastExport(next);
									}}
									plan={fastPlan}
									planning={fastPlanning}
									longSeconds={longSeconds}
									auto={fastAuto}
								/>

								<div className="col-span-2 border-t border-border pt-4">
									<div className="flex items-center justify-between mb-3">
										<div className="flex items-center gap-2">
											<Zap size={14} className="text-primary" />
											<Label
												htmlFor="upscaling-switch"
												className="text-1 font-medium text-text-secondary"
											>
												{t("video.perFrameEnhance")}
											</Label>
										</div>
										<Switch
											id="upscaling-switch"
											checked={videoSettings.upscaling?.enabled ?? false}
											onCheckedChange={(checked) =>
												setVideoSettings({
													...videoSettings,
													upscaling: {
														...videoSettings.upscaling!,
														enabled: checked,
													},
												})
											}
										/>
									</div>

									{videoSettings.upscaling?.enabled && (
										<div className="space-y-3 pl-6">
											<div>
												<Label className="block text-10px text-text-muted mb-1.5">
													{t("video.qualityMode")}
												</Label>
												<div className="flex gap-2">
													{(["fast", "balanced", "quality"] as const).map(
														(mode) => (
															<button
																key={mode}
																type="button"
																onClick={() =>
																	setVideoSettings({
																		...videoSettings,
																		upscaling: {
																			...videoSettings.upscaling!,
																			quality: mode as UpscaleQuality,
																		},
																	})
																}
																className={`flex-1 px-2 py-1.5 text-10px rounded border transition-colors ${
																	videoSettings.upscaling?.quality === mode
																		? "border-primary bg-primary/10 text-primary"
																		: "border-border text-text-secondary hover:border-primary/50"
																}`}
															>
																{t(`video.modes.${mode}`)}
															</button>
														),
													)}
												</div>
											</div>

											<div>
												<Label className="block text-10px text-text-muted mb-1.5">
													{t("video.sharpening")}
												</Label>
												<Slider
													value={[
														Math.round(
															(videoSettings.upscaling?.sharpening ?? 0.3) * 100,
														),
													]}
													onValueChange={(value) =>
														setVideoSettings({
															...videoSettings,
															upscaling: {
																...videoSettings.upscaling!,
																sharpening: value[0] / 100,
															},
														})
													}
													min={0}
													max={100}
													step={1}
													className="w-full"
												/>
											</div>

											<p className="text-10px text-text-muted">
												{t("video.enhanceNote")}
											</p>
										</div>
									)}
								</div>
							</div>
						)}
					</TabsContent>

					{/* ── Audio ── */}
					<TabsContent
						value="audio"
						className="flex-1 overflow-y-auto p-4 mt-0 min-h-ui-300"
					>
						<div className="grid grid-cols-2 gap-4">
							<div>
								<Label className="block text-1 font-medium text-text-secondary mb-2">
									{t("audio.format")}
								</Label>
								<Select
									value={audioSettings.format}
									onValueChange={(value) =>
										setAudioSettings({
											...audioSettings,
											format: value as AudioExportSettings["format"],
										})
									}
								>
									<SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary">
										<SelectValue />
									</SelectTrigger>
									<SelectContent className="bg-background-secondary border-border">
										<SelectItem value="wav">{t("audio.wavUncompressed")}</SelectItem>
										<SelectItem value="aac">AAC</SelectItem>
										<SelectItem value="mp3">MP3</SelectItem>
									</SelectContent>
								</Select>
							</div>

							<div>
								<Label className="block text-1 font-medium text-text-secondary mb-2">
									{t("audio.sampleRate")}
								</Label>
								<Select
									value={String(audioSettings.sampleRate)}
									onValueChange={(value) =>
										setAudioSettings({
											...audioSettings,
											sampleRate: Number(
												value,
											) as AudioExportSettings["sampleRate"],
										})
									}
								>
									<SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary">
										<SelectValue />
									</SelectTrigger>
									<SelectContent className="bg-background-secondary border-border">
										<SelectItem value="44100">44.1 kHz</SelectItem>
										<SelectItem value="48000">48 kHz</SelectItem>
										<SelectItem value="96000">96 kHz</SelectItem>
									</SelectContent>
								</Select>
							</div>

							{audioSettings.format === "wav" ? (
								<div>
									<Label className="block text-1 font-medium text-text-secondary mb-2">
										{t("audio.bitDepth")}
									</Label>
									<Select
										value={String(audioSettings.bitDepth)}
										onValueChange={(value) =>
											setAudioSettings({
												...audioSettings,
												bitDepth: Number(
													value,
												) as AudioExportSettings["bitDepth"],
											})
										}
									>
										<SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary">
											<SelectValue />
										</SelectTrigger>
										<SelectContent className="bg-background-secondary border-border">
											<SelectItem value="16">16-bit</SelectItem>
											<SelectItem value="24">24-bit</SelectItem>
											<SelectItem value="32">{t("audio.bit32Float")}</SelectItem>
										</SelectContent>
									</Select>
								</div>
							) : (
								<div>
									<Label className="block text-1 font-medium text-text-secondary mb-2">
										{t("audio.bitrate")}
									</Label>
									<Select
										value={String(audioSettings.bitrate)}
										onValueChange={(value) =>
											setAudioSettings({
												...audioSettings,
												bitrate: Number(value),
											})
										}
									>
										<SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary">
											<SelectValue />
										</SelectTrigger>
										<SelectContent className="bg-background-secondary border-border">
											{[128, 192, 256, 320].map((kbps) => (
												<SelectItem key={kbps} value={String(kbps)}>
													{kbps} kbps
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</div>
							)}

							<div>
								<Label className="block text-1 font-medium text-text-secondary mb-2">
									{t("audio.channels")}
								</Label>
								<Select
									value={String(audioSettings.channels)}
									onValueChange={(value) =>
										setAudioSettings({
											...audioSettings,
											channels: Number(
												value,
											) as AudioExportSettings["channels"],
										})
									}
								>
									<SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary">
										<SelectValue />
									</SelectTrigger>
									<SelectContent className="bg-background-secondary border-border">
										<SelectItem value="2">{t("audio.stereo")}</SelectItem>
										<SelectItem value="1">{t("audio.mono")}</SelectItem>
									</SelectContent>
								</Select>
							</div>

							<p className="col-span-2 text-10px text-text-muted">
								{t("audio.note")}
							</p>
						</div>
					</TabsContent>

					{/* ── Image (stills + animated GIF) ── */}
					<TabsContent
						value="image"
						className="flex-1 overflow-y-auto p-4 mt-0 min-h-ui-300"
					>
						<div className="grid grid-cols-2 gap-4">
							<div className="col-span-2">
								<Label className="block text-1 font-medium text-text-secondary mb-2">
									{t("image.format")}
								</Label>
								<div className="flex flex-wrap gap-2">
									{(
										[
											["png", "PNG"],
											["jpg", "JPEG"],
											["webp", "WebP"],
											["gif", t("image.animatedGif")],
										] as const
									).map(([value, label]) => (
										<button
											key={value}
											type="button"
											onClick={() => setImageFormat(value)}
											className={`px-3 py-1.5 text-1 rounded border transition-colors ${
												imageFormat === value
													? "border-primary bg-primary/10 text-primary"
													: "border-border text-text-secondary hover:border-primary/50"
											}`}
										>
											{value === "gif" ? (
												<span className="inline-flex items-center gap-1.5">
													<Film size={12} />
													{label}
												</span>
											) : (
												label
											)}
										</button>
									))}
								</div>
							</div>

							{isGif ? (
								<>
									<div>
										<Label className="block text-1 font-medium text-text-secondary mb-2">
											{t("image.startSeconds")}
										</Label>
										<div className="flex gap-2">
											<Input
												type="number"
												min={0}
												step={0.1}
												value={gifStart}
												onChange={(e) => setGifStart(Number(e.target.value))}
												className="bg-background-tertiary border-border text-text-primary"
											/>
											<Button
												variant="ghost"
												onClick={() => {
													setGifStart(playheadTime);
													setGifEnd(
														Math.min(
															playheadTime + 5,
															duration || playheadTime + 5,
														),
													);
												}}
											>
												{t("image.playhead")}
											</Button>
										</div>
									</div>

									<div>
										<Label className="block text-1 font-medium text-text-secondary mb-2">
											{t("image.endSeconds")}
										</Label>
										<Input
											type="number"
											min={0}
											step={0.1}
											value={gifEnd}
											onChange={(e) => setGifEnd(Number(e.target.value))}
											className="bg-background-tertiary border-border text-text-primary"
										/>
									</div>

									<div>
										<Label className="block text-1 font-medium text-text-secondary mb-2">
											{t("image.frameRate")}
										</Label>
										<Select
											value={String(gifFrameRate)}
											onValueChange={(value) => setGifFrameRate(Number(value))}
										>
											<SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary">
												<SelectValue />
											</SelectTrigger>
											<SelectContent className="bg-background-secondary border-border">
												{GIF_FRAME_RATE_OPTIONS.map((fps) => (
													<SelectItem key={fps} value={String(fps)}>
														{fps} fps
													</SelectItem>
												))}
											</SelectContent>
										</Select>
									</div>

									<div className="flex items-end justify-between pb-1">
										<Label
											htmlFor="gif-loop"
											className="text-1 font-medium text-text-secondary"
										>
											{t("image.loopForever")}
										</Label>
										<Switch
											id="gif-loop"
											checked={gifLoop}
											onCheckedChange={setGifLoop}
										/>
									</div>

									<p className="col-span-2 text-10px text-text-muted">
										{t("image.gifRange", {
											start: formatClock(gifRange.startTime),
											end: formatClock(gifRange.endTime),
											length: format.number(gifRange.endTime - gifRange.startTime, {
												minimumFractionDigits: 1,
												maximumFractionDigits: 1,
											}),
											max: MAX_GIF_DURATION_SECONDS,
										})}
										{gifLongEdge > GIF_SIZE_WARNING_LONG_EDGE && (
											<span className="text-yellow-11">
												{" "}
												{t("image.gifLarge", {
													px: gifLongEdge,
													limit: GIF_SIZE_WARNING_LONG_EDGE,
												})}
											</span>
										)}
									</p>
								</>
							) : (
								<>
									<div>
										<Label className="block text-1 font-medium text-text-secondary mb-2">
											{t("image.timeSeconds")}
										</Label>
										<div className="flex gap-2">
											<Input
												type="number"
												min={0}
												step={0.01}
												value={stillTime}
												onChange={(e) => setStillTime(Number(e.target.value))}
												className="bg-background-tertiary border-border text-text-primary"
											/>
											<Button
												variant="ghost"
												onClick={() => setStillTime(playheadTime)}
											>
												{t("image.playhead")}
											</Button>
										</div>
										<p className="text-10px text-text-muted mt-1">
											{t("image.playheadAt", { time: formatClock(playheadTime) })}
										</p>
									</div>

									{imageFormat !== "png" && (
										<div>
											<Label className="block text-1 font-medium text-text-secondary mb-2">
												{t("image.quality")}
											</Label>
											<Slider
												value={[imageQuality]}
												onValueChange={(value) => setImageQuality(value[0])}
												min={40}
												max={100}
												step={1}
												className="w-full"
											/>
											<div className="flex justify-between text-10px text-text-muted mt-1">
												<span>{t("image.smaller")}</span>
												<span>{imageQuality}%</span>
												<span>{t("image.better")}</span>
											</div>
										</div>
									)}
								</>
							)}

							<div className="col-span-2">
								<SizePicker
									size={size}
									onChange={setSize}
									projectWidth={projectWidth}
									projectHeight={projectHeight}
									even={isGif}
								/>
							</div>

							<SourcesBlock
								scan={scan}
								prepare={prepareSources}
								onPrepareChange={setPrepareSources}
								boxReady={boxReady}
								where={upscaler?.where ?? null}
							/>
						</div>
					</TabsContent>
				</Tabs>

				{/* Export always uploads, whatever the kind — the chips are not
				    video-only, and a still with no destination fails the same way. */}
				<div className="px-4 py-3 border-t border-border">
					<StorageDestinationChips heading={t("footer.uploadTo")} compact />
				</div>

				{deviceProfile && effectiveKind === "video" && (
					<div className="px-4 py-3 border-t border-border bg-background-tertiary/50">
						<div className="flex items-center justify-between">
							<button
								type="button"
								onClick={() => setShowDeviceInfo(!showDeviceInfo)}
								className="flex items-center gap-2 text-1 text-text-secondary hover:text-text-primary transition-colors"
							>
								<Cpu size={12} />
								<span>{formatDeviceSummary(deviceProfile)}</span>
								<Info size={10} className="text-text-muted" />
							</button>

							{timeEstimate && !fastOutput && (
								<div className="flex items-center gap-3">
									<div className="flex items-center gap-1.5 text-1">
										{timeEstimate.confidence === "measured" ? (
											<CheckCircle size={12} className="text-green-11" />
										) : (
											<Gauge size={12} className="text-yellow-11" />
										)}
										<span className="text-text-secondary">{t("footer.estTime")}</span>
										<span className="font-medium text-text-primary">
											{timeEstimate.formatted}
										</span>
									</div>

									{shouldRecommendBenchmark(deviceProfile) &&
										!isBenchmarking && (
											<button
												type="button"
												onClick={handleRunBenchmark}
												className="flex items-center gap-1 px-2 py-1 text-10px text-primary bg-primary/10 rounded hover:bg-primary/20 transition-colors"
											>
												<Zap size={10} />
												{t("footer.getAccurateEstimate")}
											</button>
										)}

									{isBenchmarking && benchmarkProgress && (
										<div className="flex items-center gap-2 text-10px text-text-muted">
											<div className="w-16 h-1 bg-background-tertiary rounded-full overflow-hidden">
												<div
													className="h-full bg-primary transition-all"
													style={{
														width: `${benchmarkProgress.progress * 100}%`,
													}}
												/>
											</div>
											<span>{t("footer.testing")}</span>
										</div>
									)}
								</div>
							)}
						</div>

						{showDeviceInfo && (
							<div className="mt-3 pt-3 border-t border-border/50 grid grid-cols-3 gap-4 text-10px">
								<div>
									<span className="text-text-muted">{t("footer.cpu")}</span>
									<p className="text-text-primary font-medium">
										{t("footer.cores", { count: deviceProfile.cpu.cores })}
									</p>
								</div>
								<div>
									<span className="text-text-muted">{t("footer.gpu")}</span>
									<p
										className="text-text-primary font-medium truncate"
										title={deviceProfile.gpu.renderer}
									>
										{deviceProfile.gpu.renderer !== "Unknown"
											? deviceProfile.gpu.renderer
													.replace(/ANGLE \(|, .*\)/g, "")
													.replace(/Direct3D11.*$/g, "")
													.trim()
											: t("footer.unknown")}
									</p>
									<p className="text-9px text-text-muted">
										{deviceProfile.gpu.hasHardwareEncoding
											? t("footer.hwEncode")
											: t("footer.softwareOnly")}
									</p>
								</div>
								<div>
									<span className="text-text-muted">{t("footer.codecs")}</span>
									<div className="flex gap-1 flex-wrap">
										{codecRecommendations.slice(0, 3).map((rec) => (
											<span
												key={rec.codec}
												className={`px-1 py-0.5 rounded text-9px ${
													rec.speedRating === "fast"
														? "bg-green-9/20 text-green-11"
														: rec.speedRating === "medium"
															? "bg-yellow-9/20 text-yellow-11"
															: "bg-red-9/20 text-red-11"
												}`}
											>
												{rec.codec.toUpperCase()}
											</span>
										))}
									</div>
								</div>
							</div>
						)}
					</div>
				)}

				{effectiveKind === "video" && canExport && fastOutput && (
					// A fast export writes the footage's own format, whatever is
					// chosen above.
					<div
						data-export-plan
						className="px-4 py-2 border-t border-border text-11px leading-relaxed text-text-muted"
					>
						{t("fast.exportsAt", {
							size: formatVideoSize(fastOutput),
							codec: CODEC_LABELS[fastOutput.codec],
							format: videoSettings.format.toUpperCase(),
							duration: formatClock(duration),
						})}
					</div>
				)}
				{effectiveKind === "video" && canExport && !fastOutput && (
					// What the file will be, for whatever is selected: a chip, a
					// custom size or a preset. Amber, with the reason, when the
					// encoder will not write what was chosen.
					<div
						data-export-plan
						className={`px-4 py-2 border-t border-border text-11px leading-relaxed ${
							videoPlan.changed ? "text-amber-11" : "text-text-muted"
						}`}
					>
						<div>
							{duration > 0
								? t("footer.exportsAtWithDuration", {
										size: formatVideoSize(videoPlan),
										codec: CODEC_LABELS[videoPlan.codec],
										format: videoPlan.format.toUpperCase(),
										duration: formatClock(duration),
									})
								: t("footer.exportsAt", {
										size: formatVideoSize(videoPlan),
										codec: CODEC_LABELS[videoPlan.codec],
										format: videoPlan.format.toUpperCase(),
									})}
						</div>
						{videoPlan.changed && (
							<div>
								{videoPlan.prores
									? t("footer.youChoseProres", { size: formatVideoSize(videoRequest) })
									: t("footer.youChose", { size: formatVideoSize(videoRequest) })}{" "}
								{videoPlan.reasons.map(sentence).join(" ")}
							</div>
						)}
					</div>
				)}
				<div className="flex items-center justify-between p-4 border-t border-border bg-background-tertiary">
					<div className="flex items-center gap-4 text-1 text-text-muted">
						{effectiveKind === "video" && duration > 0 && (
							<>
								<div className="flex items-center gap-1">
									<Clock size={12} />
									{formatClock(duration)}
								</div>
								<div className="flex items-center gap-1">
									<HardDrive size={12} />~
									{formatFileSize(
										// A fast export is as large as the footage it copies.
										// Otherwise the engine's bitrate for what it writes: ProRes
										// as 25 Mbps H.264 at any size, any other capped rate
										// fitted to the pixels written (bitrateForCappedExport).
										fastOutput && fastPlan?.ok && fastPlan.bitrate
											? fastPlan.bitrate / 1000
											: videoPlan.prores
											? 25000
											: bitrateForCappedExport(
													videoRequest.bitrate || 8000,
													videoRequest,
													videoPlan,
												),
										duration,
									)}
								</div>
							</>
						)}
						{effectiveKind !== "audio" && (
							<span>
								{effectiveKind === "video"
									? fastOutput
										? formatDimensions(fastOutput.width, fastOutput.height)
										: formatDimensions(videoPlan.width, videoPlan.height)
									: formatDimensions(resolved.width, resolved.height)}
							</span>
						)}
						{wantsPrepare && scan && !fastOutput && (
							<span className="text-primary">
								{t("footer.willUpscale", { count: scan.needs.length })}
							</span>
						)}
					</div>
					<div className="flex items-center gap-2">
						{onRunLater && effectiveKind === "video" ? (
							<RunLater
								label={!getEditorHost().compute.cloud ? t("footer.exportLater") : t("footer.renderLater")}
								guest
								disabled={!canExport}
								{...(!getEditorHost().compute.cloud ? {} : { tool: "template_render_video", defaultRunOn: "cloud" as const })}
								schedule={(at, runOn) => onRunLater(videoSettingsForExport(), at, runOn)}
							/>
						) : null}
						<Button variant="ghost" onClick={onClose}>
							{t("footer.cancel")}
						</Button>
						<Button onClick={handleExport} disabled={!canExport}>
							<Play size={16} />
							{t("footer.startExport")}
						</Button>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
};

export default ExportDialog;
