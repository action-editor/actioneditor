import {
	addMp4AudioEditList,
	createExportOutputFile,
	clampToEncodeCeiling,
	type DeviceProfile,
	type EncodeCeiling,
	type ExportOutputInfo,
	type ExportProgress,
	type ExportResult,
	estimateExportTime,
	findSourcesNeedingUpscale,
	frameRatesDiffer,
	getDeviceProfile,
	getEncodeCeiling,
	getExportEngine,
	graphicsEngine,
	missingClipKinds,
	planVideoExportCap,
	stepWithStallWatchdog,
	type TimeEstimate,
	type VideoExportSettings,
} from "@actioneditor/core";
import { desktopH264Ready } from "@actioneditor/core/export/desktop-h264";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { type LinkedSpace, workPlan } from "@/lib/node-link/browser-spaces";
import type { RunStep } from "@/lib/node-link/router";
import { scheduleToolCallLater } from "./RunLater";
import { addLocalScheduled, LocalScheduledWait, registerLocalScheduledRunner } from "../services/local-scheduled-work";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@actioneditor/ui";
import {
	ArrowUpCircle,
	Check,
	ChevronDown,
	Command,
	Database,
	Diamond,
	FileUp,
	PanelRight,
	DollarSign,
	FileCode,
	FileVideo,
	HelpCircle,
	History,
	Image as ImageIcon,
	KeyRound,
	Loader2,
	Menu,
	Moon,
	MoreHorizontal,
	Music,
	Play,
	Save,
	Search,
	Settings,
	Share2,
	SlidersHorizontal,
	Sparkles,
	Sun,
	TrendingUp,
	X,
	Zap,
} from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { UpgradeModal } from "@/components/upgrade-modal";
import { reportDeviceActivity } from "@/lib/device/activity";
import { plansOnSale } from "@/lib/plan/tiers";
import { useRouter } from "../hooks/use-router";
import { AnalyticsEvents, useAnalytics } from "../hooks/useAnalytics";
import { useGenerateImageStore } from "../stores/generate-image-store";
import { useGenerateVideoStore } from "../stores/generate-video-store";
import { useInspirationStore } from "../stores/inspiration-store";
import { useMergeDataStore } from "../stores/merge-data-store";
import { toast } from "../stores/notification-store";
import { useProductLabStore } from "../stores/product-lab-store";
import { getEditorHost, getExternalHost } from "@/packages/editor-host";
import { offerCloudToGuest } from "@/lib/browser-ai/device-refused";
import { saveBlobToComputer } from "../services/save-to-computer";
import {
	cloudDestinations,
	localDestinationEnabled,
	useProjectMediaStore,
} from "../stores/project-media-store";
import { useProjectStore } from "../stores/project-store";
import { withEngineProjectState } from "../stores/engine-project-state";
import { useSettingsStore } from "../stores/settings-store";
import { useThemeStore } from "../stores/theme-store";
import { ThemeMenuButtons, ThemeMenuItems } from "./ThemeMenu";
import { useTimelineStore } from "../stores/timeline-store";
import { useUIStore } from "../stores/ui-store";
import { isBuiltinPanelHidden } from "./builtin-parts";
import { phoneMenuRows } from "./panel-registry";
import { useHiddenParts, usePanelTitle, useSidePanels } from "./use-builtin-parts";
import { useVoicesStore } from "../stores/voices-store";
import { agentBridgeEnabled } from "@/sites";
import { AccessHubPanel } from "./AccessHubPanel";
import { DesktopAgentLink } from "./LocalAgentSection";
import { AgentPairingAsk } from "@/components/guest-editor/agent-connect";
import {
	ExportCompleteModal,
	type ExportedVideoSummary,
} from "./ExportCompleteModal";
import { ExportDialog } from "./ExportDialog";
import { AccountDataDialog, type AccountDataMode } from "./AccountDataDialog";
import { EXPORT_DIALOG_EVENT } from "./export-request";
import {
	type ExportKind,
	type ExportRequest,
	exportRequestActivity,
	exportRequestExtension,
} from "./export-request";
import { GenerateHubPanel } from "./GenerateHubPanel";
import { useProviderPanelStore } from "./providers/provider-panel-store";
import { InspirationPanel } from "./InspirationPanel";
import { MonetizationPanel } from "./MonetizationPanel";
import {
	getOpenTemplateLineage,
	isOpenTemplateFork,
} from "./open-template-lineage";
import { ProjectSwitcher } from "./ProjectSwitcher";
import { SocialAccountsPanel } from "./SocialAccountsPanel";
import { StorageDestinationChips } from "./StorageDestinationChips";
import { SettingsDialog } from "./settings/SettingsDialog";
import { ToolbarNav, type ToolbarNavItem } from "./ToolbarNav";
import { resetEditorTour, startEditorTour } from "./tour/editor-tour";
import { resetMoGraphTour, startMoGraphTour } from "./tour/mograph-tour";
import { adoptPolledJobId } from "@/lib/job/poll";

/** The toolbar's messages, handed to the helpers below that run outside a component. */
type ToolbarT = ReturnType<typeof useTranslations<"toolbar">>;

interface ExportState {
	isExporting: boolean;
	progress: number;
	phase: string;
	error: string | null;
	complete: boolean;
}

import type { LayoutMode } from "../hooks/useResponsiveLayout";
import { useCondenseLevel } from "../hooks/useCondenseLevel";

interface ToolbarProps {
	layoutMode?: LayoutMode;
	onToggleInspector?: () => void;
	/** Open a panel in extremely-narrow single-panel (mobile) mode. */
	onOpenMobilePanel?: (panel: string) => void;
	activePipelineId?: string | null;
	pipelines?: Array<{ id: string; name: string }>;
	/** After a render is queued into To Review, refresh the Publish rail. */
	onExportQueued?: (pipelineId: string) => void;
	/** Jump to Publish → To Review for that pipeline. */
	onOpenPublish?: (pipelineId: string) => void;
	/**
	 * Hand an export this device's encoder cannot write to a render machine.
	 * Resolves to the queued job, or null when nothing could take it — in which
	 * case we say so rather than quietly writing a smaller file.
	 */
	onEnqueueBackendExport?: (request: {
		templateId: string;
		width: number;
		height: number;
		format: string;
		codec: string;
	}) => Promise<{ jobId: string } | { videoUrl: string } | null>;
}

/** Matches the cadence the source-upscale poller uses for the same job rows. */
const RENDER_POLL_INTERVAL_MS = 2500;

/**
 * What the complete modal says about a finished video: the file's own size,
 * rate and length (read back from it, else what the encoder reported), what
 * was chosen, and why they differ.
 */
async function summarizeExportedVideo(
	blob: Blob,
	requested: { width: number; height: number; frameRate: number },
	reported: {
		width?: number;
		height?: number;
		frameRate?: number | null;
		durationSec?: number | null;
	} | null,
	reasons: string[],
): Promise<ExportedVideoSummary> {
	const { probeWrittenVideo } = await import("@/lib/render/probe");
	const read = await probeWrittenVideo(blob);
	return {
		width: read?.width ?? reported?.width ?? requested.width,
		height: read?.height ?? reported?.height ?? requested.height,
		frameRate: read?.frameRate ?? reported?.frameRate ?? null,
		durationSec: read?.durationSec ?? reported?.durationSec ?? null,
		requested,
		reasons,
	};
}

/**
 * Wait for an offloaded render and return the finished video's URL, with the
 * job's whole result: its size, rate and cap fields describe the file.
 *
 * Polls the job row directly rather than leaning on `AutomationStatusBar`: the
 * GHL editor mirror never mounts that bar, so an export with no progress of its
 * own would look like it had silently died.
 */
async function pollBackendRender(
	jobId: string,
	signal: AbortSignal,
	onProgress: (phase: string, progress: number) => void,
	t: ToolbarT,
): Promise<{ url: string; result: Record<string, unknown> }> {
	const abort = () => {
		const err = new Error("Export cancelled");
		err.name = "AbortError";
		return err;
	};

	let pollId = jobId;
	for (;;) {
		if (signal.aborted) throw abort();
		await new Promise((resolve) =>
			setTimeout(resolve, RENDER_POLL_INTERVAL_MS),
		);
		if (signal.aborted) throw abort();

		const res = await fetch(`/api/mcp/jobs/${encodeURIComponent(pollId)}`, {
			credentials: "include",
		});
		// A blip while the render continues is not a failure — the job row is the
		// source of truth and it is still there.
		if (!res.ok) continue;
		const snap = (await res.json()) as Record<string, unknown>;
		// The server may follow a retry and name the job it is reporting.
		pollId = adoptPolledJobId(pollId, snap);

		if (snap.failed === true) {
			throw new Error(String(snap.error ?? t("exportRun.renderFailed")));
		}
		if (snap.done === true) {
			const result = (snap.result ?? {}) as Record<string, unknown>;
			const url =
				typeof result.videoUrl === "string" && result.videoUrl
					? result.videoUrl
					: typeof snap.url === "string"
						? snap.url
						: "";
			if (!url) throw new Error(t("exportRun.renderNoFile"));
			return { url, result };
		}
		onProgress(
			typeof snap.message === "string" && snap.message
				? snap.message
				: t("exportRun.renderingRemote"),
			typeof snap.progress === "number" ? snap.progress : 0,
		);
	}
}

/**
 * The Action Editor logo, top-left on every surface. The PNG is dark text on
 * transparent, so it sits on a light pill that reads on the dark toolbar.
 * Compact and mobile show just the mark.
 */
const BrandMark: React.FC<{ compact?: boolean }> = ({ compact = false }) => (
	<span
		data-brand-mark={compact ? "mark" : "logo"}
		title="Action Editor"
		className="shrink-0 flex items-center px-1.5 py-1 h-7"
	>
		{compact ? (
			<img src="/action-editor-mark.png" alt="Action Editor" className="h-5 w-auto" />
		) : (
			<>
				{/* The logo's lettering is black; the dark theme gets a copy with it white. */}
				<img src="/action-editor-logo.png" alt="Action Editor" className="h-5 w-auto dark:hidden" />
				<img src="/action-editor-logo-dark.png" alt="" className="h-5 w-auto hidden dark:block" />
			</>
		)}
	</span>
);

/**
 * Save a finished export to this computer. The export ends long after the
 * click that started it, so no save dialog can open here; the browser's
 * download does it, and the complete modal's button offers the dialog.
 */
function downloadBlob(blob: Blob, filename: string): void {
	void saveBlobToComputer(blob, filename);
}

/** No WebCodecs VideoEncoder here, or none of its codecs writes even the smallest size. */
type ExportStep = RunStep & { space?: LinkedSpace };

/**
 * Where a video export runs: the person's own order (AI Models → Where work
 * runs → Video export, lib/node-link/router.ts), with the places that cannot
 * take it left out. Tried just in time: the first step runs, the next one only
 * when it fails. A signed-in page's project is kept on the account, not in this
 * browser, so its Spaces are left out (services/space-render.ts sends a
 * project this browser keeps).
 */
function exportPlan(deviceCan: boolean): ExportStep[] {
	const cloud = getEditorHost().compute.cloud;
	if (typeof window === "undefined") return deviceCan ? [{ place: "device" }] : cloud ? [{ place: "cloud" }] : [];
	return workPlan("export", { deviceCan, cloud }).filter((step) => step.place !== "space" || !cloud);
}

/** runBackendExport's answer when every Space failed and this device is next in the order. */
const RUN_HERE_NEXT = "run-here-next" as const;

