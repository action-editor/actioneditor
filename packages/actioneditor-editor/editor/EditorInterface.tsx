import { Tooltip, TooltipContent, TooltipTrigger } from "@actioneditor/ui";
import { readActiveRail, writeActiveRail } from "@/lib/editor/active-rail";
import { ChevronLeft, ChevronUp, PanelRight, SlidersHorizontal } from "lucide-react";
import { useTranslations } from "use-intl";
import React, {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { loadInstalledPresetPacks } from "@/lib/presets/installed-packs";
import { parseIdList } from "@/lib/source/project-kit";
import type { ReviewQueueItem } from "@/lib/clip/review-actions";
import { setMcpPipelineSwitchHandler } from "@/packages/actioneditor-editor/services/mcp-relay-client";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import {
	disposeEffectsBridge,
	initializeEffectsBridge,
} from "../bridges/effects-bridge";
import {
	disposeMediaBridge,
	initializeMediaBridge,
} from "../bridges/media-bridge";
import {
	disposePlaybackBridge,
	initializePlaybackBridge,
} from "../bridges/playback-bridge";
import {
	disposeRenderBridge,
	initializeRenderBridge,
} from "../bridges/render-bridge";
import {
	disposeTransitionBridge,
	getTransitionBridge,
	initializeTransitionBridge,
} from "../bridges/transition-bridge";
import { PanelErrorBoundary } from "../ErrorBoundary";
import { ToastContainer } from "../Toast";
import { useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { useResponsiveLayout } from "../hooks/useResponsiveLayout";
import type { ExportQualityArgs } from "../services/export-quality-args";
import { useMcpCurrentJob } from "../services/use-mcp-relay-activity";
import { useEngineStore } from "../stores/engine-store";
import { useGenerateVideoStore } from "../stores/generate-video-store";
import { useIdeaVideoStore } from "./idea-video/idea-video-store";
import { libraryFileKind } from "./library-file-kind";
import { IdeaVideoWindow } from "./idea-video/IdeaVideoWindow";
import { useProjectStore } from "../stores/project-store";
import { hydrateTaskPreferences } from "../stores/settings-store";
import { useUIStore } from "../stores/ui-store";
import { useVoicesStore } from "../stores/voices-store";
import { registerFeatures } from "../tour";
import { keyframesUnavailableReason } from "./clip-keyframes";
import {
	findEditorKeyframeClip,
	writeEditorClipKeyframes,
} from "./clip-keyframes-store";
import { EditorSessionFrames } from "./EditorSessionFrames";
import { startPluginBroker } from "../services/plugins/broker";
// Registers the built-in side panels (Inspector, Keyframe Editor, History,
// Audio Mixer, Training, Community, the plugin's own) in ./panel-registry.ts.
import "./builtin-panels";
import { builtinPart, isBuiltinPanelHidden, isPartHidden } from "./builtin-parts";
import { getSidePanel, phoneOverlays, phoneQuickPanels, resolvePhoneSheet, shownSidePanels, type SidePanelContext } from "./panel-registry";
import { useHiddenParts, usePanelTitle, useSidePanels } from "./use-builtin-parts";
import { EditorTabBar } from "./EditorTabBar";
import { EditorTourProvider } from "./EditorTourProvider";
import { AiRecipeWatcher } from "./AiRecipeWatcher";
import { GeneratedVideoReview } from "./GeneratedVideoReview";
import { GeneratedVideosDropdown } from "./GeneratedVideosDropdown";
import { InspectorPanel } from "./InspectorPanel";
import { KeyboardShortcutsOverlay } from "./KeyboardShortcutsOverlay";
import { LivestreamDetailDrawer } from "./LivestreamDetailDrawer";
import { MobilePipelinePanelGate } from "./MobilePipelinePanelGate";
import { pipelinePanelBlock, resolvedPanelBlock } from "./mobile-pipeline-panels";
import { PipelineDetailDrawer } from "./PipelineDetailDrawer";
import {
	PipelineSidebar,
	useLivestreamPlaylists,
	usePipelineConfigs,
} from "./PipelineSidebar";
import { CourseSalesPage } from "../training/CourseSalesPage";
import { LessonView } from "../training/LessonView";
import { courseForSale, useTrainingStore } from "../training/training-store";
import { BoardSalesPage } from "../community/BoardSalesPage";
import { ThreadView } from "../community/ThreadView";
import { lockedBoard, takeThreadFromAddress, useCommunityStore } from "../community/community-store";
import { requestRailSection } from "@/lib/rail/sections";
import { Preview } from "./Preview";
import { ReviewQueueRail } from "./ReviewQueueRail";
import { ScriptViewDialog } from "./ScriptViewDialog";
import { SearchModal } from "./SearchModal";
import { SECTION_REGISTRY } from "./search-registry";
import { Timeline } from "./Timeline";
import { Toolbar } from "./Toolbar";
import { useEditorPipelineScope } from "./useEditorPipelineScope";

/**
 * In extremely-narrow (mobile) mode the workspace shows the pipeline rail plus
 * exactly one panel at a time. This identifies which panel is currently shown
 * over the preview ("preview" = none, i.e. the base preview is visible).
 *
 * The panels are the registry's phone sheets (./panel-registry.ts,
 * `phoneSheets`): the id is a registered panel's, so one added there, or
 * hidden by a plugin, is added or hidden here.
 */
export type MobilePanelId = "preview" | MobileOpenablePanel;

/** Panel to open in mobile single-panel mode: a registered panel's id (excludes the "preview" base). */
export type MobileOpenablePanel = string;

/** Dragged timeline height survives reloads; see the resize handler below. */
const TIMELINE_HEIGHT_KEY = "openreel:editor:timelineHeight";
/** Dock mode survives reloads; must not overwrite the saved drag height. */
const TIMELINE_DOCK_KEY = "openreel:editor:timelineDock";
/** Last non-hidden dock, so hide → reload → show returns to the strip or full. */
const TIMELINE_DOCK_RESTORE_KEY = "openreel:editor:timelineDockRestore";
/** Toolbar + ruler + one large track. */
const MIN_TIMELINE_HEIGHT = 160;
/** Collapsed strip is the timeline toolbar only (`h-12`). */
const COLLAPSED_TIMELINE_HEIGHT = 48;
/** Largest share of the editor the timeline may take, for both drag and maximize. */
const MAX_TIMELINE_FRACTION = 0.6;
/** Until the user drags it, the timeline takes this share of the editor... */
const DEFAULT_TIMELINE_FRACTION = 0.36;
/** ...up to its old fixed height (smaller on phones). */
const DEFAULT_TIMELINE_MAX = 320;
const DEFAULT_TIMELINE_MAX_MOBILE = 200;
/** Preview and side panels keep at least this much height above the timeline. */
const MIN_WORKSPACE_HEIGHT = 220;
/** The resize handle between them (`h-1`). */
const TIMELINE_HANDLE_HEIGHT = 4;

/**
 * Default timeline height for an editor `rootHeight` tall: a share of it rather
 * than a fixed 320px, which left a 30px-wide preview on a 577px-tall window.
 */
function defaultTimelineHeight(rootHeight: number, isMobile: boolean): number {
	const cap = isMobile ? DEFAULT_TIMELINE_MAX_MOBILE : DEFAULT_TIMELINE_MAX;
	if (rootHeight <= 0) return cap;
	return Math.round(
		Math.min(cap, Math.max(MIN_TIMELINE_HEIGHT, rootHeight * DEFAULT_TIMELINE_FRACTION)),
	);
}

type TimelineDock = "expanded" | "collapsed" | "hidden";

function persistTimelineDock(
	dock: TimelineDock,
	restore?: Exclude<TimelineDock, "hidden">,
): void {
	try {
		localStorage.setItem(TIMELINE_DOCK_KEY, dock);
		if (restore) localStorage.setItem(TIMELINE_DOCK_RESTORE_KEY, restore);
	} catch {
		/* storage unavailable (private mode / blocked) */
	}
}

/**
 * Auto-save initialization hook
 */
const useAutoSave = () => {
	const { initializeAutoSave } = useProjectStore();

	useEffect(() => {
		initializeAutoSave().catch(console.error);
	}, [initializeAutoSave]);
};

/**
 * Load this device's local-AI model choices from the backend.
 *
 * The store persists them to localStorage, but that is not the only writer: an
 * agent calling `ai_set_model_for_task` writes to the backend directly, and a
 * second browser on the same device never saw the choice at all.
 */
const useHydrateAiPreferences = () => {
	useEffect(() => {
		void hydrateTaskPreferences();
	}, []);
};

/**
 * Draw library and filmstrip thumbnails again for media opened from a save,
 * which carries the files but not the pictures drawn at import.
 */
const useRestoreThumbnails = () => {
	useEffect(() => {
		let stop: (() => void) | undefined;
		let cancelled = false;
		void (async () => {
			const [{ watchMissingThumbnails }, { getMediaBridge, initializeMediaBridge }] = await Promise.all([
				import("../services/restore-thumbnails"),
				import("../bridges/media-bridge"),
			]);
			if (cancelled) return;
			stop = watchMissingThumbnails(useProjectStore as never, async (blob, type) => {
				const bridge = getMediaBridge();
				if (!bridge.isInitialized()) await initializeMediaBridge();
				return bridge.generateThumbnailsForMedia(blob, type);
			});
		})();
		return () => {
			cancelled = true;
			stop?.();
		};
	}, []);
};

/**
 * Engine and bridge initialization hook
 * Ensures all engines and bridges are fully initialized before rendering editor
 */
const useEngineInitialization = () => {
	const { initialize, initialized, initializing, initError } = useEngineStore();
	const [bridgesReady, setBridgesReady] = useState(false);
	/** A key under toolbar.rail.init; "error" shows the failure message. */
	const [initStatus, setInitStatus] = useState<
		| "starting"
		| "videoEngine"
		| "mediaBridge"
		| "playbackBridge"
		| "renderBridge"
		| "effectsBridge"
		| "transitionBridge"
		| "error"
	>("starting");
	const [localError, setLocalError] = useState<string | null>(null);

	useEffect(() => {
		let isMounted = true;
		let unsubscribeWait: (() => void) | undefined;

		const engineSettled = (state: {
			initialized: boolean;
			initError: string | null;
		}) => Boolean(state.initialized || state.initError);

		const waitForEngine = () =>
			new Promise<void>((resolve) => {
				const finish = () => {
					unsubscribeWait?.();
					unsubscribeWait = undefined;
					resolve();
				};
				unsubscribeWait = useEngineStore.subscribe((state) => {
					if (engineSettled(state)) finish();
				});
				// Subscribe-after-complete race: the host warms the engine while this
				// screen still says "Initializing editor...". If that finishes between
				// getState() and subscribe(), the listener never fires.
				if (engineSettled(useEngineStore.getState())) finish();
			});

		const initAll = async () => {
			try {
				const currentState = useEngineStore.getState();
				if (!currentState.initialized && !currentState.initializing) {
					setInitStatus("videoEngine");
					await initialize();
				} else if (currentState.initializing) {
					setInitStatus("videoEngine");
					await waitForEngine();
				}

				if (!isMounted) return;

				const engineState = useEngineStore.getState();
				if (!engineState.initialized) {
					throw new Error(
						engineState.initError || "Engine initialization failed",
					);
				}

				setInitStatus("mediaBridge");
				await initializeMediaBridge();
				if (!isMounted) return;

				setInitStatus("playbackBridge");
				await initializePlaybackBridge();
				if (!isMounted) return;

				setInitStatus("renderBridge");
				await initializeRenderBridge();
				if (!isMounted) return;

				setInitStatus("effectsBridge");
				const projectState = useProjectStore.getState();
				const { width, height } = projectState.project.settings;
				try {
					await initializeEffectsBridge(width, height);
				} catch (effectsError) {
					console.error(
						"[EditorInterface] EffectsBridge initialization failed:",
						effectsError,
					);
				}
				if (!isMounted) return;

				setInitStatus("transitionBridge");
				try {
					initializeTransitionBridge(width, height);
					// A reopened project already has its transitions; the preview only
					// renders the ones in the bridge's map, so seed it from the project.
					getTransitionBridge().syncFromTracks(
						projectState.project.timeline.tracks,
					);
				} catch (transitionError) {
					console.error(
						"[EditorInterface] TransitionBridge initialization failed:",
						transitionError,
					);
				}
				if (!isMounted) return;

				setBridgesReady(true);
			} catch (error) {
				console.error("Failed to initialize engines/bridges:", error);
				if (isMounted) {
					setLocalError(
						error instanceof Error ? error.message : "Unknown error",
					);
					setInitStatus("error");
				}
			}
		};

		void initAll();

		return () => {
			isMounted = false;
			unsubscribeWait?.();
			disposePlaybackBridge();
			disposeMediaBridge();
			disposeRenderBridge();
			disposeEffectsBridge();
			disposeTransitionBridge();
		};
		// Do not depend on `initialized` / `initializing`. Those flip when the host
		// warm-up finishes; re-running this effect disposes bridges mid-init and
		// the next pass can wait forever on a stale EffectsBridge promise.
		// A Make 16:9 from 9:16 is a light compiled edit, so this screen mounts
		// while that warm-up is still in flight — the original 9:16 often does not.
	}, [initialize]);

	return {
		initialized: initialized && bridgesReady,
		initializing: initializing || (!bridgesReady && initialized),
		initError: initError || localError,
		initStatus,
	};
};

/**
 * Main Editor Interface Component
 */
export const EditorInterface: React.FC = () => {
	const t = useTranslations("toolbar.rail");
	const tDialogs = useTranslations("editorDialogs.editorInterface");
	const { initialized, initializing, initError, initStatus } =
		useEngineInitialization();

	const { showShortcutsOverlay, setShowShortcutsOverlay } =
		useKeyboardShortcuts();
	useAutoSave();
	useHydrateAiPreferences();
	useRestoreThumbnails();

	const { layoutMode, isCompact, isMobile } = useResponsiveLayout();
	const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);
	const compactDrawerOpen = isCompact && !isMobile && mobileInspectorOpen;

	// Escape closes the compact drawers. Window capture runs before the shortcut
	// service, which claims Escape on the document; a menu or dialog open inside
	// the drawer gets the key to itself.
	useEffect(() => {
		if (!compactDrawerOpen) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			const target = e.target instanceof Element ? e.target : null;
			if (target?.closest('[role="menu"], [role="listbox"], [role="dialog"]')) {
				return;
			}
			setMobileInspectorOpen(false);
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [compactDrawerOpen]);
	// Extremely-narrow single-panel navigation: which panel is shown over the
	// preview. "preview" means the base preview is visible (no overlay).
	// `mobilePanel` itself is worked out further down, once the parts a plugin
	// has hidden are known: a hidden panel shows the preview instead.
	const [chosenMobilePanel, setMobilePanel] = useState<MobilePanelId>("preview");

	// Selecting a clip should reveal its properties on every layout. The desktop
	// rail is store-driven (`focusInspector`), but the compact drawer and the
	// mobile single-panel view are local state, so they follow the nonce.
	const inspectorFocusNonce = useUIStore((s) => s.inspectorFocusNonce);
	useEffect(() => {
		if (inspectorFocusNonce === 0) return;
		// The phone's Keyframe Editor stays open: a clip picked on the timeline
		// under it shows that clip's keyframes there.
		if (isMobile) {
			setMobilePanel((cur) => (cur === "keyframes" ? cur : "inspector"));
		} else if (isCompact) setMobileInspectorOpen(true);
	}, [inspectorFocusNonce, isMobile, isCompact]);

	// Pipeline sidebar state
	const {
		pipelines,
		loading: pipelinesLoading,
		createPipeline,
		updatePipelineName,
		deletePipeline,
		refresh: refreshPipelines,
	} = usePipelineConfigs();
	const {
		livestreams,
		loading: livestreamsLoading,
		refresh: refreshLivestreams,
		createLivestream,
	} = useLivestreamPlaylists();
	const [activePipelineId, setActivePipelineId] = useState<string | null>(null);
	const [activeLivestreamId, setActiveLivestreamId] = useState<string | null>(
		null,
	);
	const [livestreamDetailCollapsed, setLivestreamDetailCollapsed] =
		useState(false);
	const [creatingLivestream, setCreatingLivestream] = useState(false);
	// When true, the pipeline stays selected but its detail panel is minimized.
	const [pipelineDetailCollapsed, setPipelineDetailCollapsed] = useState(false);
	const [creatingPipeline, setCreatingPipeline] = useState(false);
	const [reviewItem, setReviewItem] = useState<ReviewQueueItem | null>(null);
	/** The phone's sheet a video was chosen from: it gives way to the video, and comes back when that is closed. */
	const [reviewSheet, setReviewSheet] = useState<MobilePanelId>("preview");
	const [reviewReloadToken, setReviewReloadToken] = useState(0);
	// Every panel opens when asked. Pipeline and Review Queue with no
	// pipeline to show open on MobilePipelinePanelGate, which says what is
	// missing and offers it. They used to refuse here, which also lost "Publish"
	// from the export: it selects the pipeline and opens Review in the same
	// tick, while this callback still held the previous (empty) selection.
	const openMobilePanel = useCallback((p: MobileOpenablePanel) => {
		setMobilePanel(p);
	}, []);
	const guestSession = useUIStore((s) => s.sessionMode === "guest");

	// Persist the active pipeline selection across reloads, scoped per
	// experience. Without this, the drawer closes on reload and the user has to
	// re-pick the pipeline (and re-open the source folder) before saved clip
	// ideas / transcripts reappear.
	const restoredRailRef = useRef(false);
	useEffect(() => {
		if (restoredRailRef.current) return;
		if (pipelinesLoading || livestreamsLoading) return;
		restoredRailRef.current = true;
		try {
			const railScope = guestSession ? "guest" : "account";
			const savedLive = readActiveRail("livestream", railScope);
			const saved = readActiveRail("pipeline", railScope);
			// `?pipeline=<id>` (a plan page's link) opens that one, once.
			const address = new URL(window.location.href);
			const asked = address.searchParams.get("pipeline");
			if (asked !== null) {
				const [plan, opening] = ["plan", "idea"].map((name) => address.searchParams.get(name));
				if (plan && opening && pipelines.some((p) => p.id === asked)) useIdeaVideoStore.getState().open({ plan, opening, pipelineId: asked });
				for (const name of ["pipeline", "plan", "idea"]) address.searchParams.delete(name);
				window.history.replaceState(window.history.state, "", address);
			}
			if (asked && pipelines.some((p) => p.id === asked)) {
				setActivePipelineId(asked);
				setActiveLivestreamId(null);
				setPipelineDetailCollapsed(false);
			} else if (savedLive && livestreams.some((p) => p.id === savedLive)) {
				setActiveLivestreamId(savedLive);
				setActivePipelineId(null);
			} else if (saved && pipelines.some((p) => p.id === saved)) {
				setActivePipelineId(saved);
			}
		} catch {
			/* localStorage unavailable — non-critical */
		}
	}, [
		guestSession,
		pipelinesLoading,
		livestreamsLoading,
		pipelines,
		livestreams,
	]);

	useEffect(() => {
		// Don't clobber the stored value before the initial restore has run.
		if (!restoredRailRef.current) return;
		try {
			const railScope = guestSession ? "guest" : "account";
			writeActiveRail("pipeline", railScope, activePipelineId);
			writeActiveRail("livestream", railScope, activeLivestreamId);
		} catch {
			/* localStorage unavailable — non-critical */
		}
	}, [activePipelineId, activeLivestreamId, guestSession]);

	const handleCreatePipeline = useCallback(async () => {
		if (creatingPipeline) return;
		setCreatingPipeline(true);
		try {
			const created = await createPipeline();
			if (created) {
				setActivePipelineId(created.id);
				setActiveLivestreamId(null);
			}
		} finally {
			setCreatingPipeline(false);
		}
	}, [creatingPipeline, createPipeline]);

	// Upload a pipeline zip ("Download a copy" on any computer): into this
	// browser for a guest, into the account otherwise (services/pipeline-transfer.ts).
	const [importingPipeline, setImportingPipeline] = useState(false);
	const handleImportPipeline = useCallback(
		async (file: File) => {
			if (importingPipeline) return;
			setImportingPipeline(true);
			const { toast } = await import("../stores/notification-store");
			toast.info(t("openingPipeline"), file.name);
			try {
				const { importSnapshotToAccount, importSnapshotToDevice, readPipelineZip } = await import("../services/pipeline-transfer");
				const snapshot = await readPipelineZip(file);
				const toDevice = guestSession;
				const out = toDevice ? await importSnapshotToDevice(snapshot) : await importSnapshotToAccount(snapshot);
				await refreshPipelines();
				setActivePipelineId(out.pipelineId);
				setActiveLivestreamId(null);
				if (out.notes.length) toast.warning(t("openedWithGaps", { name: snapshot.name }), out.notes.join(" "));
				else toast.success(t("opened", { name: snapshot.name }), toDevice ? t("savedOnDevice") : t("savedToAccount"));
			} catch (err) {
				toast.error(t("couldNotOpenPipeline"), err instanceof Error ? err.message : String(err));
			} finally {
				setImportingPipeline(false);
			}
		},
		[importingPipeline, guestSession, refreshPipelines, t],
	);

	const handleCreateLivestream = useCallback(async () => {
		if (creatingLivestream) return;
		setCreatingLivestream(true);
		try {
			const created = await createLivestream();
			if (created) {
				setActiveLivestreamId(created.id);
				setActivePipelineId(null);
				setLivestreamDetailCollapsed(false);
			}
		} finally {
			setCreatingLivestream(false);
		}
	}, [creatingLivestream, createLivestream]);

	const selectPipeline = useCallback((id: string | null) => {
		setActivePipelineId(id);
		setActiveLivestreamId(null);
		if (id) setPipelineDetailCollapsed(false);
	}, []);

	// Training: the section decides the
	// main area, so a pipeline or livestream chosen anywhere closes the course.
	//
	// A plugin may hide built-in parts (services/plugins/builtins.ts): a rail
	// section (`rail.<id>`) takes its panel and its main-area pages with it, a
	// side panel (`panel.<id>`) only itself. Everything below reads the flags
	// worked out here, so a hidden part is never half drawn. With no plugin
	// nothing is hidden and every flag is what it was.
	// The part ids and the gates are ./builtin-parts.ts: ask `isPartHidden` /
	// `isBuiltinPanelHidden`, never the set itself. A new panel is a row there
	// and a `render` in ./builtin-panels.tsx, not more JSX in this file.
	const hiddenParts = useHiddenParts();
	const panelTitle = usePanelTitle();
	// The side panels are drawn from the registry further down; subscribed
	// here (before the loading screen's early return), so a panel registered
	// or taken out later redraws the shell.
	useSidePanels();
	const trainingSectionShown = !isPartHidden(builtinPart("rail", "training"), hiddenParts);
	const communitySectionShown = !isPartHidden(builtinPart("rail", "community"), hiddenParts);
	const trainingCourseId = useTrainingStore((st) => st.activeCourseId);
	const trainingPanelCollapsed = useTrainingStore((st) => st.panelCollapsed);
	const trainingPanelOpen =
		!!trainingCourseId && !trainingPanelCollapsed && !isBuiltinPanelHidden("training", hiddenParts);
	const trainingLessonOpen = useTrainingStore((st) => st.activeLessonId !== null) && trainingSectionShown;
	// A course with locked lessons shows its sales page; on a small screen the panel makes room for it.
	const trainingSalesOpen = useTrainingStore((st) => !!courseForSale(st)) && trainingSectionShown;
	// Community (C1) works the same way, and a board and a course close each other.
	const communityBoardId = useCommunityStore((st) => st.activeBoardId);
	const communityPanelCollapsed = useCommunityStore((st) => st.panelCollapsed);
	// A locked board has no threads to list: its sales page fills the main area instead.
	const communityLocked = useCommunityStore((st) => !!lockedBoard(st)) && communitySectionShown;
	const communityPanelOpen =
		!!communityBoardId &&
		!communityPanelCollapsed &&
		!communityLocked &&
		!isBuiltinPanelHidden("community", hiddenParts);
	const communityThreadOpen = useCommunityStore((st) => st.activeThreadId !== null) && communitySectionShown;
	// The two drawers beside the rail, and the phone's panels.
	const pipelineDrawerHidden = isBuiltinPanelHidden("pipeline", hiddenParts);
	const livestreamDrawerHidden = isBuiltinPanelHidden("livestream", hiddenParts);
	const inspectorHidden = isBuiltinPanelHidden("inspector", hiddenParts);
	const pipelineDrawerOpen = !!activePipelineId && !pipelineDetailCollapsed && !pipelineDrawerHidden;
	const livestreamDrawerOpen = !!activeLivestreamId && !livestreamDetailCollapsed && !livestreamDrawerHidden;
	// The phone shows one panel at a time, a sheet from the registry; one that
	// is hidden, replaced or no longer registered gives way to the preview.
	// The livestream's drawer has no sheet of its own: it is shown in the
	// pipeline's, so that sheet follows the livestream's part then.
	const livestreamInPipelineSheet = chosenMobilePanel === "pipeline" && !activePipelineId && !!activeLivestreamId;
	const mobilePanelHidden =
		chosenMobilePanel === "preview"
			? false
			: livestreamInPipelineSheet
				? livestreamDrawerHidden
				: resolvePhoneSheet(chosenMobilePanel, hiddenParts) === null;
	const mobilePanel: MobilePanelId = mobilePanelHidden ? "preview" : chosenMobilePanel;
	const openReviewFromSheet = (item: ReviewQueueItem) => {
		setReviewItem(item);
		setReviewSheet(mobilePanel);
		setMobilePanel("preview");
	};
	// Forget the hidden choice, so the panel does not spring open by itself
	// when the plugin that hid it is switched off.
	useEffect(() => {
		if (mobilePanelHidden) setMobilePanel("preview");
	}, [mobilePanelHidden]);
	// A lesson, a thread or a sales page fills the main area, and the Inspector
	// has nothing of theirs to show: it folds away until that page closes.
	// (They sit at z-21: the preview's player bar is z-20 and later in the
	// page, so at z-20 it covered their last lines.)
	// The timeline (and the audio mixer above it) folds away with it, so the
	// page gets the editor's whole height; the member's own dock choice is kept.
	const mainAreaCovered = trainingLessonOpen || trainingSalesOpen || communityThreadOpen || communityLocked;
	useEffect(() => {
		if (activePipelineId || activeLivestreamId) {
			useTrainingStore.getState().close();
			useCommunityStore.getState().close();
		}
	}, [activePipelineId, activeLivestreamId]);
	useEffect(() => {
		if (trainingCourseId) useCommunityStore.getState().close();
	}, [trainingCourseId]);
	useEffect(() => {
		if (communityBoardId) useTrainingStore.getState().close();
	}, [communityBoardId]);
	// The link in a reply email (`?thread=<id>`) opens its thread over the editor.
	useEffect(() => {
		const thread = takeThreadFromAddress();
		if (!thread) return;
		requestRailSection("community", false);
		useCommunityStore.getState().openThread(thread);
	}, []);

	// The bottom bar's Upcoming list asks for a pipeline's settings (a projected
	// Auto generation or Auto post row → Settings): select the pipeline, show
	// its drawer and land on the tab that holds the schedule. preventDefault
	// tells the bar the editor took it.
	useEffect(() => {
		const onOpen = (ev: Event) => {
			const detail = (
				ev as CustomEvent<{ pipelineId?: string; tab?: string; publishPanel?: string }>
			).detail;
			const id = detail?.pipelineId;
			if (!id || !pipelines.some((p) => p.id === id)) return;
			ev.preventDefault();
			selectPipeline(id);
			if (isMobile) setMobilePanel("pipeline");
			// The drawer mounts on the next render; hand it the tab after that.
			window.setTimeout(() => {
				window.dispatchEvent(
					new CustomEvent("open-pipeline-tab", {
						detail: { pipelineId: id, tab: detail?.tab, publishPanel: detail?.publishPanel },
					}),
				);
			}, 80);
		};
		window.addEventListener("ae:open-pipeline-settings", onOpen);
		return () => window.removeEventListener("ae:open-pipeline-settings", onOpen);
	}, [pipelines, selectPipeline, isMobile]);

	// The phone's Review Queue opens on the pipeline picked in the rail, else
	// the open template's own pipeline: the same lookup ReviewQueueRail makes
	// (resolvePanelPipeline). The phone asked to pick a pipeline even when the
	// open template belonged to one.
	const panelScope = useEditorPipelineScope(activePipelineId, {
		preferSelected: true,
	});

	// Publish from the export dialog, on a layout wider than a phone: the
	// pipeline's settings drawer opens on Publish, at "To review". Cleared once
	// the drawer has it, so a drawer opened later starts where it was left.
	const [publishRequestKey, setPublishRequestKey] = useState(0);
	useEffect(() => {
		if (publishRequestKey) setPublishRequestKey(0);
	}, [publishRequestKey]);
	const openPublish = useCallback(
		(pipelineId: string) => {
			selectPipeline(pipelineId);
			setReviewReloadToken((t) => t + 1);
			if (isMobile) {
				openMobilePanel("review");
				return;
			}
			setMobileInspectorOpen(false);
			setPublishRequestKey(Date.now());
		},
		[isMobile, openMobilePanel, selectPipeline],
	);

	/**
	 * Send an export the local encoder cannot write to a render machine.
	 *
	 * Returning null means "nowhere could take it" — the route answers that for
	 * both a missing render box and a 503 — and the toolbar turns it into an
	 * explanation rather than silently falling back to a smaller local file.
	 */
	const enqueueBackendExport = useCallback(
		async (request: {
			templateId: string;
			width: number;
			height: number;
			format: string;
			codec: string;
		} & ExportQualityArgs): Promise<{ jobId: string } | { videoUrl: string } | null> => {
			const res = await fetch("/api/editor/export/offload", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(request),
			});
			const json = (await res.json()) as Record<string, unknown>;
			if (!res.ok) {
				throw new Error(String(json.error ?? "Could not queue the render"));
			}
			if (json.available === false) return null;
			if (typeof json.jobId === "string") return { jobId: json.jobId };
			// Finished inside the request. Vanishingly rare for a whole render, but a
			// very short clip can beat the hand-off window, and there is then no job
			// row left to poll.
			const result = (json.result ?? {}) as Record<string, unknown>;
			if (typeof result.videoUrl === "string" && result.videoUrl) {
				return { videoUrl: result.videoUrl };
			}
			throw new Error("The render finished but returned no file");
		},
		[],
	);

	const selectLivestream = useCallback((id: string | null) => {
		setActiveLivestreamId(id);
		if (id) {
			setActivePipelineId(null);
			setLivestreamDetailCollapsed(false);
		}
	}, []);

	/**
	 * The active pipeline's sources, as still-picker hints.
	 *
	 * `source_kit` is the pipeline's selected files as the server normalizes
	 * them, which is what the drawer shows under Sources — so a hop's start/end
	 * still can be picked from the same list in either place.
	 */
	const activePipelineSourceHints = useMemo(() => {
		const files =
			pipelines.find((p) => p.id === activePipelineId)?.source_kit
				?.selectedFiles ?? {};
		return Object.values(files)
			.filter((file) => Boolean(file.url))
			.map((file) => ({
				url: file.url,
				name: file.name || "Source",
				contentType: file.contentType,
			}));
	}, [pipelines, activePipelineId]);

	// The Generate Video modal can be opened from the toolbar or the inspector,
	// neither of which knows about the pipeline rail, so the selection is
	// published here instead of threaded through them.
	useEffect(() => {
		useGenerateVideoStore.getState().setPipelineId(activePipelineId);
	}, [activePipelineId]);

	useEffect(() => {
		useGenerateVideoStore.getState().setSourceFiles(activePipelineSourceHints);
	}, [activePipelineSourceHints]);

	// Voices modal: same publication as Generate Video, plus the pipeline's
	// voice ids (hydrate-once so a list refetch cannot undo a tick).
	const activePipeline = pipelines.find((p) => p.id === activePipelineId);

	useEffect(() => {
		useVoicesStore.getState().setPipelineId(activePipelineId);
		useVoicesStore
			.getState()
			.setRestrictToSelection(Boolean(activePipeline?.shared_role));
	}, [activePipelineId, activePipeline?.shared_role]);

	useEffect(() => {
		useVoicesStore.getState().setSourceFiles(activePipelineSourceHints);
	}, [activePipelineSourceHints]);

	useEffect(() => {
		if (!activePipelineId || !activePipeline) return;
		useVoicesStore
			.getState()
			.hydrateVoiceIds(
				parseIdList(activePipeline.generation_settings?.voiceIds),
			);
	}, [activePipelineId, activePipeline]);

	// MCP relay: when a generate job targets another of the user's pipelines,
	// select it here (full editor lists cross-experience) and open Generate —
	// the experience in the page address must not block running that pipeline.
	useEffect(() => {
		setMcpPipelineSwitchHandler((pipelineId) => {
			if (!pipelines.some((p) => p.id === pipelineId)) return false;
			setActivePipelineId(pipelineId);
			setPipelineDetailCollapsed(false);
			try {
				window.dispatchEvent(
					new CustomEvent("mcp-open-generate-tab", { detail: { pipelineId } }),
				);
			} catch {
				/* non-critical */
			}
			return true;
		});
		return () => setMcpPipelineSwitchHandler(null);
	}, [pipelines]);

	// The Claude artifact has no server to wake its Auto schedule: the tab keeps
	// it, running each due pipeline while it stays open.
	const pipelineIdsRef = useRef<string[]>([]);
	pipelineIdsRef.current = pipelines.map((p) => p.id);
	useEffect(() => {
		if (!isClaudeArtifact()) return;
		let stop: (() => void) | null = null;
		let cancelled = false;
		void import("../services/artifact-auto-schedule").then((m) => {
			if (!cancelled) stop = m.startArtifactAutoScheduler(() => pipelineIdsRef.current);
		});
		return () => {
			cancelled = true;
			stop?.();
		};
	}, []);

	const {
		keyframeEditorOpen,
		setKeyframeEditorOpen,
		selectedItems,
		panels,
		setPanelVisible,
		togglePanel,
		isHistoryOpen,
		setHistoryOpen,
		activeModal,
		openModal,
		closeModal,
	} = useUIStore();

	const { project } = useProjectStore();
	const generationInProgress = useProjectStore((s) => s.generationInProgress);
	// The automated (MCP/relay) job currently running, if any — lets the
	// read-only overlay name what's happening (render/voiceover/transcribe)
	// rather than a generic "Generating…".
	const currentMcpJob = useMcpCurrentJob();

	React.useEffect(() => {
		const handleCmdK = (e: KeyboardEvent) => {
			if ((e.metaKey || e.ctrlKey) && e.key === "k") {
				e.preventDefault();
				openModal("search");
			}
		};
		window.addEventListener("keydown", handleCmdK);
		return () => window.removeEventListener("keydown", handleCmdK);
	}, [openModal]);

	React.useEffect(() => {
		registerFeatures(
			SECTION_REGISTRY.map((item) => ({
				id: item.id,
				name: item.name,
				description: item.description,
				keywords: item.keywords,
				category: item.category,
				sectionId: item.sectionId,
			})),
		);
	}, []);

	const [selectedKeyframeIds, setSelectedKeyframeIds] = React.useState<
		string[]
	>([]);
	const [copiedKeyframes, setCopiedKeyframes] = React.useState<
		import("@actioneditor/core").Keyframe[]
	>([]);

	// The Keyframe Editor's clip: the first selected clip wherever it lives (the
	// tracks, the title or graphics engine, the 3D scene engine). It used to look
	// only at the tracks, so a selected title read "Select a clip with keyframes
	// to edit"; and it was keyed on the getter, a stable function, so picking
	// another clip did not change it until the project did. The lookup reads
	// the stores, so `project` is the dependency that says one of them changed.
	// biome-ignore lint/correctness/useExhaustiveDependencies: project is the change signal (above)
	const keyframeEditorTarget = React.useMemo(() => {
		const clipId = selectedItems.find(
			(s) =>
				s.type === "clip" || s.type === "text-clip" || s.type === "shape-clip",
		)?.id;
		if (!clipId) {
			return {
				clip: null,
				reason: selectedItems.some((s) => s.type === "subtitle")
					? t("captionsNoKeyframes")
					: null,
			};
		}
		const found = findEditorKeyframeClip(clipId);
		const reason = found ? keyframesUnavailableReason(found.kind) : null;
		return { clip: reason ? null : found, reason };
		// `project`: every engine write replaces it, so an edit to a title or a
		// shape shows here as well as one to a media clip.
	}, [selectedItems, project]);
	const selectedClip = keyframeEditorTarget.clip;

	const handleUpdateKeyframe = React.useCallback(
		(
			keyframeId: string,
			updates: Partial<import("@actioneditor/core").Keyframe>,
		) => {
			if (!selectedClip) return;
			const keyframes = selectedClip.keyframes.map((kf) =>
				kf.id === keyframeId ? { ...kf, ...updates } : kf,
			);
			writeEditorClipKeyframes(selectedClip, keyframes);
		},
		[selectedClip],
	);

	const handleDeleteKeyframe = React.useCallback(
		(keyframeId: string) => {
			if (!selectedClip) return;
			const keyframes = selectedClip.keyframes.filter(
				(kf) => kf.id !== keyframeId,
			);
			writeEditorClipKeyframes(selectedClip, keyframes);
			setSelectedKeyframeIds((prev) => prev.filter((id) => id !== keyframeId));
		},
		[selectedClip],
	);

	const handleCopyKeyframes = React.useCallback(
		(keyframeIds: string[]) => {
			if (!selectedClip) return;
			const toCopy = selectedClip.keyframes.filter((kf) =>
				keyframeIds.includes(kf.id),
			);
			setCopiedKeyframes(toCopy);
		},
		[selectedClip],
	);

	const handlePasteKeyframes = React.useCallback(
		(clipId: string, time: number) => {
			const targetClip = findEditorKeyframeClip(clipId);
			if (!targetClip || keyframesUnavailableReason(targetClip.kind)) return;
			const newKeyframes = copiedKeyframes.map((kf) => ({
				...kf,
				id: `kf-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
				time: kf.time + time,
			}));
			writeEditorClipKeyframes(targetClip, [
				...targetClip.keyframes,
				...newKeyframes,
			]);
		},
		[copiedKeyframes],
	);

	const handleSelectKeyframe = React.useCallback(
		(keyframeId: string, addToSelection: boolean) => {
			if (addToSelection) {
				setSelectedKeyframeIds((prev) =>
					prev.includes(keyframeId)
						? prev.filter((id) => id !== keyframeId)
						: [...prev, keyframeId],
				);
			} else {
				setSelectedKeyframeIds([keyframeId]);
			}
		},
		[],
	);

	const [timelineHeight, setTimelineHeight] = useState(DEFAULT_TIMELINE_MAX);
	/** True once the user drags, maximizes, or has a stored height. */
	const [timelineUserSized, setTimelineUserSized] = useState(false);
	const [rootHeight, setRootHeight] = useState(0);
	const [timelineMaximized, setTimelineMaximized] = useState(false);
	const [timelineDock, setTimelineDock] = useState<TimelineDock>("expanded");
	const [isTimelineDragging, setIsTimelineDragging] = useState(false);
	const isDraggingRef = useRef(false);
	const timelineResizedRef = useRef(false);
	const timelineHeightRef = useRef(timelineHeight);
	const timelineDockRef = useRef<TimelineDock>(timelineDock);
	/** Height to return to when un-maximizing. */
	const preMaximizeHeightRef = useRef(timelineHeight);
	/** Dock to restore when un-hiding (strip vs full). */
	const lastNonHiddenDockRef =
		useRef<Exclude<TimelineDock, "hidden">>("expanded");
	const rootRef = useRef<HTMLDivElement | null>(null);

	useEffect(() => {
		timelineHeightRef.current = timelineHeight;
	}, [timelineHeight]);

	useEffect(() => {
		timelineDockRef.current = timelineDock;
	}, [timelineDock]);

	// The editor root mounts after the engine is ready (a loading screen renders
	// first), so observe it once that screen is gone.
	const editorReady = initialized && !initializing;
	// Desktop plugins: a hidden frame per plugin the user switched on, for as
	// long as the editor is open. Does nothing outside the desktop app's bundled
	// copy (services/plugins/broker.ts).
	// Started with the editor and not with each project, so opening another
	// project does not restart every plugin.
	useEffect(() => startPluginBroker(), []);
	// Preset packs this browser saved (looks, layouts, stickers, sounds) join the pickers.
	useEffect(() => {
		loadInstalledPresetPacks();
	}, []);
	useEffect(() => {
		const el = rootRef.current;
		if (!editorReady || !el || typeof ResizeObserver === "undefined") return;
		const update = () => setRootHeight(el.clientHeight);
		update();
		const observer = new ResizeObserver(update);
		observer.observe(el);
		return () => observer.disconnect();
	}, [editorReady]);

	// The height shown is derived, not stored: a default that follows the window
	// until the user sizes it, and any height clamped so the preview and side
	// panels keep MIN_WORKSPACE_HEIGHT. A dragged height that the window has
	// shrunk below comes back when the window grows again.
	const toolbarHeight = isCompact ? 48 : 64; // Toolbar h-12 / h-16
	const timelineCeiling =
		rootHeight > 0
			? Math.max(
					MIN_TIMELINE_HEIGHT,
					Math.min(
						rootHeight * MAX_TIMELINE_FRACTION,
						rootHeight -
							toolbarHeight -
							(isMobile ? 48 : 0) - // pb-12 for the bottom bar
							MIN_WORKSPACE_HEIGHT -
							TIMELINE_HANDLE_HEIGHT,
					),
				)
			: Number.POSITIVE_INFINITY;
	const shownTimelineHeight = Math.round(
		Math.min(
			timelineUserSized
				? timelineHeight
				: defaultTimelineHeight(rootHeight, isMobile),
			timelineCeiling,
		),
	);
	const shownTimelineHeightRef = useRef(shownTimelineHeight);
	shownTimelineHeightRef.current = shownTimelineHeight;
	const timelineCeilingRef = useRef(timelineCeiling);
	timelineCeilingRef.current = timelineCeiling;

// Restore the user's dragged timeline height and dock. Declared after the
	// isMobile default so a stored preference wins on mount.
	useEffect(() => {
		try {
			const saved = Number(localStorage.getItem(TIMELINE_HEIGHT_KEY));
			if (Number.isFinite(saved) && saved >= MIN_TIMELINE_HEIGHT) {
				timelineResizedRef.current = true;
				setTimelineUserSized(true);
				setTimelineHeight(saved);
			}
			const dock = localStorage.getItem(TIMELINE_DOCK_KEY);
			if (dock === "expanded" || dock === "collapsed" || dock === "hidden") {
				setTimelineDock(dock);
				if (dock !== "hidden") lastNonHiddenDockRef.current = dock;
			}
			const restore = localStorage.getItem(TIMELINE_DOCK_RESTORE_KEY);
			if (restore === "expanded" || restore === "collapsed") {
				lastNonHiddenDockRef.current = restore;
			}
		} catch {
			/* storage unavailable (private mode / blocked) */
		}
	}, []);

	const setTimelineDockAndPersist = useCallback((dock: TimelineDock) => {
		setTimelineDock(dock);
		if (dock !== "hidden") lastNonHiddenDockRef.current = dock;
		persistTimelineDock(
			dock,
			dock === "hidden" ? lastNonHiddenDockRef.current : dock,
		);
	}, []);

	const collapseTimeline = useCallback(() => {
		setTimelineMaximized(false);
		setTimelineDockAndPersist("collapsed");
	}, [setTimelineDockAndPersist]);

	const expandTimeline = useCallback(() => {
		setTimelineDockAndPersist("expanded");
	}, [setTimelineDockAndPersist]);

	const hideTimeline = useCallback(() => {
		setTimelineMaximized(false);
		// Hid from the strip → reopen to the strip; otherwise reopen expanded.
		if (timelineDockRef.current !== "hidden") {
			lastNonHiddenDockRef.current =
				timelineDockRef.current === "collapsed" ? "collapsed" : "expanded";
		}
		setTimelineDock("hidden");
		persistTimelineDock("hidden", lastNonHiddenDockRef.current);
	}, []);

	const showTimeline = useCallback(() => {
		setTimelineDockAndPersist(lastNonHiddenDockRef.current);
	}, [setTimelineDockAndPersist]);

	// The handle above the timeline followed mouse events only, so a finger on
	// a phone could not give the timeline more room. It follows pointer events
	// now and is `touch-action: none`. A second finger is ignored.
	const timelineResizePointerRef = useRef<number | null>(null);
	const handleTimelineResizeStart = useCallback((e: React.PointerEvent) => {
		if (e.button !== 0 || !e.isPrimary) return;
		timelineResizePointerRef.current = e.pointerId;
		isDraggingRef.current = true;
		timelineResizedRef.current = true;
		setTimelineUserSized(true);
		// Start the drag from what is on screen, not a stored height the window
		// has clamped.
		setTimelineHeight(shownTimelineHeightRef.current);
		setIsTimelineDragging(true);
		// Dragging supersedes the maximized state, so the button flips back to
		// "maximize" rather than claiming a height the user just overrode.
		setTimelineMaximized(false);
		document.body.style.cursor = "row-resize";
		document.body.style.userSelect = "none";
	}, []);
	// The mouse event a press also sends starts no text selection, as before.
	const handleTimelineResizeMouseDown = useCallback((e: React.MouseEvent) => {
		e.preventDefault();
	}, []);

	const toggleTimelineMaximized = useCallback(() => {
		if (timelineDockRef.current !== "expanded") return;
		timelineResizedRef.current = true;
		setTimelineUserSized(true);
		setTimelineMaximized((wasMaximized) => {
			if (wasMaximized) {
				setTimelineHeight(preMaximizeHeightRef.current);
				return false;
			}
			preMaximizeHeightRef.current = shownTimelineHeightRef.current;
			const available =
				rootRef.current?.getBoundingClientRect().height ?? window.innerHeight;
			setTimelineHeight(
				Math.max(MIN_TIMELINE_HEIGHT, available * MAX_TIMELINE_FRACTION),
			);
			return true;
		});
	}, []);

	useEffect(() => {
		const handlePointerMove = (e: PointerEvent) => {
			if (!isDraggingRef.current) return;
			if (e.pointerId !== timelineResizePointerRef.current) return;

			// Measure against the editor box, not the viewport: the editor is not
			// always flush with the bottom of the window (iframe chrome, page
			// scroll), and using window.innerHeight made the handle jump under the
			// cursor by exactly the offset.
			const rect = rootRef.current?.getBoundingClientRect();
			const bottom = rect?.bottom ?? window.innerHeight;
			const available = rect?.height ?? window.innerHeight;
			const newHeight = bottom - e.clientY;
			const maxHeight = Math.min(
				available * MAX_TIMELINE_FRACTION,
				timelineCeilingRef.current,
			);
			if (timelineDockRef.current !== "expanded") {
				setTimelineDockAndPersist("expanded");
			}
			setTimelineHeight(
				Math.max(MIN_TIMELINE_HEIGHT, Math.min(newHeight, maxHeight)),
			);
		};

		// A release ends the resize, and so does a press the browser takes away.
		// Another finger lifting mid-drag does not.
		const handlePointerUp = (e: PointerEvent) => {
			if (
				isDraggingRef.current &&
				e.pointerId !== timelineResizePointerRef.current
			) {
				return;
			}
			if (isDraggingRef.current) {
				try {
					localStorage.setItem(
						TIMELINE_HEIGHT_KEY,
						String(timelineHeightRef.current),
					);
				} catch {
					/* storage unavailable */
				}
			}
			isDraggingRef.current = false;
			timelineResizePointerRef.current = null;
			setIsTimelineDragging(false);
			document.body.style.cursor = "";
			document.body.style.userSelect = "";
		};

		window.addEventListener("pointermove", handlePointerMove);
		window.addEventListener("pointerup", handlePointerUp);
		window.addEventListener("pointercancel", handlePointerUp);

		return () => {
			window.removeEventListener("pointermove", handlePointerMove);
			window.removeEventListener("pointerup", handlePointerUp);
			window.removeEventListener("pointercancel", handlePointerUp);
		};
	}, [setTimelineDockAndPersist]);

	if (initializing || !initialized) {
		return (
			<div className="w-full h-full bg-background flex items-center justify-center">
				<ToastContainer />
				<div className="text-center">
					<div className="w-8 h-8 border-2 border-primary border-t-transparent rounded-full animate-spin mx-auto mb-4" />
					<p className="text-text-secondary text-2">{t("init.editor")}</p>
					<p className="text-text-muted text-1 mt-2">
						{initStatus === "error"
							? t("init.error", { message: initError ?? "" })
							: t(`init.${initStatus}`)}
					</p>
					{initError && (
						<p className="text-red-11 text-1 mt-2">{initError}</p>
					)}
				</div>
			</div>
		);
	}

	/** Panel width class based on layout mode */
	const panelWidthClass =
		layoutMode === "standard"
			? "w-80"
			: layoutMode === "narrow"
				? "w-56"
				: "w-80";

	// The side panels are drawn from the registry (./panel-registry.ts): this
	// is what each one's `render` is handed. Host-drawn ones (the pipeline and
	// livestream drawers, the phone's Review Queue) are still written out below.
	const sidePanelContext: SidePanelContext = {
		isMobile,
		phone: { open: openMobilePanel, close: () => setMobilePanel("preview") },
		isCompact,
		mainAreaCovered,
		training: { open: trainingPanelOpen && !(isCompact && trainingSalesOpen) },
		community: { open: communityPanelOpen },
		inspector: {
			visible: panels.inspector?.visible !== false,
			widthClass: panelWidthClass,
			onClose: () => setPanelVisible("inspector", false),
		},
		keyframes: {
			open: keyframeEditorOpen,
			props: {
				clip: selectedClip,
				unavailableReason: keyframeEditorTarget.reason,
				onClose: () => setKeyframeEditorOpen(false),
				onShowInspector: isCompact
					? () => {
							setMobileInspectorOpen(true);
						}
					: undefined,
				onUpdateKeyframe: handleUpdateKeyframe,
				onDeleteKeyframe: handleDeleteKeyframe,
				onCopyKeyframes: handleCopyKeyframes,
				onPasteKeyframes: handlePasteKeyframes,
				selectedKeyframeIds,
				onSelectKeyframe: handleSelectKeyframe,
				copiedKeyframes,
			},
		},
		history: {
			open: isHistoryOpen,
			title: tDialogs("actionHistory"),
			onClose: () => setHistoryOpen(false),
		},
		audioMixer: {
			visible: !!panels.audioMixer?.visible,
			onClose: () => setPanelVisible("audioMixer", false),
		},
	};
	const drawSidePanels = (placement: "left" | "right" | "bottom") =>
		shownSidePanels(placement, hiddenParts, sidePanelContext).map((panel) => (
			<React.Fragment key={panel.id}>{panel.render(sidePanelContext)}</React.Fragment>
		));

	// What a `render` is handed on a phone: a sheet is open because it was
	// chosen, fills the sheet, and closes back to the preview; the two
	// overlays give way to a lesson, a thread or a sales page.
	const phonePanelContext: SidePanelContext = {
		...sidePanelContext,
		training: { open: trainingPanelOpen && !trainingLessonOpen && !trainingSalesOpen },
		community: { open: communityPanelOpen && !communityThreadOpen },
		inspector: { visible: true, widthClass: "w-full", onClose: () => setMobilePanel("preview") },
		keyframes: {
			open: true,
			props: {
				...sidePanelContext.keyframes.props,
				fill: true,
				onClose: () => setMobilePanel("preview"),
				onShowInspector: () => setMobilePanel("inspector"),
			},
		},
	};
	// The sheet the phone shows now (null: the preview), from the registry.
	const mobileSheet = mobilePanel === "preview" ? null : (getSidePanel(mobilePanel) ?? null);

	// The pipeline the phone's Review Queue opens on.
	const panelPipelineId = panelScope.pipelineId;

	// The phone's Pipeline and Review Queue panels, when there is no
	// pipeline for them to show yet (mobile-pipeline-panels.ts). Pipeline is
	// the one picked in the rail; Review Queue falls back to the open
	// template's pipeline.
	const mobilePipelineGate =
		mobilePanel === "pipeline"
			? pipelinePanelBlock({
					panel: mobilePanel,
					activePipelineId,
					activeLivestreamId,
					guest: guestSession,
				})
			: mobilePanel === "review"
				? resolvedPanelBlock({
						panel: mobilePanel,
						scope: panelScope,
						guest: guestSession,
					})
				: null;

	return (
		<div
			ref={rootRef}
			className={`w-full h-full bg-background flex flex-col overflow-hidden font-sans select-none relative z-20 text-1 text-text-secondary ${
				isMobile ? "pb-12" : ""
			}`}
		>
			{/* Hidden realms holding this user's other open templates. The editor's
          stores are module singletons, so a second live template needs a second
          JS realm — see EditorSessionFrames. */}
			<EditorSessionFrames />

			{/* Read-only overlay while a generation/regeneration run owns the shared
          store. Intercepts pointer events so manual edits can't race the
          in-flight run (snapshot/restore is the backstop for any keyboard edit). */}
			{generationInProgress && (
				<div
					className="absolute inset-0 z-(--layer-recording) flex items-start justify-center bg-black/30 backdrop-blur-[1px] cursor-not-allowed"
					onMouseDownCapture={(e) => {
						e.preventDefault();
						e.stopPropagation();
					}}
					onClickCapture={(e) => {
						e.preventDefault();
						e.stopPropagation();
					}}
					role="alert"
					aria-live="polite"
				>
					<div className="mt-4 flex items-center gap-2 rounded-md bg-gray-12 text-gray-1 px-4 py-2 text-1 font-medium shadow-lg">
						<span className="w-3.5 h-3.5 border-2 border-gray-1 border-t-transparent rounded-full animate-spin" />
						{currentMcpJob?.message
							? `${currentMcpJob.message} — the editor is temporarily read-only.`
							: "Generating… the editor is temporarily read-only."}
					</div>
				</div>
			)}

			{/* Main App Toolbar */}
			<Toolbar
				layoutMode={layoutMode}
				onToggleInspector={() => {
					if (isMobile) {
						setMobilePanel((cur) =>
							cur === "inspector" ? "preview" : "inspector",
						);
						return;
					}
					setMobileInspectorOpen((v) => !v);
				}}
				onOpenMobilePanel={openMobilePanel}
				activePipelineId={activePipelineId}
				pipelines={pipelines.map((p) => ({ id: p.id, name: p.name }))}
				onExportQueued={(pipelineId) => {
					setActivePipelineId(pipelineId);
					setReviewReloadToken((t) => t + 1);
				}}
				onOpenPublish={openPublish}
				onEnqueueBackendExport={enqueueBackendExport}
			/>

			{/* Workspace Area */}
			<div className="flex-1 min-h-0 flex flex-col overflow-hidden relative z-10">
				{isMobile ? (
					/* Extremely-narrow (phone) layout: pipeline rail + a single
           full-width panel shown at a time over the preview. No fixed-width
           sibling panels, so there is never any horizontal scroll. */
					<div className="flex-1 min-h-0 flex overflow-hidden relative">
						<PipelineSidebar
							pipelines={pipelines}
							activePipelineId={activePipelineId}
							detailCollapsed={pipelineDetailCollapsed || mobilePanel !== "pipeline"}
							onSelectPipeline={(id) => {
								selectPipeline(id);
								if (id) {
									setMobilePanel("pipeline");
								}
							}}
							onExpandDetail={() => {
								setPipelineDetailCollapsed(false);
								setMobilePanel("pipeline");
							}}
							onCreatePipeline={handleCreatePipeline}
							onImportPipeline={handleImportPipeline}
							importing={importingPipeline}
							creating={creatingPipeline}
							loading={pipelinesLoading}
							livestreams={livestreams}
							activeLivestreamId={activeLivestreamId}
							livestreamDetailCollapsed={livestreamDetailCollapsed}
							onSelectLivestream={(id) => {
								selectLivestream(id);
								if (id) setMobilePanel("pipeline");
							}}
							onExpandLivestreamDetail={() => {
								setLivestreamDetailCollapsed(false);
								setMobilePanel("pipeline");
							}}
							onCreateLivestream={handleCreateLivestream}
							creatingLivestream={creatingLivestream}
							livestreamsLoading={livestreamsLoading}
						/>

						<div className="relative flex-1 min-h-0 min-w-0 flex flex-col overflow-hidden">
							{/* Training on a phone: the course panel, then the lesson, each over the whole editor. */}
							{trainingSectionShown && <LessonView />}
							{trainingSectionShown && <CourseSalesPage />}
							{communitySectionShown && <ThreadView />}
							{communitySectionShown && <BoardSalesPage />}
							{/* The panels that cover the editor while open (Training, Community), from the registry */}
							{phoneOverlays("overlay", hiddenParts, phonePanelContext).map((panel) => (
								<div key={panel.id} data-phone-overlay={panel.id} className="absolute inset-0 z-30 flex [&>div]:w-full">
									{panel.render(phonePanelContext)}
								</div>
							))}
							{/* Sub-bar with Inspector toggle (mobile entry point) */}
							<div className="@container/editorbar shrink-0 flex items-center w-full min-h-ui-44 px-2 gap-1 bg-background-secondary border-b border-border">
								<div className="flex-1 min-w-0 flex items-center">
									<EditorTabBar
										pipelines={pipelines}
										activePipelineId={activePipelineId}
										onSelectPipeline={selectPipeline}
									/>
									<GeneratedVideosDropdown
										onSelect={setReviewItem}
										activeId={reviewItem?.id ?? null}
									/>
								</div>
								{/* A sheet's own button in the bar (the Inspector's), from the registry */}
								{phoneQuickPanels(hiddenParts).map((panel) => {
									const QuickIcon = panel.phone?.icon ?? PanelRight;
									const shown = mobilePanel === panel.id;
									return (
										<button
											key={panel.id}
											data-phone-quick={panel.id}
											onClick={() => setMobilePanel((cur) => (cur === panel.id ? "preview" : panel.id))}
											title={panelTitle(panel, true)}
											aria-label={panelTitle(panel, true)}
											aria-pressed={shown}
											className={`shrink-0 p-2 rounded-lg transition-colors ${
												shown
													? "bg-primary/20 text-primary"
													: "hover:bg-background-elevated text-text-secondary hover:text-text-primary"
											}`}
										>
											<QuickIcon size={16} />
										</button>
									);
								})}
							</div>

							{/* Base layer: preview (or a generated-video review) */}
							{reviewItem ? (
								<div data-main-content className="flex-1 min-h-0 min-w-0 overflow-hidden flex flex-col">
									<PanelErrorBoundary name="Generated Video Review">
										<GeneratedVideoReview
											key={reviewItem.id}
											item={reviewItem}
											onClose={() => {
												setReviewItem(null);
												setReviewReloadToken((t) => t + 1);
												setMobilePanel(reviewSheet);
												setReviewSheet("preview");
											}}
										/>
									</PanelErrorBoundary>
								</div>
							) : (
								<div data-main-content className="flex-1 min-h-0 min-w-0 overflow-hidden flex flex-col">
									<PanelErrorBoundary name="Preview">
										<Preview />
									</PanelErrorBoundary>
								</div>
							)}

							{/* Single active panel, full-width over the preview */}
							{mobileSheet && (
								<div data-phone-sheet={mobileSheet.id} className="absolute inset-0 z-40 bg-background flex flex-col animate-in fade-in duration-150">
									<div className="shrink-0 flex items-center gap-2 h-11 px-2 border-b border-border bg-background-secondary">
										<button
											onClick={() => setMobilePanel("preview")}
											aria-label={t("backToPreview")}
											className="p-1.5 rounded-lg hover:bg-background-elevated text-text-secondary hover:text-text-primary transition-colors"
										>
											<ChevronLeft size={18} />
										</button>
										<span className="text-11px font-semibold uppercase tracking-wider text-text-secondary">
											{panelTitle(mobileSheet, true)}
										</span>
									</div>
									<div className="flex-1 min-h-0 overflow-hidden flex flex-col [&>*]:!w-full [&>*]:!h-full [&>*]:!min-w-0">
										{/* A panel with a `render` draws itself; the host-drawn ones (Pipeline, Review Queue) follow. */}
										{mobileSheet.render?.(phonePanelContext)}
										{(mobilePanel === "pipeline" ||
											mobilePanel === "review") &&
											mobilePipelineGate && (
												<MobilePipelinePanelGate
													panel={mobilePanel}
													block={mobilePipelineGate}
													pipelines={pipelines}
													loading={pipelinesLoading}
													creating={creatingPipeline}
													onSelect={selectPipeline}
													onCreate={() => void handleCreatePipeline()}
													onOpenPipeline={() => setMobilePanel("pipeline")}
												/>
											)}
										{mobilePanel === "pipeline" &&
											!activePipelineId &&
											activeLivestreamId && (
											<PanelErrorBoundary name="Livestream">
												<LivestreamDetailDrawer
													playlistId={activeLivestreamId}
													pipelines={pipelines}
													onClose={() => {
														setActiveLivestreamId(null);
														setMobilePanel("preview");
													}}
													onCollapse={() => setMobilePanel("preview")}
													onRenamed={() => refreshLivestreams()}
													onDeleted={() => {
														setActiveLivestreamId(null);
														refreshLivestreams();
														setMobilePanel("preview");
													}}
												/>
											</PanelErrorBoundary>
										)}
										{mobilePanel === "pipeline" && activePipelineId && (
											<PanelErrorBoundary name="Pipeline">
												<PipelineDetailDrawer
													pipelineId={activePipelineId}
													pipeline={pipelines.find(
														(p) => p.id === activePipelineId,
													)}
													onRename={updatePipelineName}
													onDuplicated={async (id) => {
														await refreshPipelines();
														setActivePipelineId(id);
													}}
													onDelete={async (id) => {
														const ok = await deletePipeline(id);
														if (ok) {
															setActivePipelineId(null);
															setMobilePanel("preview");
														}
														return ok;
													}}
													onCollapse={() => setMobilePanel("preview")}
													onClose={() => {
														setActivePipelineId(null);
														setMobilePanel("preview");
													}}
													onOpenReview={openReviewFromSheet}
													reviewActiveId={reviewItem?.id ?? null}
													reviewReloadToken={reviewReloadToken}
												/>
											</PanelErrorBoundary>
										)}
										{mobilePanel === "review" &&
											panelPipelineId &&
											!mobilePipelineGate && (
											<PanelErrorBoundary name="Review Queue">
												<ReviewQueueRail
													variant="embedded"
													preferSelected
													activeId={reviewItem?.id ?? null}
													pipelineId={panelPipelineId}
													reloadToken={reviewReloadToken}
													onSelect={openReviewFromSheet}
												/>
											</PanelErrorBoundary>
										)}
									</div>
								</div>
							)}
						</div>
						{/* The panels that place themselves (a plugin's own), from the registry */}
						{phoneOverlays("self", hiddenParts, phonePanelContext).map((panel) => (
							<React.Fragment key={panel.id}>{panel.render(phonePanelContext)}</React.Fragment>
						))}
					</div>
				) : (
					<div className="flex-1 min-h-0 flex overflow-hidden relative">
						{/* Pipeline Sidebar — icon rail on the far left */}
						<PipelineSidebar
							pipelines={pipelines}
							activePipelineId={activePipelineId}
							detailCollapsed={pipelineDetailCollapsed}
							onSelectPipeline={selectPipeline}
							onExpandDetail={() => setPipelineDetailCollapsed(false)}
							onCreatePipeline={handleCreatePipeline}
							onImportPipeline={handleImportPipeline}
							importing={importingPipeline}
							creating={creatingPipeline}
							loading={pipelinesLoading}
							livestreams={livestreams}
							activeLivestreamId={activeLivestreamId}
							livestreamDetailCollapsed={livestreamDetailCollapsed}
							onSelectLivestream={selectLivestream}
							onExpandLivestreamDetail={() =>
								setLivestreamDetailCollapsed(false)
							}
							onCreateLivestream={handleCreateLivestream}
							creatingLivestream={creatingLivestream}
							livestreamsLoading={livestreamsLoading}
						/>

						{/* Compact: the 320px drawers float over the preview instead of
						    squeezing it to a sliver. Clicking off them folds them away. */}
						{isCompact &&
							(livestreamDrawerOpen ||
								pipelineDrawerOpen ||
								(trainingPanelOpen && !trainingSalesOpen) ||
								communityPanelOpen) && (
								<div
									aria-hidden="true"
									className="absolute inset-y-0 left-12 right-0 z-30 bg-black/30 animate-in fade-in duration-150"
									onClick={() => {
										if (trainingPanelOpen) useTrainingStore.getState().setPanelCollapsed(true);
										else if (communityPanelOpen) useCommunityStore.getState().setPanelCollapsed(true);
										else if (activeLivestreamId) setLivestreamDetailCollapsed(true);
										else setPipelineDetailCollapsed(true);
									}}
								/>
							)}
						<div
							className={
								isCompact
									? "absolute inset-y-0 left-12 z-40 flex max-w-[calc(100%-3rem)] shadow-2xl"
									: "contents"
							}
						>
						{/* Training and Community, from the registry. The two drawers
						    after them are host-drawn: listed there, written here. */}
						{drawSidePanels("left")}
						{activeLivestreamId && livestreamDrawerOpen && (
							<LivestreamDetailDrawer
								playlistId={activeLivestreamId}
								pipelines={pipelines}
								onClose={() => setActiveLivestreamId(null)}
								onCollapse={() => setLivestreamDetailCollapsed(true)}
								onRenamed={() => refreshLivestreams()}
								onDeleted={() => {
									setActiveLivestreamId(null);
									refreshLivestreams();
								}}
							/>
						)}

						{/* Pipeline Detail Drawer — between sidebar and preview */}
						{activePipelineId && pipelineDrawerOpen && (
							<PipelineDetailDrawer
								pipelineId={activePipelineId}
								pipeline={pipelines.find((p) => p.id === activePipelineId)}
								onRename={updatePipelineName}
								onDuplicated={async (id) => {
									await refreshPipelines();
									setActivePipelineId(id);
								}}
								onDelete={async (id) => {
									const ok = await deletePipeline(id);
									if (ok) setActivePipelineId(null);
									return ok;
								}}
								onCollapse={() => setPipelineDetailCollapsed(true)}
								onClose={() => setActivePipelineId(null)}
								onOpenReview={setReviewItem}
								reviewActiveId={reviewItem?.id ?? null}
								reviewReloadToken={reviewReloadToken}
								requestedTab={publishRequestKey ? "publish" : null}
								requestedTabKey={publishRequestKey}
							/>
						)}
						</div>

						<div className="relative flex-1 min-h-0 min-w-0 flex flex-col overflow-hidden">
							{/* An open lesson or thread covers the editor, which stays mounted underneath. */}
							{trainingSectionShown && <LessonView />}
							{trainingSectionShown && <CourseSalesPage />}
							{communitySectionShown && <ThreadView />}
							{communitySectionShown && <BoardSalesPage />}
							<div className="@container/editorbar shrink-0 flex items-center gap-1 w-full min-h-ui-48 px-2 bg-background-secondary border-b border-border">
								<div className="flex-1 min-w-0 flex items-center">
									<EditorTabBar
										pipelines={pipelines}
										activePipelineId={activePipelineId}
										onSelectPipeline={selectPipeline}
									/>
									<GeneratedVideosDropdown
										onSelect={setReviewItem}
										activeId={reviewItem?.id ?? null}
									/>
								</div>
								{/* Right panel (Inspector) toggle — sits at the far right of the editor bar */}
								{!isCompact && !inspectorHidden && (
									<Tooltip>
										<TooltipTrigger asChild>
											<button
												onClick={() => togglePanel("inspector")}
												aria-label={t("toggleInspector")}
												aria-pressed={panels.inspector?.visible !== false}
												className={`shrink-0 p-2 rounded-lg transition-colors ${
													panels.inspector?.visible
														? "bg-primary/20 text-primary"
														: "hover:bg-background-elevated text-text-secondary hover:text-text-primary"
												}`}
											>
												<SlidersHorizontal size={16} />
											</button>
										</TooltipTrigger>
										<TooltipContent>
											<p>{t("toggleInspector")}</p>
										</TooltipContent>
									</Tooltip>
								)}
							</div>
							{reviewItem ? (
								<div data-main-content className="flex-1 min-h-0 min-w-0 overflow-hidden flex flex-col">
									<PanelErrorBoundary name="Generated Video Review">
										<GeneratedVideoReview
											key={reviewItem.id}
											item={reviewItem}
											onClose={() => {
												setReviewItem(null);
												setReviewReloadToken((t) => t + 1);
											}}
										/>
									</PanelErrorBoundary>
								</div>
							) : (
								<div data-main-content className="flex-1 min-h-0 min-w-0 overflow-hidden flex flex-col">
									<PanelErrorBoundary name="Preview">
										<Preview />
									</PanelErrorBoundary>
								</div>
							)}
						</div>

						{/* The right-hand side panels, from the registry
						    (./builtin-panels.tsx): the Inspector (inline for
						    narrow/standard; compact uses the drawer at the end of the
						    root, which also covers the timeline), the Keyframe Editor,
						    History, and last a desktop plugin's own panel
						    (services/plugins/panel.ts: nothing unless a plugin asked). */}
						{drawSidePanels("right")}
					</div>
				)}
				{timelineDock === "hidden" && !mainAreaCovered && (
					<button
						type="button"
						onClick={showTimeline}
						title={t("showTimeline")}
						aria-label={t("showTimeline")}
						className="shrink-0 h-4 flex items-center justify-center border-t border-border bg-background-secondary text-text-muted hover:text-text-primary hover:bg-background-elevated transition-colors"
					>
						<ChevronUp size={14} />
					</button>
				)}
			</div>

			{timelineDock !== "hidden" && !mainAreaCovered && (
				// biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: pointer drag handle for the timeline height; from the keyboard the timeline toolbar's maximize/restore and collapse/hide buttons size it
				<div
					title={t("resizeTimeline")}
					className="h-1 bg-border hover:bg-primary/50 cursor-row-resize touch-none transition-colors z-10 relative group"
					onPointerDown={handleTimelineResizeStart}
					onMouseDown={handleTimelineResizeMouseDown}
				>
					{/* Grab area grows into the timeline toolbar only: reaching up took
					    clicks from the last row of the side panels. Under a finger it
					    reaches 8px down, still above the toolbar's buttons. */}
					<div className="absolute inset-x-0 top-0 -bottom-1 pointer-coarse:-bottom-2 bg-transparent" />
				</div>
			)}

			{/* Audio Mixer (when open), from the registry */}
			{drawSidePanels("bottom")}

			{/* BOTTOM PANEL: Timeline */}
			{timelineDock !== "hidden" && !mainAreaCovered && (
				<div
					style={{
						height:
							timelineDock === "collapsed"
								? COLLAPSED_TIMELINE_HEIGHT
								: shownTimelineHeight,
					}}
					className={`shrink-0 flex flex-col overflow-hidden z-0 relative ${
						isTimelineDragging ? "" : "transition-[height] duration-200"
					}`}
				>
					<PanelErrorBoundary name="Timeline">
						<Timeline
							dock={timelineDock}
							onToggleMaximize={toggleTimelineMaximized}
							isMaximized={timelineMaximized}
							onCollapse={collapseTimeline}
							onExpand={expandTimeline}
							onHide={hideTimeline}
						/>
					</PanelErrorBoundary>
				</div>
			)}

			{/* Compact drawer (Inspector). It hangs off the root, below
			    the h-12 header, so they and their backdrop cover the timeline too. */}
			{isCompact && !isMobile && !inspectorHidden && (
				<>
					{compactDrawerOpen && (
						<div
							aria-hidden="true"
							className="absolute inset-x-0 top-12 bottom-0 z-(--layer-bar) bg-black/50 backdrop-blur-[2px] animate-in fade-in duration-200"
							onClick={() => {
								setMobileInspectorOpen(false);
							}}
						/>
					)}
					<div
						className={`absolute top-12 right-0 bottom-0 z-[calc(var(--layer-bar)+1)] max-w-full transition-[transform,visibility] duration-300 ease-out shadow-2xl ${
							mobileInspectorOpen ? "translate-x-0" : "translate-x-full invisible"
						}`}
					>
						<PanelErrorBoundary name="Inspector">
							<InspectorPanel onClose={() => setMobileInspectorOpen(false)} />
						</PanelErrorBoundary>
					</div>
				</>
			)}

			<KeyboardShortcutsOverlay
				isOpen={showShortcutsOverlay}
				onClose={() => setShowShortcutsOverlay(false)}
			/>

			<IdeaVideoWindow hasPhotos={(id) => Object.values(pipelines.find((p) => p.id === id)?.source_kit?.selectedFiles ?? {}).some((f) => libraryFileKind(f.name ?? "", f.contentType ?? undefined) === "image")} />
			<EditorTourProvider />

			<AiRecipeWatcher />

			<SearchModal isOpen={activeModal === "search"} onClose={closeModal} />

			<ScriptViewDialog
				isOpen={activeModal === "scriptView"}
				onClose={closeModal}
			/>

			{/* The only place toasts are drawn, for every host that embeds the
			    editor (guest, app, HighLevel, WordPress, desktop). */}
			<ToastContainer />
		</div>
	);
};

export default EditorInterface;