function noVideoEncoderHere(ceiling: EncodeCeiling | null): boolean {
	if (typeof window === "undefined") return false;
	// Inside the desktop app its own FFmpeg encodes what the browser cannot.
	if (desktopH264Ready()) return false;
	return typeof VideoEncoder === "undefined" || (ceiling?.measured === true && ceiling.maxShortSide <= 0);
}

/**
 * Starting an export saves the template open in the editor (the owner's rule,
 * 2026-11-19: a render is of the up-to-date template, and the edit history
 * makes a save undoable). Not awaited: the export renders what is on screen
 * either way, so a save that fails, or meets a newer version (the conflict
 * banner says so), neither holds it up nor fails it. Only this account's own
 * template: the save would clone a built-in or shared one and open the copy,
 * and a guest's copy is kept locally as the editor always does. Not with a
 * Merge Data row previewed: that save is refused, and the row is what exports.
 * Not when nothing is unsaved: a save always writes the row, a new version.
 */
async function saveWhenExportStarts(t: ToolbarT): Promise<void> {
	const w = window as unknown as {
		__mediaEditorHostSave?: (arg?: { attach?: boolean }) => Promise<void>;
		__mediaEditorCanTagCurrent?: boolean;
	};
	const hostSave = w.__mediaEditorHostSave;
	if (w.__mediaEditorCanTagCurrent !== true || typeof hostSave !== "function") return;
	try {
		const { isRowPreviewActive } = await import("./generate/row-preview");
		if (isRowPreviewActive() && !isOpenTemplateFork()) return;
		const { autoSaveManager } = await import("../services/auto-save");
		if (autoSaveManager.hasUnsavedProjectChanges() === false) return;
		// Saving to export is not filing the template under a pipeline.
		await hostSave({ attach: false });
	} catch (err) {
		// The banner above the editor already asks which copy to keep.
		if ((err as { name?: unknown } | null)?.name === "TemplateConflictError") return;
		toast.warning(t("exportRun.exportingUnsaved"), err instanceof Error ? err.message : String(err));
	}
}

export const Toolbar: React.FC<ToolbarProps> = ({
	layoutMode = "standard",
	onToggleInspector,
	onOpenMobilePanel,
	activePipelineId = null,
	pipelines = [],
	onExportQueued,
	onOpenPublish,
	onEnqueueBackendExport,
}) => {
	const t = useTranslations("toolbar");
	const tm = useTranslations("exportMenu.menu");
	const tDialogs = useTranslations("editorDialogs.scheduledWork");
	const isMobile = layoutMode === "mobile";
	const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
	// Escape closes the mobile drawer, the keyboard twin of a tap on its backdrop.
	useEffect(() => {
		if (!mobileMenuOpen) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setMobileMenuOpen(false);
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [mobileMenuOpen]);
	/** What a browser with no video encoder can still export. */
	const noVideoEncoderLine = t("exportRun.noVideoEncoder");
	// The header condenses by its own width, which depends on the open panels
	// and the project name as much as on the window: 1 moves the utility icons
	// into "…", 2 tightens Save/logo/spacing, 3 drops the nav labels, 4 moves the
	// nav itself into "…". The labels go last: they stay whenever the header has
	// room for them, whatever the window width.
	const headerRef = useRef<HTMLDivElement | null>(null);
	const headerLevel = useCondenseLevel(headerRef, 4);
	const utilsInMenu = layoutMode !== "standard" || headerLevel >= 1;
	const headerTight = layoutMode === "compact" || headerLevel >= 2;
	const navIconOnly = headerLevel >= 3;
	const navInMenu = headerLevel >= 4;
	const { project } = useProjectStore();
	// A plugin can hide a built-in panel; its toggle goes with it. The gate is
	// `isBuiltinPanelHidden` (./builtin-parts.ts): a toggle added for another
	// panel asks it the same way, by the panel's id in BUILTIN_SIDE_PANELS.
	const hiddenParts = useHiddenParts();
	// The phone menu's panel rows come from the registry (./panel-registry.ts,
	// `phoneMenuRows`): a panel registered, hidden or replaced changes them.
	useSidePanels();
	const panelTitle = usePanelTitle();
	/** One group's rows, in the shape the menu's own rows have. */
	const phonePanelRows = (group: "panels" | "settings") =>
		phoneMenuRows(group, hiddenParts).map((panel) => ({
			panelId: panel.id,
			label: panelTitle(panel, true),
			icon: panel.phone?.icon ?? PanelRight,
			onClick: () => onOpenMobilePanel?.(panel.id),
			tour: panel.phone?.tour,
		}));
	const keyframesHidden = isBuiltinPanelHidden("keyframes", hiddenParts);
	const mixerHidden = isBuiltinPanelHidden("audioMixer", hiddenParts);
	const historyHidden = isBuiltinPanelHidden("history", hiddenParts);
	const {
		openModal,
		setExportState: setGlobalExportState,
		keyframeEditorOpen,
		toggleKeyframeEditor,
		panels,
		togglePanel,
		isHistoryOpen,
		setHistoryOpen,
		entitled,
		currentProductId,
		upgradeOpen,
		openUpgrade,
		closeUpgrade,
	} = useUIStore();
	const themeMode = useThemeStore((s) => s.mode);
	const { navigate } = useRouter();
	const { openSettings } = useSettingsStore();
	const [isExportOpen, setIsExportOpen] = useState(false);
	/** Export → Account Data… and the Import button share one window. */
	const [accountDataMode, setAccountDataMode] = useState<AccountDataMode | null>(null);
	const [isExportDialogOpen, setIsExportDialogOpen] = useState(false);
	const playheadPosition = useTimelineStore((s) => s.playheadPosition);
	const [completeExport, setCompleteExport] = useState<{
		blob: Blob;
		filename: string;
		/** Empty when the export went nowhere but this computer. */
		url: string;
		savedLocally: boolean;
		/** Opened from a WordPress site: whether the file reached its Media Library. */
		savedToWp?: boolean;
		/** Video exports: the file's size, rate and length beside what was chosen. */
		written?: ExportedVideoSummary;
	} | null>(null);
	/** Which kind the dialog opens on, so Image… lands on the Image tab. */
	const [exportDialogKind, setExportDialogKind] = useState<ExportKind>("video");
	/**
	 * What the Devices panel is told we are doing. A still is not "Rendering a
	 * video", and a job that claims to be one reads as stuck.
	 */
	const [exportActivity, setExportActivity] = useState<string | null>(null);
	/** Aborts in-flight Real-ESRGAN prepare jobs when the user cancels. */
	const prepareAbortRef = useRef<AbortController | null>(null);
	/** Stops the poll loop, and names the job to cancel, for an offloaded render. */
	const backendRenderAbortRef = useRef<AbortController | null>(null);
	const backendRenderJobRef = useRef<string | null>(null);
	const [isSaving, setIsSaving] = useState(false);
	const [saveSuccess, setSaveSuccess] = useState(false);
	const loadedRowId = useMergeDataStore((s) => s.loadedRowId);
	const previewingMaster = Boolean(loadedRowId) && !isOpenTemplateFork();
	const [isSocialOpen, setIsSocialOpen] = useState(false);
	const [isMonetizationOpen, setIsMonetizationOpen] = useState(false);
	const [isAccessOpen, setIsAccessOpen] = useState(false);
	// Set when the AI accounts panel sends a person to the Keys window to connect a key.
	const [accessTab, setAccessTab] = useState<"ai-accounts" | undefined>(undefined);
	const keysAsk = useProviderPanelStore((s) => s.keysAsk);
	const seenKeysAsk = useRef(keysAsk);
	useEffect(() => {
		// Only a new ask opens the window: a toolbar that mounts again does not replay an old one.
		if (keysAsk === seenKeysAsk.current) return;
		seenKeysAsk.current = keysAsk;
		setIsSocialOpen(false);
		setIsMonetizationOpen(false);
		setAccessTab("ai-accounts");
		setIsAccessOpen(true);
	}, [keysAsk]);
	const openInspiration = useInspirationStore((s) => s.open);
	const openGenerateImage = useGenerateImageStore((s) => s.open);
	const closeGenerateImage = useGenerateImageStore((s) => s.close);
	const closeGenerateVideo = useGenerateVideoStore((s) => s.close);
	const closeVoices = useVoicesStore((s) => s.close);
	const closeProductLab = useProductLabStore((s) => s.close);

	const closeGenerateHub = useCallback(() => {
		closeGenerateImage();
		closeGenerateVideo();
		closeVoices();
		closeProductLab();
		useProviderPanelStore.getState().close();
	}, [closeGenerateImage, closeGenerateVideo, closeVoices, closeProductLab]);

	const closeOtherToolbarDialogs = useCallback(() => {
		setIsSocialOpen(false);
		setIsMonetizationOpen(false);
		setIsAccessOpen(false);
		closeGenerateHub();
	}, [closeGenerateHub]);

	const openGenerate = useCallback(() => {
		closeGenerateVideo();
		closeVoices();
		closeProductLab();
		openGenerateImage();
	}, [closeGenerateVideo, closeVoices, closeProductLab, openGenerateImage]);

	const toolbarNav = [
		{
			label: t("nav.research"),
			title: t("nav.research"),
			icon: TrendingUp,
			onClick: () => openInspiration(),
			tour: "toolbar-inspiration",
		},
		{
			label: t("nav.monetization"),
			title: t("nav.monetization"),
			icon: DollarSign,
			onClick: () => {
				closeGenerateHub();
				setIsSocialOpen(false);
				setIsAccessOpen(false);
				setIsMonetizationOpen(true);
			},
			tour: "toolbar-campaigns",
		},
		{
			label: t("nav.generate"),
			title: t("nav.generate"),
			icon: Sparkles,
			onClick: () => {
				setIsSocialOpen(false);
				setIsMonetizationOpen(false);
				setIsAccessOpen(false);
				openGenerate();
			},
			tour: "toolbar-generate",
		},
		{
			label: t("nav.socialAccounts"),
			title: t("nav.socialAccounts"),
			icon: Share2,
			onClick: () => {
				closeGenerateHub();
				setIsMonetizationOpen(false);
				setIsAccessOpen(false);
				setIsSocialOpen(true);
			},
			tour: "toolbar-social",
		},
		{
			label: t("nav.apiKeys"),
			title: t("nav.apiKeys"),
			icon: KeyRound,
			onClick: () => {
				closeGenerateHub();
				setIsSocialOpen(false);
				setIsMonetizationOpen(false);
				setAccessTab(undefined);
				setIsAccessOpen(true);
			},
			tour: "toolbar-api-keys",
		},
		// In the Claude artifact Claude is the AI and there is no account: no keys or MCP access to set up.
	].filter((item) => !(item.tour === "toolbar-api-keys" && isClaudeArtifact())) satisfies ToolbarNavItem[];

	const { track } = useAnalytics();

	const handleStartTour = useCallback(() => {
		resetEditorTour();
		startEditorTour();
	}, []);

	const handleStartMoGraphTour = useCallback(() => {
		resetMoGraphTour();
		startMoGraphTour();
	}, []);

	useEffect(() => {
		if (typeof window === "undefined") return;
		const params = new URLSearchParams(window.location.search);
		if (params.get("inspiration") === "1") {
			openInspiration({ libraryId: params.get("libraryId") });
		}
	}, [openInspiration]);

	const [exportState, setExportState] = useState<ExportState>({
		isExporting: false,
		progress: 0,
		phase: "",
		error: null,
		complete: false,
	});
	const [deviceProfile, setDeviceProfile] = useState<DeviceProfile | null>(
		null,
	);
	const [ceiling, setCeiling] = useState<EncodeCeiling | null>(null);
	const [exportEstimates, setExportEstimates] = useState<
		Map<string, TimeEstimate>
	>(new Map());

	useEffect(() => {
		setGlobalExportState({
			isExporting: exportState.isExporting,
			progress: exportState.progress,
			phase: exportState.phase,
		});
	}, [
		exportState.isExporting,
		exportState.progress,
		exportState.phase,
		setGlobalExportState,
	]);

	// Report render activity for the Devices panel (push-on-change) while an
	// export is running, and clear it when it finishes, errors, or the editor
	// unmounts.
	useEffect(() => {
		const busy =
			exportState.isExporting && !exportState.complete && !exportState.error;
		reportDeviceActivity(busy ? (exportActivity ?? "Rendering a video") : null);
	}, [
		exportState.isExporting,
		exportState.complete,
		exportState.error,
		exportActivity,
	]);

	useEffect(() => () => reportDeviceActivity(null), []);

	useEffect(() => {
		if (isExportOpen && !deviceProfile) {
			getDeviceProfile().then(setDeviceProfile);
		}
	}, [isExportOpen, deviceProfile]);

	useEffect(() => {
		if (!isExportOpen) return;
		void getEncodeCeiling(project.settings.width, project.settings.height).then(
			setCeiling,
		);
	}, [isExportOpen, project.settings.width, project.settings.height]);

	/**
	 * What the one-click shortcut will really write: the project canvas, held
	 * down to the largest frame this machine's encoder can produce. The row used
	 * to advertise the canvas unconditionally, so a 4K project promised 4K and
	 * received whatever the engine could quietly rescale to.
	 */
	const oneClickDims = clampToEncodeCeiling(
		project.settings.width,
		project.settings.height,
		ceiling,
	);
	/**
	 * The length the export engine will encode: background layers and 1h
	 * sentinel clips do not count. It decides the two-minute encoder ceiling,
	 * so the dialog and the row below measure it the engine's way.
	 */
	const exportDurationSec = useMemo(
		() => getExportEngine().estimateExportDuration(project),
		[project],
	);
	/** The one-click size after the encoder ceiling too (1080p30 past two minutes). */
	const oneClickWritten = planVideoExportCap({
		width: oneClickDims.width,
		height: oneClickDims.height,
		frameRate: project.settings.frameRate || 30,
		codec: "h264",
		durationSec: exportDurationSec,
	});

	useEffect(() => {
		if (!deviceProfile || !project.timeline?.duration) {
			return;
		}

		const duration = project.timeline.duration;
		const estimates = new Map<string, TimeEstimate>();

		// Only the MP4 shortcut shows an estimate in the dropdown now — the other
		// presets it used to cover are picked in the dialog, which estimates from
		// the size the user actually chose.
		estimates.set(
			"mp4",
			estimateExportTime(deviceProfile, {
				width: oneClickWritten.width,
				height: oneClickWritten.height,
				frameRate: 30,
				duration,
				codec: "h264",
			}),
		);

		setExportEstimates(estimates);
	}, [
		deviceProfile,
		project.timeline?.duration,
		oneClickWritten.width,
		oneClickWritten.height,
	]);

	const handleSearch = useCallback(() => {
		openModal("search");
	}, [openModal]);

	const uploadExportToDestinations = useCallback(
		async (blob: Blob, filename: string): Promise<string | null> => {
			const enabledDests = cloudDestinations(
				useProjectMediaStore.getState().storageDestinations,
			);
			if (enabledDests.length === 0) return null;

			setExportState((prev) => ({
				...prev,
				phase: t("exportRun.uploading"),
			}));

			try {
				const folderId = useProjectMediaStore.getState().currentFolderId;
				const { uploadAndPersistRecording } = await import(
					"../services/recording-persist"
				);
				const url = await uploadAndPersistRecording({
					blob,
					filename,
					contentType: blob.type || "video/mp4",
					storageDestinations: enabledDests,
					folderId,
					made: true,
					// The host's open template (set on the first load too, which the
					// lineage is not), else the lineage's.
					exportOfTemplate:
						useMergeDataStore.getState().templateId ??
						getOpenTemplateLineage().templateId ??
						null,
				});
				useProjectMediaStore.getState().fetchProjectMedia();
				return url;
			} catch (err) {
				console.warn("[Toolbar] Export upload to destinations failed:", err);
				return null;
			}
		},
		[t],
	);

	const finishCloudExport = useCallback(
		async (blob: Blob, filename: string, written?: ExportedVideoSummary) => {
			const destinations = useProjectMediaStore.getState().storageDestinations;
			const cloud = cloudDestinations(destinations);
			const local = localDestinationEnabled(destinations);
			// Opened from an external host that keeps exports (a WordPress site's Media
			// Library): the export belongs there. A failed save is not a failed export:
			// the modal offers it again.
			const saveToHost = getExternalHost()?.saveExport;
			if (saveToHost) {
				let saved = false;
				try {
					await saveToHost(blob, filename, (sent, total) =>
						setExportState((prev) => ({
							...prev,
							phase: t("exportRun.savingToWp", { percent: Math.round((sent / total) * 100) }),
						})),
					);
					saved = true;
				} catch (err) {
					console.warn("[Toolbar] Could not save the export to WordPress:", err);
				}
				setCompleteExport({ blob, filename, url: "", savedLocally: false, savedToWp: saved, written });
				setExportState({ isExporting: false, progress: 0, phase: "", error: null, complete: false });
				return;
			}
			const url = cloud.length > 0 ? await uploadExportToDestinations(blob, filename) : null;
			if (cloud.length > 0 && !url) {
				throw new Error(t("exportRun.uploadFailed"));
			}
			// This computer: the finished file is downloaded as soon as it is ready.
			if (local) downloadBlob(blob, filename);
			setCompleteExport({ blob, filename, url: url ?? "", savedLocally: local, written });
			setExportState({
				isExporting: false,
				progress: 0,
				phase: "",
				error: null,
				complete: false,
			});
		},
		[uploadExportToDestinations, t],
	);

	const runExport = useCallback(
		async (
			videoSettings: Partial<VideoExportSettings>,
			_ext: string,
			writableStream: FileSystemWritableFileStream,
		): Promise<ExportOutputInfo | undefined> => {
			const engine = getExportEngine();
			await engine.initialize();

			// Track per-frame video decode health so a silently dead decoder (black
			// frames, no stall/throw) is caught below instead of saving black video.
			// Mirrors the guard in lib/editor/automation.ts for the automated path.
			engine.beginExportDecodeTracking?.();

			const generator = engine.exportVideo(
				// A fast export reads the project to decide what each frame is
				// made of, so it is given what the engines hold too.
				videoSettings.copyJoin && videoSettings.copyJoin !== "off"
					? withEngineProjectState(project)
					: project,
				videoSettings,
				writableStream,
			);
			let finalResult: ExportResult | undefined;
			let lastPhase = "preparing";
			let lastFrame = 0;

			try {
				while (true) {
					// Without this the UI sits on "rendering..." forever when a step
					// never settles, with no way out but a page reload.
					const { value, done } = await stepWithStallWatchdog(
						generator,
						() => `during "${lastPhase}" after ${lastFrame} frame(s)`,
					);
					if (done) {
						finalResult = value;
						break;
					}
					const p = value as ExportProgress;
					lastPhase = p.phase || lastPhase;
					lastFrame = p.currentFrame || lastFrame;
					setExportState((prev) => ({
						...prev,
						progress: p.progress * 100,
						phase: t(`exportRun.phase.${p.phase}`),
					}));
				}
			} finally {
				engine.stopExportDecodeTracking?.();
			}

			// Detect a silently-failed export: if a video clip was present but most
			// or all of its frames failed to decode, the output is black video even
			// though the muxer "succeeded". Surface it instead of claiming success.
			const decodeStats = engine.getExportDecodeStats?.();
			if (
				decodeStats &&
				decodeStats.attempts > 0 &&
				decodeStats.failures >= decodeStats.attempts * 0.5
			) {
				throw new Error(
					t("exportRun.decodeFailed", {
						failures: decodeStats.failures,
						attempts: decodeStats.attempts,
					}),
				);
			}

			if (finalResult?.success) {
				setExportState((prev) => ({
					...prev,
					complete: true,
					phase: t("exportRun.saved"),
				}));
				// What was written, which the encoder ceiling can make smaller than
				// what was chosen; `capped` marks those.
				const output = finalResult.output;
				track(AnalyticsEvents.PROJECT_EXPORTED, {
					format: output?.format ?? videoSettings.format ?? "mp4",
					codec: output?.codec ?? videoSettings.codec ?? "h264",
					width: output?.width ?? videoSettings.width ?? project.settings.width,
					height: output?.height ?? videoSettings.height ?? project.settings.height,
					frameRate:
						output?.frameRate ?? videoSettings.frameRate ?? project.settings.frameRate,
					duration: output?.durationSec ?? project.timeline?.duration ?? 0,
					capped: output?.capped === true,
				});
				return output;
			}
			// A clip whose kind is not installed here:
			// said in the person's language, naming the kinds.
			if (finalResult?.error?.code === "MISSING_CLIP_KIND") {
				const kinds = missingClipKinds(graphicsEngine.getAllPluginClips()).join(", ");
				throw new Error(t("exportRun.missingClipKind", { kinds }));
			}
			throw new Error(finalResult?.error?.message || t("exportRun.failed"));
		},
		[project, track, t],
	);

	// The file is written to disk where the browser allows it, so a long
	// export does not have to fit in memory (export-output-file.ts).
	const createExportWritable = useCallback((ext: string) => {
		const mimeMap: Record<string, string> = {
			mp4: "video/mp4",
			webm: "video/webm",
			mov: "video/quicktime",
			wav: "audio/wav",
		};
		return createExportOutputFile(mimeMap[ext] || "application/octet-stream");
	}, []);

	/**
	 * Drain a generator that yields `ExportProgress` and returns an `ExportResult`.
	 * Stills are the one export that is a plain promise, so they skip this.
	 */
	const drainExport = useCallback(
		async (
			generator: AsyncGenerator<ExportProgress, ExportResult>,
		): Promise<ExportResult> => {
			let lastPhase = "preparing";
			let lastFrame = 0;
			for (;;) {
				const { value, done } = await stepWithStallWatchdog(
					generator,
					() => `during "${lastPhase}" after ${lastFrame} frame(s)`,
				);
				if (done) return value;
				const p = value as ExportProgress;
				lastPhase = p.phase || lastPhase;
				lastFrame = p.currentFrame || lastFrame;
				setExportState((prev) => ({
					...prev,
					progress: p.progress * 100,
					phase: t(`exportRun.phase.${p.phase}`),
				}));
			}
		},
		[t],
	);

	/**
	 * Upscale any timeline footage that is below the export size, once, on a GPU
	 * box, before the encode starts. Returns false when the user should not get
	 * a mixed-resolution file — a failed source stops the export rather than
	 * quietly shipping 720p inside a 4K frame.
	 */
	const runSourcePrepare = useCallback(
		async (width: number, height: number): Promise<boolean> => {
			const store = useProjectStore.getState();
			const scan = findSourcesNeedingUpscale(store.project, width, height);
			if (scan.needs.length === 0) return true;
			const { prepareExportSources, pickSourceUpscaler } = await import(
				"../services/export-source-prepare"
			);
			// Where Real-ESRGAN can run now: this computer's Local AI (desktop
			// app), the person's own Hugging Face, or our GPU boxes (an account
			// only). Nowhere: the encode still scales the footage to the export
			// size, so the export goes on with that instead of stopping.
			const upscaler = await pickSourceUpscaler();
			if (!upscaler) return true;

			const uploadBlob = (window as unknown as Record<string, unknown>)
				.__mediaEditorUploadBlob as
				| ((
						blob: Blob,
						filename: string,
						contentType: string,
				  ) => Promise<string>)
				| undefined;
			// Our boxes fetch the bytes themselves, and an account keeps every
			// result at a lasting URL: both need the upload path. A guest's
			// machine run needs none (the file stays in this browser).
			const needsUpload = upscaler.where === "cloud" || getEditorHost().storage.account;
			if (needsUpload && !uploadBlob) return true;

			const controller = new AbortController();
			prepareAbortRef.current = controller;
			try {
				const result = await prepareExportSources(scan, {
					upscaler,
					...(uploadBlob ? { uploadBlob } : {}),
					getProject: () => useProjectStore.getState().project,
					addMediaItem: useProjectStore.getState().addMediaItem,
					setMediaSourceLineage:
						useProjectStore.getState().setMediaSourceLineage,
					retargetClipMedia: useProjectStore.getState().retargetClipMedia,
					signal: controller.signal,
					onProgress: (p) => {
						setExportState((prev) => ({
							...prev,
							progress:
								p.totalChunks > 0 ? (p.chunksDone / p.totalChunks) * 100 : 0,
							phase: t("exportRun.upscaling", {
								index: p.index,
								total: p.total,
								message: p.message,
							}),
						}));
					},
				});
				if (!result.ok && result.failed.length > 0) {
					throw new Error(
						t("exportRun.couldNotSharpen", {
							name: result.failed[0].name,
							reason: result.failed[0].reason,
						}),
					);
				}
				return result.ok;
			} finally {
				prepareAbortRef.current = null;
			}
		},
		[t],
	);

	/**
	 * Render this export on one of our machines instead of here, because the size
	 * the user chose is larger than this device's encoder can write. The export
	 * dialog labels those sizes "Queued render"; without this they were accepted
	 * and the engine quietly produced a smaller file.
	 *
	 * The render box reloads the template from the database rather than reading
	 * this tab's store, so the edits have to be saved first. Everything in the
	 * editor is already part of that save — including the undo history, which the
	 * `EDIT_HISTORY` merge field keeps current as the user edits — so this is the
	 * ordinary save and anything it writes is undoable the ordinary way.
	 */
	const runBackendExport = useCallback(
		async (settings: VideoExportSettings, filename: string, plan: ExportStep[] = []): Promise<ExportedVideoSummary | typeof RUN_HERE_NEXT> => {
			// The person's own Hugging Face Spaces at the head of their order, straight
			// from this browser (services/space-render.ts): no server of ours sees the
			// job or the files. One that fails hands the job to the next place.
			const firstOther = plan.findIndex((step) => step.place !== "space");
			const spaceSteps = (firstOther < 0 ? plan : plan.slice(0, firstOther)).filter((step) => step.space);
			const nextPlace = firstOther < 0 ? null : plan[firstOther]?.place;
			let lastSpaceError: unknown = null;
			for (const [i, step] of spaceSteps.entries()) {
				const space = step.space as LinkedSpace;
				const { renderOnSpace, SpaceRenderNotSaved, SpaceRenderBucketError, spaceRenderBucket } = await import("../services/space-render");
				const controller = new AbortController();
				backendRenderAbortRef.current = controller;
				try {
					const rendered = await renderOnSpace({
						space,
						settings,
						bucket: await spaceRenderBucket(),
						signal: controller.signal,
						onProgress: (p) =>
							setExportState((prev) => ({
								...prev,
								phase: p.detail ? `${t(`exportRun.space.${p.phase}`)} ${p.detail}` : t(`exportRun.space.${p.phase}`),
								progress: p.progress,
							})),
					}).catch((err: unknown) => {
						// The person has to act on these, whichever place is next: stop here.
						if (err instanceof SpaceRenderNotSaved) throw new Error(t("exportRun.space.saveFirst"));
						if (err instanceof SpaceRenderBucketError) throw new Error(t("exportRun.space.bucketFailed", { bucket: err.bucket, reason: err.message }));
						if (controller.signal.aborted) throw err;
						return { failed: err } as const;
					});
					if ("failed" in rendered) {
						lastSpaceError = rendered.failed;
						const reason = rendered.failed instanceof Error ? rendered.failed.message : String(rendered.failed);
						const more = i < spaceSteps.length - 1 || nextPlace !== null;
						if (more) toast.warning(t("exportRun.space.triedNext", { name: space.name || space.url }), reason);
						continue;
					}
					if (rendered.saved) toast.success(t("exportRun.space.savedToBucket"), `${rendered.saved.bucket} › ${rendered.saved.path}`);
					else if (rendered.bucketError) toast.warning(t("exportRun.space.notSavedToBucket"), rendered.bucketError);
					const written = await summarizeExportedVideo(
						rendered.blob,
						{ width: settings.width, height: settings.height, frameRate: settings.frameRate },
						{ width: rendered.width, height: rendered.height },
						[],
					);
					await finishCloudExport(rendered.blob, filename, written);
					return written;
				} finally {
					backendRenderAbortRef.current = null;
				}
			}
			if (lastSpaceError !== null) {
				// Every Space in front failed: the next place in the person's order.
				if (nextPlace === "device") return RUN_HERE_NEXT;
				if (nextPlace !== "cloud") throw lastSpaceError;
			}
			// A guest has no render machine: the line says what this device can
			// write, and the notice offers the cloud after it.
			if (!getEditorHost().compute.cloud) {
				const line = t("exportRun.tooLarge", { width: settings.width, height: settings.height });
				offerCloudToGuest(line);
				throw new Error(line);
			}
			if (!onEnqueueBackendExport) {
				throw new Error(
					t("exportRun.tooLargeNoMachine", { width: settings.width, height: settings.height }),
				);
			}

			setExportState((prev) => ({ ...prev, phase: t("exportRun.savingEdits") }));
			// `runHostSave` turns a failed save into a toast and returns normally,
			// which is right for the Save button and wrong here: enqueuing after a
			// failed save would render the previous version of the template.
			const hostSave = (window as unknown as Record<string, unknown>)
				.__mediaEditorHostSave as
				| ((arg?: { targetTemplateId?: string; attach?: boolean }) => Promise<void>)
				| undefined;
			if (!hostSave) {
				throw new Error(t("exportRun.cannotSave"));
			}
			// Saving to render is not filing the template under a pipeline.
			await hostSave({ attach: false });

			const { templateId } = getOpenTemplateLineage();
			if (!templateId) {
				throw new Error(t("exportRun.saveAsTemplateFirst"));
			}

			setExportState((prev) => ({ ...prev, phase: t("exportRun.queuing") }));
			const queued = await onEnqueueBackendExport({
				templateId,
				width: settings.width,
				height: settings.height,
				format: settings.format,
				codec: settings.codec,
			});
			if (!queued) {
				throw new Error(t("exportRun.noRenderMachine"));
			}

			let videoUrl: string;
			// The render job's result: its width/height/frameRate are the file's,
			// with capped / cappedReason / downgraded when it is not what was asked.
			let jobResult: Record<string, unknown> = {};
			if ("videoUrl" in queued) {
				videoUrl = queued.videoUrl;
			} else {
				const controller = new AbortController();
				backendRenderAbortRef.current = controller;
				backendRenderJobRef.current = queued.jobId;
				try {
					const done = await pollBackendRender(
						queued.jobId,
						controller.signal,
						(phase, progress) =>
							setExportState((prev) => ({ ...prev, phase, progress })),
						t,
					);
					videoUrl = done.url;
					jobResult = done.result;
				} finally {
					backendRenderAbortRef.current = null;
					backendRenderJobRef.current = null;
				}
			}

			setExportState((prev) => ({
				...prev,
				phase: t("exportRun.fetching"),
			}));
			const res = await fetch(videoUrl);
			if (!res.ok) {
				throw new Error(t("exportRun.fileUnreadable"));
			}
			const blob = await res.blob();
			const num = (v: unknown) => (typeof v === "number" && v > 0 ? v : undefined);
			// template_render_video takes no frame rate: the box renders at the
			// template's own, which is what it reports as asked when capped.
			const boxFrameRate = num(jobResult.requestedFrameRate) ?? num(jobResult.frameRate);
			const frameRateIgnored = frameRatesDiffer(boxFrameRate, settings.frameRate);
			const written = await summarizeExportedVideo(
				blob,
				{
					width: settings.width,
					height: settings.height,
					frameRate: settings.frameRate,
				},
				{
					width: num(jobResult.width),
					height: num(jobResult.height),
					frameRate: num(jobResult.frameRate),
					durationSec: num(jobResult.durationSec),
				},
				[
					...(typeof jobResult.cappedReason === "string" && jobResult.cappedReason
						? jobResult.cappedReason.split("; ")
						: []),
					...(jobResult.downgraded === true
						? [t("exportRun.reasonDowngraded")]
						: []),
					...(frameRateIgnored
						? [t("exportRun.reasonFrameRate", { fps: boxFrameRate ?? 0 })]
						: []),
				],
			);
			await finishCloudExport(blob, filename, written);
			return written;
		},
		[onEnqueueBackendExport, finishCloudExport, t],
	);

	/**
	 * Every export — video, audio, still, GIF — goes through here, so all four
	 * share the destination check, the upload, and the complete modal. Stills,
	 * GIFs and audio skip `createExportWritable`: the engine hands those back as
	 * a finished blob rather than streaming into a writable.
	 */
	const handleCustomExport = useCallback(
		async (request: ExportRequest) => {
			setIsExportDialogOpen(false);
			setIsExportOpen(false);

			// At least one place for the file: a cloud destination, or this computer.
			const hasDest = useProjectMediaStore
				.getState()
				.storageDestinations.some((d) => d.enabled);
			if (!hasDest) {
				setExportState((prev) => ({
					...prev,
					error: t("exportRun.pickDestination"),
				}));
				return;
			}

			const ext = exportRequestExtension(request);
			const filename = `${project.name || "export"}.${ext}`;
			// Only video is bound by the encoder's frame ceiling — audio has no
			// pixels, and a still or a GIF frame is written by a different path.
			// A fast export copies the footage, so this device's encoder size is
			// not what decides where it runs.
			let beyondDevice =
				request.kind === "video" &&
				!request.settings.copyJoin &&
				ceiling?.measured === true &&
				Math.min(request.settings.width, request.settings.height) >
					ceiling.maxShortSide;
			// The person's order for video exports (exportPlan): this device, their
			// Spaces and our cloud, first one that can take it.
			const plan = request.kind === "video" ? exportPlan(!noVideoEncoderHere(ceiling) && !beyondDevice) : [];
			if (request.kind === "video" && plan[0]) beyondDevice = plan[0].place !== "device";
			// A guest with nowhere to render: with no video encoder here, say so and
			// what still exports, with the cloud as an option after it.
			else if (request.kind === "video" && !getEditorHost().compute.cloud && noVideoEncoderHere(ceiling)) {
				setExportState((prev) => ({ ...prev, error: noVideoEncoderLine }));
				offerCloudToGuest(noVideoEncoderLine);
				return;
			}
			setExportActivity(exportRequestActivity(request));
			setExportState({
				isExporting: true,
				progress: 0,
				phase: t("exportRun.initializing"),
				error: null,
				complete: false,
			});
			// The render-machine path saves first and waits for it (runBackendExport).
			if (!beyondDevice) void saveWhenExportStarts(t);

			try {
				if (request.prepareSources && request.kind !== "audio") {
					const ok = await runSourcePrepare(
						request.settings.width,
						request.settings.height,
					);
					if (!ok) {
						setExportState({
							isExporting: false,
							progress: 0,
							phase: "",
							error: null,
							complete: false,
						});
						return;
					}
					setExportState((prev) => ({
						...prev,
						progress: 0,
						phase: t("exportRun.initializing"),
					}));
				}

				const engine = getExportEngine();
				await engine.initialize();

				// Wait for the project's fonts before any frame is drawn; one
				// that will not load is named, and the export goes on in a
				// fallback face (lib/fonts/render-fonts.ts).
				if (request.kind !== "audio") {
					const { ensureLiveProjectFonts } = await import(
						"@/lib/fonts/render-fonts"
					);
					const fontsMissing = await ensureLiveProjectFonts(project);
					if (fontsMissing.length > 0) {
						// Says when another try cannot help: an unknown name, a
						// ShotStack-only font, one too large for a graphic.
						const { fontsMissingWarning } = await import("@/lib/fonts/web-fonts");
						toast.warning(
							t("exportRun.fontsMissing"),
							fontsMissingWarning(fontsMissing, "export"),
						);
					}
				}

				// A video's size, rate and length as written, for the analytics below.
				let writtenVideo: ExportedVideoSummary | undefined;
				// Every Space in front failed and this device is next in the order: it renders here.
				let hereNext = false;
				if (request.kind === "video" && beyondDevice) {
					const answer = await runBackendExport(request.settings, filename, plan);
					if (answer === RUN_HERE_NEXT) hereNext = true;
					else writtenVideo = answer;
				}
				if (request.kind === "video" && (!beyondDevice || hereNext)) {
					const outFile = await createExportWritable(ext);
					// The composite Lanczos pass is a fallback for a canvas smaller than
					// the export; once the sources themselves are sharp it is just a
					// per-frame tax, so prepare turns it off.
					const canvasBelowExport =
						request.settings.width > project.settings.width ||
						request.settings.height > project.settings.height;
					const output = await runExport(
						{
							...request.settings,
							upscaling:
								request.settings.upscaling?.enabled &&
								canvasBelowExport &&
								!request.prepareSources
									? request.settings.upscaling
									: undefined,
						},
						ext,
						outFile.writable,
					).catch(async (error) => {
						await outFile.discard();
						throw error;
					});
					const captured = { blob: await outFile.blob(), filename };
					if (!captured.blob.size) throw new Error(t("exportRun.noFile"));
					// End an MP4/MOV's audio with its picture: the AAC encoder's
					// priming and padding ran it ~0.07 s long and the priming played
					// as sound (packages/actioneditor-core/src/export/mp4-audio-edit-list.ts).
					const blob =
						ext === "webm"
							? captured.blob
							: (await addMp4AudioEditList(captured.blob)).blob;
					const written = await summarizeExportedVideo(
						blob,
						{
							width: request.settings.width,
							height: request.settings.height,
							frameRate: request.settings.frameRate,
						},
						output ?? null,
						output?.capReasons ?? [],
					);
					await finishCloudExport(blob, captured.filename, written);
					writtenVideo = written;
				} else if (request.kind === "audio") {
					const result = await drainExport(
						engine.exportAudio(project, request.settings),
					);
					if (!result.success || !result.blob) {
						throw new Error(result.error?.message || t("exportRun.failed"));
					}
					await finishCloudExport(result.blob, filename);
				} else if (request.kind === "gif") {
					// The person's order for GIFs (AI Models → Where work runs): their Spaces
					// in front are tried in turn, then this device. A signed-in page's project
					// is kept on the account, so its Spaces are left out, as for videos.
					const gifPlan =
						typeof window === "undefined" || getEditorHost().compute.cloud
							? [{ place: "device" as const }]
							: workPlan("gif", { deviceCan: true, cloud: false });
					let gifBlob: Blob | null = null;
					let lastGifError: unknown = null;
					for (const [i, step] of gifPlan.entries()) {
						if (step.place === "device") {
							const result = await drainExport(engine.exportGif(project, request.settings));
							if (!result.success || !result.blob) {
								throw new Error(result.error?.message || t("exportRun.failed"));
							}
							gifBlob = result.blob;
							break;
						}
						if (step.place !== "space" || !step.space) continue;
						const space = step.space;
						const { renderOnSpace, SpaceRenderNotSaved } = await import("../services/space-render");
						const controller = new AbortController();
						backendRenderAbortRef.current = controller;
						try {
							const rendered = await renderOnSpace({
								space,
								gif: request.settings,
								signal: controller.signal,
								onProgress: (p) =>
									setExportState((prev) => ({
										...prev,
										phase: p.detail ? `${t(`exportRun.space.${p.phase}`)} ${p.detail}` : t(`exportRun.space.${p.phase}`),
										progress: p.progress,
									})),
							});
							gifBlob = rendered.blob;
							break;
						} catch (err) {
							if (err instanceof SpaceRenderNotSaved) throw new Error(t("exportRun.space.saveFirst"));
							if (controller.signal.aborted) throw err;
							lastGifError = err;
							if (i < gifPlan.length - 1) {
								toast.warning(t("exportRun.space.triedNext", { name: space.name || space.url }), err instanceof Error ? err.message : String(err));
							}
						} finally {
							backendRenderAbortRef.current = null;
						}
					}
					if (!gifBlob) throw lastGifError ?? new Error(t("exportRun.failed"));
					await finishCloudExport(gifBlob, filename);
				} else if (request.kind === "image") {
					setExportState((prev) => ({ ...prev, phase: t("exportRun.phase.rendering") }));
					const result = await engine.exportFrame(
						project,
						request.time,
						request.settings,
					);
					if (!result.success || !result.blob) {
						throw new Error(result.error?.message || t("exportRun.failed"));
					}
					await finishCloudExport(result.blob, filename);
				}

				track(AnalyticsEvents.PROJECT_EXPORTED, {
					exportKind: request.kind,
					format:
						request.kind === "image"
							? request.settings.format
							: request.kind === "gif"
								? "gif"
								: request.settings.format,
					...(request.kind === "video"
						? {
								codec: request.settings.codec,
								frameRate: request.settings.frameRate,
							}
						: {}),
					...(request.kind !== "audio"
						? {
								width: request.settings.width,
								height: request.settings.height,
							}
						: {}),
					duration: project.timeline?.duration ?? 0,
					// The chosen size above; the file's own, and whether it came out
					// smaller or slower than chosen (the encoder ceiling), here.
					...(writtenVideo
						? {
								writtenWidth: writtenVideo.width,
								writtenHeight: writtenVideo.height,
								writtenFrameRate: writtenVideo.frameRate,
								capped:
									writtenVideo.width !== writtenVideo.requested.width ||
									writtenVideo.height !== writtenVideo.requested.height ||
									frameRatesDiffer(writtenVideo.frameRate, writtenVideo.requested.frameRate),
							}
						: {}),
					preparedSources: request.prepareSources,
					renderedOnBackend: beyondDevice && !hereNext,
				});
			} catch (error) {
				// A stalled export leaves the engine parked on an encode worker that
				// will never reply; without this the wedged worker (and its encoder)
				// survives to compete with the next attempt.
				try {
					getExportEngine().cancel();
				} catch {
					/* engine may not be initialized yet */
				}
				if (error instanceof Error && error.name === "AbortError") {
					return;
				}
				setExportState((prev) => ({
					...prev,
					isExporting: false,
					error: error instanceof Error ? error.message : t("exportRun.failed"),
				}));
			} finally {
				setExportActivity(null);
			}
		},
		[
			project,
			track,
			runExport,
			createExportWritable,
			finishCloudExport,
			drainExport,
			runSourcePrepare,
			ceiling,
			runBackendExport,
			noVideoEncoderLine,
			t,
		],
	);

	/**
	 * The single one-click shortcut left in the dropdown. It still runs source
	 * prepare — skipping it just because the dialog never opened would make the
	 * fast path quietly produce a softer file than the slow one.
	 */
	// A guest's Render later: kept in this
	// browser and exported by the tab that has the same project open, with the
	// settings chosen when it was scheduled.
	const guestExportRef = useRef({ handleCustomExport, project, t });
	guestExportRef.current = { handleCustomExport, project, t };
	useEffect(() => {
		if (getEditorHost().compute.cloud) return;
		return registerLocalScheduledRunner("export_video", async (args) => {
			const { handleCustomExport: exportNow, project: open, t: tr } = guestExportRef.current;
			const name = typeof args.projectName === "string" && args.projectName ? args.projectName : null;
			if (args.projectId !== open.id) {
				throw new LocalScheduledWait(
					name ? tr("runLater.openToExport", { name }) : tr("runLater.openProjectToExport"),
				);
			}
			const settings = args.settings as VideoExportSettings;
			await exportNow({ kind: "video", prepareSources: !settings.copyJoin, settings });
			return tr("runLater.exported");
		});
	}, []);

	const handleExport = useCallback(async () => {
		await handleCustomExport({
			kind: "video",
			prepareSources: true,
			settings: {
				format: "mp4",
				codec: "h264",
				width: oneClickDims.width,
				height: oneClickDims.height,
				frameRate: project.settings.frameRate,
				bitrate: 12000,
				bitrateMode: "vbr",
				quality: 85,
				keyframeInterval: 60,
				audioSettings: {
					format: "aac",
					sampleRate: 48000,
					bitDepth: 16,
					bitrate: 256,
					channels: 2,
				},
			},
		});
	}, [
		handleCustomExport,
		project.settings,
		oneClickDims.width,
		oneClickDims.height,
	]);

	const handleCancelExport = useCallback(() => {
		getExportEngine().cancel();
		// The muxer is not the only thing in flight: a prepare run may have several
		// Real-ESRGAN jobs sitting on a GPU box, and cancelling only the encode
		// would leave them burning the box until they time out.
		prepareAbortRef.current?.abort();
		void import("../services/export-source-prepare").then((m) =>
			m.cancelPreparedUpscales(),
		);
		// An offloaded render is not in this tab at all, so stopping the poll is
		// only half of it — the job itself has to be cancelled or the box keeps
		// rendering a file nobody is waiting for.
		backendRenderAbortRef.current?.abort();
		const backendJobId = backendRenderJobRef.current;
		backendRenderJobRef.current = null;
		if (backendJobId) {
			void fetch(`/api/mcp/jobs/${encodeURIComponent(backendJobId)}`, {
				method: "DELETE",
				credentials: "include",
			}).catch(() => {
				/* the job may have already finished */
			});
		}
		setExportActivity(null);
		setExportState({
			isExporting: false,
			progress: 0,
			phase: "",
			error: null,
			complete: false,
		});
	}, []);

	const projectRes = `${oneClickWritten.width}×${oneClickWritten.height}`;

	/**
	 * The dropdown is now one recommended shortcut plus the three kinds, each of
	 * which opens the dialog on its own tab. The old flat ladder (4K / 1080p
	 * High / 1080p 60 / WAV) duplicated choices the size and format pickers make
	 * properly, and is gone.
	 */
	const exportKindOptions: Array<{
		label: string;
		icon: typeof FileVideo;
		desc: string;
		kind: ExportKind;
	}> = [
		{
			label: tm("kinds.video.label"),
			icon: FileVideo,
			desc: tm("kinds.video.desc"),
			kind: "video",
		},
		{
			label: tm("kinds.audio.label"),
			icon: Music,
			desc: tm("kinds.audio.desc"),
			kind: "audio",
		},
		{
			label: tm("kinds.image.label"),
			icon: ImageIcon,
			desc: tm("kinds.image.desc"),
			kind: "image",
		},
	];

	const openExportDialog = (kind: ExportKind) => {
		setExportDialogKind(kind);
		setIsExportOpen(false);
		setIsExportDialogOpen(true);
	};

	// The Exporting tour shows this window while it explains it.
	useEffect(() => {
		const onRequest = (ev: Event) => {
			if ((ev as CustomEvent<{ open?: boolean }>).detail?.open === false) {
				setIsExportDialogOpen(false);
				return;
			}
			setExportDialogKind("video");
			setIsExportOpen(false);
			setIsExportDialogOpen(true);
		};
		window.addEventListener(EXPORT_DIALOG_EVENT, onRequest);
		return () => window.removeEventListener(EXPORT_DIALOG_EVENT, onRequest);
	}, []);

	const runHostSave = async (opts?: { targetTemplateId?: string }) => {
		const w = window as unknown as Record<string, unknown>;
		const hostSave = w.__mediaEditorHostSave as
			| ((arg?: { targetTemplateId?: string }) => Promise<void>)
			| undefined;
		if (!hostSave) return;
		setIsSaving(true);
		setSaveSuccess(false);
		try {
			await hostSave(opts);
			setSaveSuccess(true);
			setTimeout(() => setSaveSuccess(false), 2000);
		} catch (err) {
			console.error("[Toolbar] Save failed:", err);
			toast.error(
				t("save.failed"),
				err instanceof Error ? err.message : String(err),
			);
		} finally {
			setIsSaving(false);
		}
	};

	const saveButton = (
		<div className="flex items-center gap-1">
			<Tooltip>
				<TooltipTrigger asChild>
					<button
						data-tour="save-template"
						aria-label={t("save.ariaLabel")}
						onClick={() => void runHostSave()}
						disabled={isSaving || previewingMaster}
						className={`flex items-center gap-2 px-3 py-2 rounded-lg transition-all font-medium text-2 ${
							saveSuccess
								? "bg-primary text-primary-foreground shadow-[0_0_12px_color-mix(in_srgb,var(--brand)_40%,transparent)]"
								: "bg-primary hover:bg-primary/90 active:bg-primary/90 text-primary-foreground shadow-[0_0_12px_color-mix(in_srgb,var(--brand)_25%,transparent)] hover:shadow-[0_0_18px_color-mix(in_srgb,var(--brand)_40%,transparent)]"
						} disabled:opacity-50 disabled:cursor-not-allowed`}
					>
						{isSaving ? (
							<Loader2 size={14} className="animate-spin" />
						) : saveSuccess ? (
							<Check size={14} />
						) : (
							<Save size={14} />
						)}
						{!isMobile && !headerTight && (
							<span className="whitespace-nowrap">
								{isSaving ? t("save.saving") : saveSuccess ? t("save.saved") : t("save.save")}
							</span>
						)}
					</button>
				</TooltipTrigger>
				<TooltipContent>
					<p>
						{previewingMaster
							? t("save.rowPreviewed")
							: t("save.tooltip")}
					</p>
				</TooltipContent>
			</Tooltip>
			{previewingMaster && (
				<Tooltip>
					<TooltipTrigger asChild>
						<button
							type="button"
							disabled={isSaving}
							onClick={async () => {
								try {
									const { prepareSaveOntoRowFork } = await import(
										"./save-as-row-fork"
									);
									const { forkId } = await prepareSaveOntoRowFork();
									await runHostSave({ targetTemplateId: forkId });
								} catch (err) {
									toast.error(
										t("save.rowFailed"),
										err instanceof Error ? err.message : String(err),
									);
								}
							}}
							className="px-2 py-2 rounded-lg bg-amber-9/20 text-amber-12 hover:bg-amber-10/30 text-11px font-medium disabled:opacity-50"
						>
							{t("save.asRow")}
						</button>
					</TooltipTrigger>
					<TooltipContent>
						<p>{t("save.asRowHint")}</p>
					</TooltipContent>
				</Tooltip>
			)}
		</div>
	);

	const importButton = (
		<Tooltip>
			<TooltipTrigger asChild>
				<button
					type="button"
					data-account-data-import
					aria-label={tm("importTooltip")}
					onClick={() => setAccountDataMode("import")}
					className="flex items-center gap-2 px-3 py-2 rounded-lg transition-all font-medium text-2 bg-primary hover:bg-primary/90 active:bg-primary/90 text-primary-foreground shadow-[0_0_12px_color-mix(in_srgb,var(--brand)_25%,transparent)]"
				>
					<FileUp size={14} />
					{!isMobile && !headerTight && <span className="whitespace-nowrap">{tm("import")}</span>}
				</button>
			</TooltipTrigger>
			<TooltipContent>
				<p>{tm("importTooltip")}</p>
			</TooltipContent>
		</Tooltip>
	);

	const exportSection = (
		<div data-tour="export-section" className="relative">
			{exportState.isExporting ? (
				<div className="h-10 px-4 bg-background-secondary border border-border rounded-lg flex items-center gap-3 min-w-ui-160">
					<Loader2 size={14} className="text-primary animate-spin" />
					<div className="flex-1">
						<div className="text-10px text-text-secondary">
							{exportState.phase}
						</div>
						<div className="h-1 bg-background-tertiary rounded-full mt-1 overflow-hidden">
							<div
								className="h-full bg-primary transition-all duration-200"
								style={{ width: `${exportState.progress}%` }}
							/>
						</div>
					</div>
					<button
						onClick={handleCancelExport}
						aria-label={tm("cancel")}
						title={tm("cancel")}
						className="p-1 hover:bg-background-tertiary rounded text-text-muted hover:text-error transition-colors"
					>
						<X size={12} />
					</button>
				</div>
			) : exportState.error ? (
				<div className="h-10 px-4 bg-error/10 border border-error/30 rounded-lg flex items-center gap-2">
					<span className="text-1 text-error">{exportState.error}</span>
					<button
						onClick={() => setExportState((prev) => ({ ...prev, error: null }))}
						aria-label={tm("dismiss")}
						title={tm("dismiss")}
						className="p-1 hover:bg-error/20 rounded text-error transition-colors"
					>
						<X size={12} />
					</button>
				</div>
			) : exportState.complete ? (
				<div className="h-10 px-4 bg-primary/10 border border-primary/30 rounded-lg flex items-center gap-2">
					<Check size={14} className="text-primary" />
					<span className="text-1 text-primary">{t("exportRun.saved")}</span>
				</div>
			) : (
				<DropdownMenu
					open={isExportOpen}
					// Every device exports here, a phone too, held to what its own encoder can write.
					onOpenChange={setIsExportOpen}
				>
					<DropdownMenuTrigger asChild>
						<button
							className={`h-10 px-4 bg-primary hover:bg-primary-hover active:bg-primary-active text-primary-foreground font-bold rounded-lg flex items-center gap-2 transition-all shadow-[0_0_20px_color-mix(in_srgb,var(--brand)_30%,transparent)] hover:shadow-[0_0_30px_color-mix(in_srgb,var(--brand)_50%,transparent)] transform hover:-translate-y-0.5 ${
								isExportOpen ? "translate-y-0 shadow-none" : ""
							}`}
						>
							<span className="text-2 tracking-wider uppercase">{tm("export")}</span>
							<ChevronDown
								size={14}
								className={`transition-transform duration-200 ${
									isExportOpen ? "rotate-180" : ""
								}`}
							/>
						</button>
					</DropdownMenuTrigger>
					{/*
					  The menu is as tall as its rows, up to the room left below the
					  button (the base class caps it there). Only the rows scroll, and
					  only when the window is too short for them: a fixed 400 px cap
					  used to hide "Image…" under the size line at an ordinary laptop
					  height. The heading and the size line keep their own height, so
					  neither one sits over a row.
					*/}
					<DropdownMenuContent
						align="end"
						collisionPadding={8}
						className="w-72 p-0 rounded-xl bg-background-secondary border-border flex flex-col overflow-hidden"
						data-export-menu
					>
						{/* Export destination buttons */}
						<div className="px-3 pt-3 pb-2 shrink-0">
							{getExternalHost()?.saveExport ? (
								// Opened from an external host that keeps exports: the finished file goes there.
								<p className="text-11px text-text-muted" data-wp-export-destination>
									{tm("wpDestination", { site: getExternalHost()?.label ?? "" })}
								</p>
							) : (
								<StorageDestinationChips heading={tm("uploadTo")} compact />
							)}
						</div>
						<div className="border-t border-border shrink-0" />
						<div className="p-3 space-y-1 min-h-0 overflow-y-auto overscroll-contain" data-export-menu-rows>
							<DropdownMenuItem
								className="flex items-center gap-3 p-3 rounded-lg cursor-pointer bg-primary/10 hover:bg-primary/20 border border-primary/30"
								onClick={() => handleExport()}
							>
								<div className="p-2 rounded-lg bg-primary/20 text-primary">
									<Zap size={18} />
								</div>
								<div className="flex-1">
									<div className="text-2 font-medium text-primary">
										{tm("mp4Standard")}
										<span className="ml-2 text-10px bg-primary/20 text-primary px-1.5 py-0.5 rounded">
											{tm("recommended")}
										</span>
									</div>
									<div className="text-1 text-text-muted mt-0.5">
										{tm("h264Line", { resolution: projectRes })}
									</div>
									{exportPlan(!noVideoEncoderHere(ceiling))[0]?.place === "space" ? (
										<div className="text-10px text-text-muted mt-0.5">{t("exportRun.onYourSpace")}</div>
									) : noVideoEncoderHere(ceiling) ? (
										<div className="text-10px text-amber-11 mt-0.5">{noVideoEncoderLine}</div>
									) : oneClickWritten.reasons.length > 0 ? (
										<div className="text-10px text-amber-11 mt-0.5">
											{oneClickWritten.reasons
												.join("; ")
												.replace(/^./, (c) => c.toUpperCase())}
										</div>
									) : (
										oneClickDims.clamped && (
											<div className="text-10px text-text-muted mt-0.5">
												{tm("largestSize")}
											</div>
										)
									)}
									{exportEstimates.get("mp4") && (
										<div className="text-10px text-text-secondary mt-1">
											{tm("estimate", { time: exportEstimates.get("mp4")?.formatted ?? "" })}
										</div>
									)}
								</div>
							</DropdownMenuItem>

							<DropdownMenuSeparator />

							{/* Everything this browser keeps for the person, to one file (AccountDataDialog). */}
							<DropdownMenuItem
								className="flex items-center gap-3 p-3 rounded-lg cursor-pointer"
								data-export-account-data
								onClick={() => {
									setIsExportOpen(false);
									setAccountDataMode("export");
								}}
							>
								<div className="p-2 rounded-lg bg-background-tertiary text-text-secondary">
									<Database size={18} />
								</div>
								<div className="flex-1">
									<div className="text-2 font-medium text-text-primary">{tm("accountData.label")}</div>
									<div className="text-1 text-text-muted mt-0.5">{tm("accountData.desc")}</div>
								</div>
								<Settings size={14} className="text-text-muted" />
							</DropdownMenuItem>

							{exportKindOptions.map((option) => (
								<DropdownMenuItem
									key={option.kind}
									className="flex items-center gap-3 p-3 rounded-lg cursor-pointer"
									onClick={() => openExportDialog(option.kind)}
								>
									<div className="p-2 rounded-lg bg-background-tertiary text-text-secondary">
										<option.icon size={18} />
									</div>
									<div className="flex-1">
										<div className="text-2 font-medium text-text-primary">
											{option.label}
										</div>
										<div className="text-1 text-text-muted mt-0.5">
											{option.desc}
										</div>
									</div>
									<Settings size={14} className="text-text-muted" />
								</DropdownMenuItem>
							))}
						</div>
						<div className="shrink-0 bg-background-tertiary px-3 py-2.5 text-1 text-center text-text-muted border-t border-border">
							{tm("sizeLine", {
								width: project.settings.width,
								height: project.settings.height,
								fps: project.settings.frameRate,
							})}
						</div>
					</DropdownMenuContent>
				</DropdownMenu>
			)}
		</div>
	);

	return (
		<>
			{isMobile ? (
				<div
					data-tour="toolbar"
					className="border-b border-border flex items-center justify-between bg-background shrink-0 z-50 relative h-12 px-2 gap-2"
				>
					<BrandMark compact />
					<button
						data-tour="toolbar-menu"
						onClick={() => setMobileMenuOpen(true)}
						aria-label={t("mobile.openMenu")}
						className="p-2 rounded-lg hover:bg-background-elevated text-text-secondary hover:text-text-primary transition-colors shrink-0"
					>
						<Menu size={18} />
					</button>
					<div className="flex-1 min-w-0">
						<ProjectSwitcher />
					</div>
					<div className="flex items-center gap-2 shrink-0">
						{!entitled && plansOnSale() ? (
							<button
								type="button"
								data-tour="toolbar-upgrade"
								onClick={() => openUpgrade()}
								className="p-2 rounded-lg bg-primary/15 text-primary hover:bg-primary/25 transition-colors"
								aria-label={t("upgrade")}
							>
								<ArrowUpCircle size={16} />
							</button>
						) : null}
						{saveButton}
						{importButton}
						{exportSection}
					</div>
				</div>
			) : (
				<div
					ref={headerRef}
					data-tour="toolbar"
					data-condense={headerLevel}
					className={`border-b border-border flex items-center justify-between bg-background shrink-0 z-50 relative ${
						layoutMode === "compact" ? "h-12" : "h-16"
					} ${headerTight ? "pl-3" : "pl-6"}`}
				>
					{/* Nothing in the header shrinks: it condenses a level instead, so its
					    natural width is what useCondenseLevel measures. */}
					<div
						className={`flex items-center shrink-0 ${headerTight ? "gap-2" : "gap-3"}`}
					>
						<BrandMark compact={headerTight} />
						<ProjectSwitcher />

						{!navInMenu && !headerTight && (
							<div className="h-6 w-px bg-border hidden md:block shrink-0" />
						)}
						{!navInMenu && (
							<ToolbarNav items={toolbarNav} compact={navIconOnly} />
						)}
					</div>

					{/* Spacer where the search bar used to be (search now lives in the Inspector) */}
					<div className="flex-1 min-w-2" />

					{/* The header's right-hand space is this group's own padding, not the
					    header's: scrollWidth leaves a flex row's end padding out, so with
					    the padding on the header EXPORT ran to the window's edge before
					    useCondenseLevel saw anything overflow. */}
					<div
						className={`flex items-center shrink-0 ${headerTight ? "gap-2 pr-3" : "gap-3 pr-6"}`}
					>
						{/* Compact mode: search icon + inspector toggle */}
						{layoutMode === "compact" && (
							<>
								<Tooltip>
									<TooltipTrigger asChild>
										<button
											onClick={handleSearch}
											aria-label={t("search")}
											className="p-2 rounded-lg hover:bg-background-elevated text-text-secondary hover:text-text-primary transition-colors"
										>
											<Search size={16} />
										</button>
									</TooltipTrigger>
									<TooltipContent>
										<p>{t("searchHint")}</p>
									</TooltipContent>
								</Tooltip>
								<Tooltip>
									<TooltipTrigger asChild>
										<button
											onClick={onToggleInspector}
											aria-label={t("toggleInspector")}
											className="p-2 rounded-lg hover:bg-background-elevated text-text-secondary hover:text-text-primary transition-colors"
										>
											<SlidersHorizontal size={16} />
										</button>
									</TooltipTrigger>
									<TooltipContent>
										<p>{t("toggleInspector")}</p>
									</TooltipContent>
								</Tooltip>
							</>
						)}

						{/* Standard, while they fit: show all secondary icons inline */}
						{!utilsInMenu && (
							<>
								<DropdownMenu>
									<DropdownMenuTrigger asChild>
										<button
											aria-label={t("helpAndTours")}
											title={t("helpAndTours")}
											className="p-2 rounded-lg hover:bg-background-elevated text-text-secondary hover:text-text-primary transition-colors"
										>
											<HelpCircle size={16} />
										</button>
									</DropdownMenuTrigger>
									<DropdownMenuContent align="end" className="w-56">
										<DropdownMenuItem
											onClick={handleStartTour}
											className="gap-2"
										>
											<Play size={14} />
											<span>{t("editorTour")}</span>
										</DropdownMenuItem>
										<DropdownMenuItem
											onClick={handleStartMoGraphTour}
											className="gap-2"
										>
											<Sparkles size={14} className="text-purple-11" />
											<span>{t("animationEffectsTour")}</span>
										</DropdownMenuItem>
										<DropdownMenuSeparator />
										<DropdownMenuItem className="gap-2 text-text-muted">
											<Command size={14} />
											<span>{t("shortcutsHint")}</span>
										</DropdownMenuItem>
									</DropdownMenuContent>
								</DropdownMenu>

								<DropdownMenu>
									<DropdownMenuTrigger asChild>
										<button
											type="button"
											aria-label={t("theme", { mode: t(`themeModes.${themeMode}`) })}
											title={t("theme", { mode: t(`themeModes.${themeMode}`) })}
											className="p-2 rounded-lg hover:bg-background-elevated text-text-secondary hover:text-text-primary transition-colors"
										>
											{themeMode === "dark" ? (
												<Moon size={16} />
											) : (
												<Sun size={16} />
											)}
										</button>
									</DropdownMenuTrigger>
									<DropdownMenuContent align="end" className="w-64">
										<ThemeMenuItems />
									</DropdownMenuContent>
								</DropdownMenu>

								{!entitled && plansOnSale() ? (
									<Tooltip>
										<TooltipTrigger asChild>
											<button
												type="button"
												data-tour="toolbar-upgrade"
												onClick={() => openUpgrade()}
												aria-label={t("upgrade")}
												className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-primary text-primary-foreground hover:bg-primary/80 transition-colors text-1 font-semibold"
											>
												<ArrowUpCircle size={14} />
												<span className="hidden lg:inline">{t("upgrade")}</span>
											</button>
										</TooltipTrigger>
										<TooltipContent>
											<p>{t("upgradeHint")}</p>
										</TooltipContent>
									</Tooltip>
								) : null}

								<Tooltip>
									<TooltipTrigger asChild>
										<button
											data-tour="settings-btn"
											onClick={() => openSettings()}
											aria-label={t(isClaudeArtifact() ? "settingsOnly" : "settingsApiKeys")}
											className="p-2 rounded-lg hover:bg-background-elevated text-text-secondary hover:text-text-primary transition-colors"
										>
											<Settings size={16} />
										</button>
									</TooltipTrigger>
									<TooltipContent>
										<p>{t(isClaudeArtifact() ? "settingsOnly" : "settingsApiKeys")}</p>
									</TooltipContent>
								</Tooltip>

								<Tooltip>
									<TooltipTrigger asChild>
										<button
											onClick={() =>
												useUIStore.getState().openModal("scriptView")
											}
											aria-label={t("shotstackJson")}
											className="p-2 rounded-lg hover:bg-background-elevated text-text-secondary hover:text-text-primary transition-colors"
										>
											<FileCode size={16} />
										</button>
									</TooltipTrigger>
									<TooltipContent>
										<p>{t("shotstackJson")}</p>
									</TooltipContent>
								</Tooltip>

								{!keyframesHidden && (
<Tooltip>
									<TooltipTrigger asChild>
										<button
											data-tour="keyframe-editor-btn"
											onClick={toggleKeyframeEditor}
											aria-label={t("keyframeEditor")}
											aria-pressed={keyframeEditorOpen}
											className={`p-2 rounded-lg transition-colors ${
												keyframeEditorOpen
													? "bg-primary/20 text-primary"
													: "hover:bg-background-elevated text-text-secondary hover:text-text-primary"
											}`}
										>
											<Diamond size={16} />
										</button>
									</TooltipTrigger>
									<TooltipContent>
										<p>{t("keyframeEditor")}</p>
									</TooltipContent>
								</Tooltip>
)}

								{!mixerHidden && (
<Tooltip>
									<TooltipTrigger asChild>
										<button
											data-tour="audio-mixer-btn"
											onClick={() => togglePanel("audioMixer")}
											aria-label={t("audioMixer")}
											aria-pressed={Boolean(panels.audioMixer?.visible)}
											className={`p-2 rounded-lg transition-colors ${
												panels.audioMixer?.visible
													? "bg-primary/20 text-primary"
													: "hover:bg-background-elevated text-text-secondary hover:text-text-primary"
											}`}
										>
											<Music size={16} />
										</button>
									</TooltipTrigger>
									<TooltipContent>
										<p>{t("audioMixerHint")}</p>
									</TooltipContent>
								</Tooltip>
)}

								{!historyHidden && (
<Tooltip>
									<TooltipTrigger asChild>
										<button
											onClick={() => setHistoryOpen(!isHistoryOpen)}
											aria-label={t("history")}
											aria-pressed={isHistoryOpen}
											className={`p-2 rounded-lg transition-colors ${
												isHistoryOpen
													? "bg-primary/20 text-primary"
													: "hover:bg-background-elevated text-text-secondary hover:text-text-primary"
											}`}
										>
											<History size={16} />
										</button>
									</TooltipTrigger>
									<TooltipContent>
										<p>{t("historyHint")}</p>
									</TooltipContent>
								</Tooltip>
)}
							</>
						)}

						{/* Once the icons stop fitting: "More" dropdown for secondary tools */}
						{utilsInMenu && (
							<DropdownMenu>
								<DropdownMenuTrigger asChild>
									<button
										data-tour="toolbar-more"
										aria-label={t("moreTools")}
										title={t("moreTools")}
										className="p-2 rounded-lg hover:bg-background-elevated text-text-secondary hover:text-text-primary transition-colors"
									>
										<MoreHorizontal size={16} />
									</button>
								</DropdownMenuTrigger>
								<DropdownMenuContent
									align="end"
									className="w-56 max-h-[calc(100vh-5rem)] overflow-y-auto"
								>
									{navInMenu && (
										<>
											{toolbarNav.map(({ label, icon: Icon, onClick, tour }) => (
												<DropdownMenuItem
													key={tour}
													data-tour={tour}
													onClick={onClick}
													className="gap-2"
												>
													<Icon size={14} className="text-primary" />
													<span>{label}</span>
												</DropdownMenuItem>
											))}
											<DropdownMenuSeparator />
										</>
									)}
									<ThemeMenuItems />
									<DropdownMenuSeparator />
									<DropdownMenuItem
										data-tour="settings-btn"
										onClick={() => openSettings()}
										className="gap-2"
									>
										<Settings size={14} />
										<span>{t(isClaudeArtifact() ? "settingsOnly" : "settingsApiKeys")}</span>
									</DropdownMenuItem>
									<DropdownMenuItem
										onClick={() =>
											useUIStore.getState().openModal("scriptView")
										}
										className="gap-2"
									>
										<FileCode size={14} />
										<span>{t("shotstackJson")}</span>
									</DropdownMenuItem>
									<DropdownMenuSeparator />
									{!keyframesHidden && (
<DropdownMenuItem
										data-tour="keyframe-editor-btn"
										onClick={toggleKeyframeEditor}
										className="gap-2"
									>
										<Diamond
											size={14}
											className={keyframeEditorOpen ? "text-primary" : ""}
										/>
										<span>{t("keyframeEditor")}</span>
										{keyframeEditorOpen && (
											<Check size={12} className="ml-auto text-primary" />
										)}
									</DropdownMenuItem>
)}
									{!mixerHidden && (
<DropdownMenuItem
										data-tour="audio-mixer-btn"
										onClick={() => togglePanel("audioMixer")}
										className="gap-2"
									>
										<Music
											size={14}
											className={
												panels.audioMixer?.visible ? "text-primary" : ""
											}
										/>
										<span>{t("audioMixer")}</span>
										{panels.audioMixer?.visible && (
											<Check size={12} className="ml-auto text-primary" />
										)}
									</DropdownMenuItem>
)}
									{!historyHidden && (
<DropdownMenuItem
										onClick={() => setHistoryOpen(!isHistoryOpen)}
										className="gap-2"
									>
										<History
											size={14}
											className={isHistoryOpen ? "text-primary" : ""}
										/>
										<span>{t("history")}</span>
										{isHistoryOpen && (
											<Check size={12} className="ml-auto text-primary" />
										)}
									</DropdownMenuItem>
)}
									<DropdownMenuSeparator />
									<DropdownMenuItem onClick={handleStartTour} className="gap-2">
										<Play size={14} />
										<span>{t("editorTour")}</span>
									</DropdownMenuItem>
									<DropdownMenuItem
										onClick={handleStartMoGraphTour}
										className="gap-2"
									>
										<Sparkles size={14} className="text-purple-11" />
										<span>{t("animationTour")}</span>
									</DropdownMenuItem>
								</DropdownMenuContent>
							</DropdownMenu>
						)}

						<div className="h-5 w-px bg-border" />

						{saveButton}
						{importButton}

						{exportSection}
					</div>
				</div>
			)}

			{/* Mobile hamburger drawer */}
			{isMobile && mobileMenuOpen && (
				<div
					className="fixed inset-0 z-[calc(var(--layer-hub)+20)]"
					role="dialog"
					aria-modal="true"
					aria-label={t("mobile.menu")}
				>
					{/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: backdrop tap closes the drawer; Escape closes it via the keydown listener on document, and the drawer has its own close button */}
					<div
						className="absolute inset-0 bg-black/50 backdrop-blur-[2px] animate-in fade-in duration-200"
						onClick={() => setMobileMenuOpen(false)}
					/>
					<div className="absolute left-0 top-0 bottom-0 w-[85vw] max-w-ui-320 bg-background border-r border-border shadow-2xl flex flex-col animate-in slide-in-from-left duration-200">
						<div className="shrink-0 flex items-center justify-between px-3 h-12 border-b border-border">
							<span className="text-2 font-semibold text-text-primary">
								{t("mobile.menu")}
							</span>
							<button
								onClick={() => setMobileMenuOpen(false)}
								aria-label={t("mobile.closeMenu")}
								className="p-2 rounded-lg hover:bg-background-elevated text-text-secondary hover:text-text-primary transition-colors"
							>
								<X size={16} />
							</button>
						</div>
						<div className="flex-1 overflow-y-auto p-3 space-y-4">
							<div className="space-y-1">
								<div className="text-10px font-semibold uppercase tracking-wider text-text-muted px-1">
									{t("mobile.panels")}
								</div>
								{/*
								  Every row is always listed and always opens its panel. With
								  no pipeline selected, Pipeline and Review Queue open
								  on a list to pick or make one (MobilePipelinePanelGate). The
								  rows used to be hidden then, and a pipeline saved on this
								  device opened an empty Review Queue.

								  The rows are the registry's phone sheets with a row under
								  Panels (./panel-registry.ts): a panel added there is listed
								  here, one a plugin hides or replaces is left out.
								*/}
								{phonePanelRows("panels").map(({ panelId: id, label, icon: Icon, onClick, tour }) => (
									<button
										key={id}
										type="button"
										data-mobile-panel-row={id}
										{...(tour ? { "data-tour": tour } : {})}
										onClick={() => {
											onClick();
											setMobileMenuOpen(false);
										}}
										className="w-full flex items-center gap-3 px-3 py-2 rounded-lg text-2 text-text-primary hover:bg-background-secondary transition-colors"
									>
										<Icon size={16} className="text-text-secondary" />
										<span>{label}</span>
									</button>
								))}
								{!activePipelineId ? (
									<p className="px-3 py-1 text-11px text-text-muted">
										{t("mobile.noPipeline")}
									</p>
								) : null}
							</div>

							<div className="space-y-1">
								<div className="text-10px font-semibold uppercase tracking-wider text-text-muted px-1">
									{t("mobile.tools")}
								</div>
								{toolbarNav.map(({ label, icon: Icon, onClick, tour }) => (
									<button
										key={tour}
										data-tour={tour}
										onClick={() => {
											onClick();
											setMobileMenuOpen(false);
										}}
										className="w-full flex items-center gap-3 px-3 py-2 rounded-lg text-2 text-text-primary hover:bg-background-secondary transition-colors"
									>
										<Icon size={16} className="text-text-secondary" />
										<span>{label}</span>
									</button>
								))}
							</div>

							<div className="space-y-1">
								<div className="text-10px font-semibold uppercase tracking-wider text-text-muted px-1">
									{t("mobile.settings")}
								</div>
								{!entitled && plansOnSale() ? (
									<button
										type="button"
										data-tour="toolbar-upgrade"
										onClick={() => {
											openUpgrade();
											setMobileMenuOpen(false);
										}}
										className="w-full flex items-center gap-3 px-3 py-2 rounded-lg text-2 font-semibold text-primary-foreground bg-primary hover:bg-primary/80 transition-colors"
									>
										<ArrowUpCircle size={16} />
										<span>{t("upgrade")}</span>
									</button>
								) : null}
								<ThemeMenuButtons buttonClassName="w-full flex items-center gap-3 px-3 py-2 rounded-lg text-2 text-text-primary hover:bg-background-secondary transition-colors" />
								{[
									{
										label: t(isClaudeArtifact() ? "settingsOnly" : "settingsApiKeys"),
										icon: Settings,
										onClick: () => openSettings(),
										tour: "settings-btn",
									},
									{
										label: t("shotstackJson"),
										icon: FileCode,
										onClick: () => openModal("scriptView"),
									},
									// The panels listed with the settings (the Keyframe
									// Editor): a phone draws one panel at a time, and the
									// side panel's toggle opened nothing here.
									...phonePanelRows("settings"),
									{
										label: t("audioMixer"),
										icon: Music,
										onClick: () => togglePanel("audioMixer"),
										tour: "audio-mixer-btn",
										hidden: mixerHidden,
									},
									{
										label: t("editorTour"),
										icon: Play,
										onClick: handleStartTour,
									},
									{
										label: t("animationTour"),
										icon: Sparkles,
										onClick: handleStartMoGraphTour,
									},
								]
									.filter((row) => !("hidden" in row && row.hidden))
									.map(({ label, icon: Icon, onClick, tour, ...row }) => (
									<button
										key={label}
										{...("panelId" in row ? { "data-mobile-panel-row": row.panelId } : {})}
										{...(tour ? { "data-tour": tour } : {})}
										onClick={() => {
											onClick();
											setMobileMenuOpen(false);
										}}
										className="w-full flex items-center gap-3 px-3 py-2 rounded-lg text-2 text-text-primary hover:bg-background-secondary transition-colors"
									>
										<Icon size={16} className="text-text-secondary" />
										<span>{label}</span>
									</button>
								))}
							</div>
						</div>
					</div>
				</div>
			)}

			<AccountDataDialog
				mode={accountDataMode ?? "export"}
				open={accountDataMode !== null}
				onOpenChange={(open) => {
					if (!open) setAccountDataMode(null);
				}}
			/>

			<ExportDialog
				isOpen={isExportDialogOpen}
				onClose={() => setIsExportDialogOpen(false)}
				onExport={handleCustomExport}
				onRunLater={
					!getEditorHost().compute.cloud
						? async (settings, at) => {
								await addLocalScheduled({
									kind: "export_video",
									label: tDialogs("exportVideo"),
									detail: project.name || null,
									at,
									args: { projectId: project.id, projectName: project.name, settings },
								});
								return t("runLater.guestScheduled");
							}
						: activePipelineId
						? async (settings, at, runOn) => {
								// Whatever renders it loads the saved template at that time, so save now.
								const hostSave = (window as unknown as Record<string, unknown>).__mediaEditorHostSave as
									| ((arg?: { targetTemplateId?: string; attach?: boolean }) => Promise<void>)
									| undefined;
								if (!hostSave) throw new Error(t("runLater.cannotSave"));
								await hostSave({ attach: false });
								const { templateId } = getOpenTemplateLineage();
								if (!templateId) throw new Error(t("runLater.saveAsTemplateFirst"));
								await scheduleToolCallLater(
									"template_render_video",
									{
										templateId,
										width: settings.width,
										height: settings.height,
										...(settings.format ? { format: settings.format } : {}),
										...(settings.codec ? { codec: settings.codec } : {}),
										// Said either way: left out, a long video would
										// try a fast export the person switched off.
										fastExport:
											settings.copyJoin && settings.copyJoin !== "off"
												? settings.copyJoin
												: "off",
										title: project.name || undefined,
										// Nobody waits for the file then: it lands in the pipeline's To review.
										pipelineId: activePipelineId,
										addToReviewQueue: true,
									},
									at,
									// An export kept for later has always gone to a cloud editor; the
									// picker beside the time can send it to a tab or leave it to the settings.
									runOn ?? "cloud",
								);
								return t("runLater.scheduled");
							}
						: undefined
				}
				duration={exportDurationSec}
				projectWidth={project.settings?.width ?? 1920}
				projectHeight={project.settings?.height ?? 1080}
				playheadTime={playheadPosition}
				initialKind={exportDialogKind}
			/>

			{completeExport && (
				<ExportCompleteModal
					blob={completeExport.blob}
					filename={completeExport.filename}
					uploadedUrl={completeExport.url}
					savedLocally={completeExport.savedLocally}
					savedToWp={completeExport.savedToWp}
					pipelineId={activePipelineId}
					pipelines={pipelines}
					projectName={project.name || "export"}
					durationSec={
						completeExport.written?.durationSec ?? project.timeline?.duration ?? 0
					}
					written={completeExport.written}
					onClose={() => setCompleteExport(null)}
					onQueued={(pipelineId) => onExportQueued?.(pipelineId)}
					onOpenPublish={(pipelineId) => {
						setCompleteExport(null);
						onOpenPublish?.(pipelineId);
					}}
				/>
			)}

			<SettingsDialog />
			<UpgradeModal
				open={upgradeOpen}
				onOpenChange={(open) => (open ? openUpgrade() : closeUpgrade())}
				currentProductId={currentProductId}
			/>

			<SocialAccountsPanel
				isOpen={isSocialOpen}
				onClose={() => setIsSocialOpen(false)}
			/>

			<MonetizationPanel
				isOpen={isMonetizationOpen}
				onClose={() => setIsMonetizationOpen(false)}
			/>

			<InspirationPanel pipelineId={activePipelineId} />

			<GenerateHubPanel />

			<AccessHubPanel
				isOpen={isAccessOpen}
				onClose={() => setIsAccessOpen(false)}
				initialTab={accessTab}
				onBrowseAiAccount={(providerId) => {
					setIsAccessOpen(false);
					useProviderPanelStore.getState().open(providerId);
				}}
			/>

			{/* A pairing link's question for a signed-in editor; the guest page mounts its own (agent-connect.tsx). */}
			{agentBridgeEnabled() && getEditorHost().director.accountTools ? <AgentPairingAsk /> : null}
			<DesktopAgentLink />
		</>
	);
};

export default Toolbar;
