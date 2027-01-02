"use client";

import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { tabDirector } from "@/lib/ai-director/artifact-tools";
import { PROJECT_HOME } from "@/lib/site/project-home";
import { HELP_CHAT_PATH } from "@/lib/support-chat/widget";
import { writeActiveRail } from "@/lib/editor/active-rail";
import { isAppPagePath } from "@/lib/experience/app";
import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { motion, AnimatePresence } from "motion/react";
import {
  HelpCircle,
  X,
  Share2,
  Clapperboard,
  LayoutDashboard,
  Film,
  Sparkles,
  Play,
  ArrowRight,
  Upload,
  FolderOpen,
  Download,
  Layers,
  Send,
  Paperclip,
  Mic,
  Square,
  Volume2,
  VolumeX,
  Wand2,
  Brain,
  KeyRound,
  MonitorSmartphone,
  Scissors,
  ClipboardCheck,
  Rocket,
  ImagePlus,
  UserRound,
  Captions,
  FileVideo,
  Braces,
  Video,
  Box,
  Settings,
  Package,
  History,
  SquarePen,
  Trash2,
  ArrowLeft,
  LifeBuoy,
} from "lucide-react";
import { usePathname } from "@/src/web/navigation";
import { useLocale, useTranslations } from "use-intl";
import { getRegisteredTours, getTourById, type RegisteredTour } from "./TourRegistry";
import { BrowserAiStatus } from "../components/browser-ai/BrowserAiStatus";
import { matchesRoute } from "./createTour";
import { buildSearchIndex, searchItems, showMeTargets, type SearchableItem } from "./SearchableRegistry";
import { useTourWords } from "./use-tour-words";
import { howToFacts } from "./how-to-facts";
import { useFeatureText } from "../editor/search-registry-text";
import { aboutTheOpenVideo, videoOpenHere } from "@/lib/ai-director/open-video";
import { backgroundJobNote, QC_UNCLAIMED_MS, qcSkippedOutcome, readJobPoll } from "@/lib/ai-director/background-jobs";
import { adoptPolledJobId } from "@/lib/job/poll";
import { getEditorHost } from "@/packages/editor-host";
import {
  DIRECTOR_CHAT_KIND,
  type DirectorChatSummary,
  directorChatMessages,
  directorChatTitle,
  hasUserTurn,
} from "@/lib/ai-director/hub-chats";
import { deleteDirectorChat, listDirectorChats, loadDirectorChat, saveDirectorChat } from "./director-chat-history";
import {
  explainDirectorStep,
  runDirectorAgent,
  setDirectorTurn,
  storyboardCardFromArgs,
} from "@/lib/ai-director/director-runtime";
import type { PublishCard as PublishCardData, StoryboardCard as StoryboardCardData } from "@/lib/ai-director/turn";
import type { RenderedVideo } from "@/lib/ai-director/background-jobs";
import type { DirectorUpgrade } from "@/lib/ai-director/entitlement-gate";
import { PublishCard, type PublishAction } from "./PublishCard";
import { UpgradeChip } from "./UpgradeChip";
import { AskTeamView, useAskTeam } from "./AskTeamView";
import { couldNotAnswer, wantsPerson } from "@/lib/support-chat/access";
import {
  approveCard,
  postNowCard,
  rejectCard,
  savePlatformSettings,
  savePublishCopy,
  scheduleCard,
  writePublishCopy,
} from "@/lib/ai-director/publish-flow";
import { rememberPublishCard } from "@/lib/ai-director/storyboard-flow";
import { wantsPipeline } from "@/lib/ai-director/intent";
import { detectLookRequest } from "@/lib/ai-director/look";
import type { SlidePlanItem } from "@/lib/template/components/slide-plan";
import { StoryboardCard, type StoryboardAction, type StoryboardSettingsPatch, type StoryboardSlidesChange } from "./StoryboardCard";
import { filePending, isShotJob, putShotsAway, remapShotStatesBySlides, resetShotMedia, shotsOnTheWay } from "@/lib/ai-director/storyboard-media";
import {
  finishStoryboardDraft,
  loadOpenStoryboardDraft,
  pushDraftHistory,
  saveStoryboardDraft,
  storyboardDraftRow,
  type StoryboardDraftRow,
  type StoryboardDraftState,
} from "@/lib/ai-director/storyboard-draft";
import { hearLine } from "./director-voice";
import {
  type DirectorClipFile,
  fetchPipelineDirectorSources,
  formatDirectorClipFiles,
  workingPipelineId,
} from "@/lib/ai-director/clip-sources";
import { directorAskForReply, type DirectorAskKind } from "@/lib/ai-director/choice-prompts";
import { sourceShowMe } from "@/lib/ai-director/show-me-sources";
import { requestShowSource } from "../editor/show-source";
import { ensurePipelineOpen } from "./tour-prelude";
import {
  formatBrandGuideForPrompt,
  isBrandGuideEmpty,
  mergeBrandGuide,
  type BrandGuide,
} from "@/lib/pipeline/brand-guide";
import { DirectorAskControls, type DirectorAskAnswer } from "./DirectorAskControls";
import { SourceFilePreviewDialog } from "../editor/SourceFilePreviewDialog";
import { LibraryFilePicker } from "../editor/LibraryFilePicker";
import { addLocalFiles, LOCAL_SOURCE_ID, listLocalSources } from "../services/local-sources";
import { getMcpRelayPipelineId, setMcpRelayPipelineId } from "../services/mcp-relay-client";
import {
  EMPTY_WORK_PLACE,
  catalogFromConfigs,
  fetchDirectorCatalog,
  narrowGroupChoices,
  type DirectorCatalog,
  type DirectorWorkPlace,
} from "@/lib/ai-director/work-place";
import {
  DirectorModelMenu,
  useDirectorModelChoice,
} from "../editor/ai-director/DirectorModelMenu";
import { isBrowserDirectorChoice } from "@/lib/ai-director/model-choice";
import { useVoiceDictation } from "../hooks/useVoiceDictation";
import { useSpokenReplies } from "../hooks/useSpokenReplies";
import { directorHistory, hubEnglish } from "@/lib/ai-director/hub-history";
import { useUserName } from "@/lib/account/user-name-client";
import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import type { VideoTemplateProgress } from "@/lib/video-template/types";
import {
  createWizardState,
  currentQuestion,
  recordAnswer,
  interpretAnswer,
  phraseQuestion,
  buildResult,
  type WizardState,
  type WizardQuestion,
} from "@/lib/ai-director/pipeline-wizard";
import { helpFactsPromptBlock, matchHelpFacts } from "@/lib/help/knowledge";
import { loadLearnedHelpFacts, matchLearnedFact } from "@/lib/help/learned";
import { dispatchHelpPanel, HELP_PANEL_ASK_EVENT, HELP_PANEL_CLOSE_EVENT } from "@/lib/help/panel-queue";
import { LOCAL_PIPELINES_CHANGED_EVENT } from "@/lib/editor/session";

const TOUR_ICONS: Record<string, React.ReactNode> = {
  welcome: <Rocket size={14} />,
  "social-connect": <Share2 size={14} />,
  pipeline: <LayoutDashboard size={14} />,
  editor: <Film size={14} />,
  mograph: <Sparkles size={14} />,
  integrations: <LayoutDashboard size={14} />,
  uploads: <Upload size={14} />,
  projects: <FolderOpen size={14} />,
  "editor-export": <Download size={14} />,
  "editor-deep-dive": <Layers size={14} />,
  "bulk-generate": <Wand2 size={14} />,
  "ai-models": <Brain size={14} />,
  "api-keys": <KeyRound size={14} />,
  devices: <MonitorSmartphone size={14} />,
  "auto-clip": <Scissors size={14} />,
  review: <ClipboardCheck size={14} />,
  "generate-image": <ImagePlus size={14} />,
  "generate-video": <Clapperboard size={14} />,
  voices: <Mic size={14} />,
  "ghl-settings": <Settings size={14} />,
  tracks: <Layers size={14} />,
  avatars: <UserRound size={14} />,
	objects: <Box size={14} />,
	sets: <Box size={14} />,
  presenter: <UserRound size={14} />,
  captions: <Captions size={14} />,
  templates: <FileVideo size={14} />,
  "merge-fields": <Braces size={14} />,
  record: <Video size={14} />,
  "product-lab": <Package size={14} />,
};

/**
 * Only one TourHub should render even though it's mounted from several providers
 * (the experience layout, the editor, the connect page). A module-level registry
 * elects the first-mounted instance as the owner; the rest render null. This is
 * deterministic and survives React StrictMode's double-invoked effects (unlike a
 * DOM/querySelector check, which can detect its own node and self-disable).
 */
const mountedHubs: symbol[] = [];
const hubSubscribers = new Set<() => void>();
function notifyHubs() {
  for (const cb of hubSubscribers) cb();
}
function claimHub(id: symbol) {
  if (!mountedHubs.includes(id)) mountedHubs.push(id);
  notifyHubs();
}
function releaseHub(id: symbol) {
  const i = mountedHubs.indexOf(id);
  if (i >= 0) mountedHubs.splice(i, 1);
  notifyHubs();
}
function isHubOwner(id: symbol | undefined): boolean {
  return !!id && mountedHubs[0] === id;
}

const uid = () => Math.random().toString(36).slice(2, 10);

/** How long the chat watches a background generation before handing off to Jobs. */
const BACKGROUND_JOB_WATCH_MS = 3 * 60 * 60_000;

interface ChatChoice {
  label: string;
  value: string;
  detail?: string;
  /** English for the model when `label` is a translated hub label. */
  modelLabel?: string;
}

interface ChatMsg {
  id: string;
  role: "user" | "assistant";
  text: string;
  /** English for the model when `text` is a translated canned bubble (hub-history.ts). */
  modelText?: string;
  /** Clickable choices for the latest assistant message. */
  options?: ChatChoice[];
  /** What a click should do. Wizard answers stay on the setup questions. */
  choiceKind?: "wizard" | "pipeline" | "group";
  /** Interactive answer under this reply: files, colors, or fonts. */
  ask?: DirectorAskKind;
  /** A drafted storyboard the user edits before Build. */
  storyboard?: StoryboardCardData | null;
  /** The plan that was put away here, for a button that brings it back. */
  putAway?: { state: StoryboardDraftState; row: StoryboardDraftRow; shots: () => void };
  /** Publish controls for a rendered video. */
  publish?: PublishCardData | null;
  /** Rendered files to play under this reply. */
  videos?: RenderedVideo[];
  /** A plan is needed for part of the reply. */
  upgrade?: DirectorUpgrade | null;
  /** Tour steps the user can open to change the setting themselves. */
  showMe?: Array<{
    id: string;
    label: string;
    tourId: string;
    stepIndex: number;
    /** Add this link under Sources and highlight the row. */
    source?: { kind: "website" | "rss"; url: string };
  }>;
  pending?: boolean;
}

type Mode = "help" | "wizard" | "generating";

/** True on the signed-in app's own pages (not the guest editor or an embed). */
function onAppPage(): boolean {
  if (typeof window === "undefined") return false;
  return isAppPagePath(window.location.pathname);
}

/** Minimal MediaEditorContext for the signed-in app (URL strings only). */
function buildAppContext(): MediaEditorContext {
  return {
    templatesApiBase: "/api/editor/shotstack-templates",
    templatesApiQuery: "",
    browserRenderUrl: "/api/editor/shotstack/browser-render",
    browserRenderFields: {},
    editorUrlPrefix: `/app/media/editor`,
    backUrl: `/app/media`,
    imageUploadUrl: "/api/editor/shotstack-templates/upload-image",
    videoUploadUrl: "/api/editor/shotstack-templates/upload-video",
    presignedUploadUrl: "/api/editor/shotstack/presigned-upload",
    confirmUploadUrl: "/api/editor/shotstack/confirm-upload",
    resolveUploadTargetUrl: "/api/editor/shotstack/resolve-upload-target",
  };
}

/** Heuristic: the user wants the template groups in the current pipeline. */
function wantsTemplateGroups(text: string): boolean {
  return /\b(template groups?|which template|which group|what(?:'s| is) in|show (?:me )?templates|narrow)\b/i.test(
    text,
  );
}
/**
 * The first things to try, shown while the thread is empty. The label is
 * translated (tourHub.hub.starters.<id>); `text` is what goes to the Director
 * and stays English.
 */
const STARTER_CHIPS: Array<{ id: "slideshow" | "clip" | "article" | "talking"; text: string; send: boolean }> = [
  { id: "slideshow", text: "Make a 45 second slideshow about ", send: false },
  { id: "clip", text: "Clip the best moments from my video", send: true },
  { id: "article", text: "Make a 45 second slideshow from this article: ", send: false },
  { id: "talking", text: "Make an AI talking video that explains ", send: false },
];

export const TourHub: React.FC = () => {
  const t = useTranslations("tourHub.hub");
  const tUpcoming = useTranslations("pipelinePublish.upcoming");
  /** A canned bubble: shown translated, sent to the model as history in English. */
  const canned = useCallback(
    (
      key: Parameters<typeof t>[0],
      values?: Record<string, string | number>,
      englishValues?: Record<string, string | number>,
    ): { text: string; modelText: string } => ({
      text: t(key as never, values as never),
      modelText: hubEnglish(key, englishValues ?? values),
    }),
    [t],
  );
  const tourWords = useTourWords();
  const featureText = useFeatureText();
  const locale = useLocale();
  const [isOpen, setIsOpen] = useState(false);
  const [tours, setTours] = useState<RegisteredTour[]>([]);
  const [, forceUpdate] = useState(0);

  // Elect a single owner instance (see module-level registry above).
  const hubIdRef = useRef<symbol | undefined>(undefined);
  if (!hubIdRef.current) hubIdRef.current = Symbol("tour-hub");
  const [, forceOwner] = useState(0);
  useEffect(() => {
    const id = hubIdRef.current!;
    const cb = () => forceOwner((n) => n + 1);
    hubSubscribers.add(cb);
    claimHub(id);
    return () => {
      hubSubscribers.delete(cb);
      releaseHub(id);
    };
  }, []);
  const isOwner = isHubOwner(hubIdRef.current);

  // ── Chat state ──
  const userName = useUserName();
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState("");
  const [running, setRunning] = useState(false);
  const [mode, setMode] = useState<Mode>("help");
  const wizardRef = useRef<WizardState | null>(null);
  const taskRef = useRef("");
  /** The director video in progress and its turn count, for the cloud director's trial. */
  const directorThreadRef = useRef<{ threadId: string; turn: number } | null>(null);
  const slideDraftRef = useRef<Record<string, unknown> | null>(null);
  /** Earlier drafts of the open storyboard, oldest first, for Undo. */
  const draftHistoryRef = useRef<Record<string, unknown>[]>([]);
  /** The slide of the card whose "Use a file" was pressed last, until a file is picked. */
  const fileForSlideRef = useRef<number | null>(null);
  const [draftVersions, setDraftVersions] = useState(0);
  /** The field of the card that was changed last, by typing in it. */
  const typedInRef = useRef<string | null>(null);
  /** The ai_director_chats row holding the open draft, so a refresh restores it. Each plan has its own. */
  const draftRowRef = useRef(storyboardDraftRow());
  const draftSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftRestoredRef = useRef(false);
  const persistDraftRef = useRef<(card: StoryboardCardData | null) => void>(() => {});
  const [hearing, setHearing] = useState<number | null>(null);
  const [publishBusy, setPublishBusy] = useState(false);
  const busyRef = useRef(false);
  /** What jobs that have ended have to say, `shot`: the plan it makes a picture or a shot for. */
  const followUps = useRef<Array<{ note: string; shot?: { jobId: string; row: StoryboardDraftRow } }>>([]);
  const watchedJobs = useRef(new Set<string>());
  const helpReplyRef = useRef<(text: string) => Promise<void>>(async () => {});
  const listRef = useRef<HTMLDivElement | null>(null);

  // ── Saved conversations (director-chat-history.ts) ──
  /**
   * Which conversation is on screen: bumped by New chat, by opening a past
   * chat and by deleting the open one. A save queued for an earlier
   * conversation still lands on that conversation's row.
   */
  const chatGenRef = useRef(0);
  const chatIdsByGen = useRef(new Map<number, string>());
  const chatSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chatSaveChain = useRef<Promise<void>>(Promise.resolve());
  /** What was last written, so reopening a chat or an unchanged render does not write again. */
  const lastSavedRef = useRef("");
  /** Set after the server refuses (signed out): stop trying until a reload. */
  const chatSaveOffRef = useRef(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  // "Ask our team" (AskTeamView.tsx): the person's thread with the site's team.
  const [teamOpen, setTeamOpen] = useState(false);
  const [teamDraft, setTeamDraft] = useState("");
  const team = useAskTeam(isOpen, isOpen && teamOpen);
  // Answers the site owner approved from "Ask our team" (lib/help/learned.ts):
  // matchHelpFacts uses them once loaded, from the page (guests) or the server.
  useEffect(() => {
    if (!isOpen) return;
    const host = getEditorHost();
    void loadLearnedHelpFacts({ signedIn: Boolean(host.storage.account && !host.identity.promptForAccount) });
  }, [isOpen]);
  const openTeam = useCallback((draft: string) => {
    // The Claude artifact cannot reach our server: our team's live chat opens on the website, in its own window.
    if (isClaudeArtifact()) {
      window.open(`${PROJECT_HOME}${HELP_CHAT_PATH}`, "ae-team-chat", "popup,width=420,height=680");
      return;
    }
    setHistoryOpen(false);
    setTeamDraft(draft);
    setTeamOpen(true);
  }, []);
  const [savedChats, setSavedChats] = useState<DirectorChatSummary[] | null>(null);
  const [historyError, setHistoryError] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // ── LLM engine status ──
  const [toursOpen, setToursOpen] = useState(false);
  const [pickedFiles, setPickedFiles] = useState<DirectorClipFile[]>([]);
  const pickedFilesRef = useRef<DirectorClipFile[]>([]);
  pickedFilesRef.current = pickedFiles;
  const lookRef = useRef<BrandGuide>({});
  const [offerFiles, setOfferFiles] = useState<DirectorClipFile[]>([]);
  const [previewFile, setPreviewFile] = useState<DirectorClipFile | null>(null);
  const [pickingFiles, setPickingFiles] = useState(false);
  const [workPlace, setWorkPlace] = useState<DirectorWorkPlace>(EMPTY_WORK_PLACE);
  const [placeLoaded, setPlaceLoaded] = useState(false);
  // A guest has no account pipelines (workPlace stays empty): the pipeline saved in this browser that the
  // editor has open, or the newest, is the one the header names and the Director works in.
  const [guestPipeline, setGuestPipeline] = useState<{ id: string; name: string } | null>(null);
  useEffect(() => {
    if (getEditorHost().libraries.account) return;
    let live = true;
    const read = () => {
      void import("@/packages/actioneditor-editor/services/local-pipelines")
        .then((m) => m.currentLocalPipeline())
        .then((row) => {
          if (live) setGuestPipeline(row ? { id: row.id, name: row.name } : null);
        })
        .catch(() => {});
    };
    read();
    window.addEventListener(LOCAL_PIPELINES_CHANGED_EVENT, read);
    window.addEventListener("storage", read);
    return () => {
      live = false;
      window.removeEventListener(LOCAL_PIPELINES_CHANGED_EVENT, read);
      window.removeEventListener("storage", read);
    };
  }, []);
  const helpMode = "do" as "do" | "show";
  const setupOfferedRef = useRef(false);
  const catalogRef = useRef<DirectorCatalog | null>(null);

  // ── Voice in / spoken out ──
  const dictation = useVoiceDictation({
    onResult: (text) => setInput((cur) => (cur ? `${cur} ${text}` : text)),
    onError: (err) => console.warn("[ai-director-help] voice input failed:", err),
  });
  const [speakReplies, setSpeakReplies] = useState(false);
  // No voice is chosen here: replies speak with a Kokoro voice of their language.
  const speech = useSpokenReplies({ enabled: speakReplies, speed: 1.0 });

  // A browser Director model stays warm while the chat is open (a background
  // lease: an explicit request for another model still wins), so the first
  // question after a pause does not pay a reload. Dropped when the chat closes
  // or the choice goes back to Built In AI; a "free" device policy skips it.
  // The account's own key has no model to hold in this browser.
  const directorChoice = useDirectorModelChoice();
  useEffect(() => {
    if (!isOpen || !isBrowserDirectorChoice(directorChoice)) return;
    let hold: { release: () => void } | null = null;
    let cancelled = false;
    void (async () => {
      const [{ holdLlm }, { getPolicy }] = await Promise.all([
        import("@/lib/browser-ai/llm-session"),
        import("@/lib/browser-ai/model-manager"),
      ]);
      if (cancelled || getPolicy() === "free") return;
      hold = holdLlm({ task: "director", modelId: directorChoice, reason: "director chat open", noFallback: true });
    })();
    return () => {
      cancelled = true;
      hold?.release();
    };
  }, [isOpen, directorChoice]);

  useEffect(() => {
    setTours(getRegisteredTours());
  }, []);

  const refresh = useCallback(() => {
    setTours(getRegisteredTours());
    forceUpdate((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    refresh();
    const interval = setInterval(refresh, 1000);
    return () => clearInterval(interval);
  }, [isOpen, refresh]);

  useEffect(() => {
    if (helpMode !== "do") taskRef.current = "";
    wizardRef.current = null;
    setMode((current) => (current === "wizard" ? "help" : current));
  }, [helpMode]);

  // Autoscroll the transcript on new messages.
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const greeting = useMemo(() => {
    const clean = userName?.replace(/^@+/, "").trim();
    return clean ? canned("greetingNamed", { name: clean }) : canned("greeting");
  }, [userName, canned]);

  // Seed the greeting the first time the panel is opened.
  useEffect(() => {
    if (isOpen && messages.length === 0) {
      setMessages([{ id: uid(), role: "assistant", ...greeting }]);
    }
  }, [isOpen, messages.length, greeting]);

  const toggleOpen = useCallback(() => {
    setIsOpen((prev) => !prev);
  }, []);

  const pathname = usePathname() ?? "";
  const routeFilteredTours = useMemo(
    () => tours.filter((tour) => matchesRoute(tour.config.routes, pathname)),
    [tours, pathname],
  );

  // ── Message helpers ──
  const pushMessage = useCallback((m: ChatMsg) => {
    setMessages((prev) => [...prev, m]);
  }, []);
  const updateMessage = useCallback((id: string, patch: Partial<ChatMsg>) => {
    // New text without its own English drops the old bubble's English.
    const english = patch.text !== undefined && !("modelText" in patch) ? { modelText: undefined } : {};
    setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, ...patch, ...english } : m)));
  }, []);
  // A guest has no library: the paperclip opens the file chooser and the
  // picked picture or video goes into This computer (services/local-sources.ts),
  // where the Director's local media_understand reads it by fileId.
  const localPickRef = useRef<HTMLInputElement>(null);
  const attachLocalFiles = useCallback(
    async (list: FileList) => {
      const { added, skipped } = await addLocalFiles(Array.from(list));
      if (added.length) {
        setPickedFiles((current) => {
          const next = [...current];
          for (const file of added) {
            if (next.some((item) => item.fileId === file.id && item.provider === "Local")) continue;
            next.push({ fileId: file.id, provider: "Local", name: file.name, contentType: file.type });
          }
          return next;
        });
      }
      if (skipped.length) {
        pushMessage({ id: uid(), role: "assistant", ...canned("couldNotAttach", { files: skipped.join("; ") }) });
      }
    },
    [pushMessage, canned],
  );

  // ── Tour suggestions (route + typed query aware) ──
  const suggestions = useMemo<SearchableItem[]>(() => {
    const relevant = new Set(routeFilteredTours.map((tour) => tour.config.id));
    const steps = buildSearchIndex(tourWords).filter(
      (i) => i.type === "tour-step" && i.tourId && relevant.has(i.tourId),
    );
    if (input.trim()) {
      return searchItems(input, steps).slice(0, 4);
    }
    // No query: list every tour available on this page at its first step.
    // Completed tours remain in the list so they can be replayed, but sort
    // below the ones the user hasn't finished yet.
    const seen = new Set<string>();
    const out: SearchableItem[] = [];
    const ordered = [...routeFilteredTours].sort(
      (a, b) => Number(a.isTourCompleted()) - Number(b.isTourCompleted()),
    );
    for (const tour of ordered) {
      if (seen.has(tour.config.id)) continue;
      const first = steps.find((s) => s.tourId === tour.config.id);
      if (first) {
        seen.add(tour.config.id);
        out.push(first);
      }
    }
    // Every tour: a cap dropped the finished ones (sorted last) off the list,
    // so a tour could not be replayed once done.
    return out;
  }, [input, routeFilteredTours, tourWords]);

  const revealSource = useCallback(
    async (source: { kind: "website" | "rss"; url: string }, stepIndex: number) => {
      const pipelineId = workPlace.pipelineId;
      if (pipelineId && source.url) {
        const tool = source.kind === "rss" ? "source_add_rss_feed" : "source_add_website";
        try {
          await fetch("/api/mcp/invoke", {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              tool,
              args: { pipelineId, url: source.url, mode: "page" },
            }),
          });
        } catch {
          // Already on the pipeline is fine. Show me still opens the row.
        }
      }
      requestShowSource(source);
      setIsOpen(false);
      ensurePipelineOpen("sources");
      getTourById("website-sources")?.jumpToStep(stepIndex);
    },
    [workPlace.pipelineId],
  );

  const startTourFromItem = useCallback((item: SearchableItem) => {
    if (!item.tourId) return;
    const tour = getTourById(item.tourId);
    if (!tour) return;
    setIsOpen(false);
    if (item.stepIndex && item.stepIndex > 0) {
      tour.jumpToStep(item.stepIndex);
    } else {
      tour.resetTour();
      tour.startTour();
    }
  }, []);

  // ── Wizard ──
  const askQuestion = useCallback(
    async (q: WizardQuestion, priorAnswers: Record<string, string>) => {
      setRunning(true);
      const text = await phraseQuestion(q, priorAnswers);
      pushMessage({
        id: uid(),
        role: "assistant",
        text,
        options: q.kind === "choice" ? q.options : undefined,
        choiceKind: q.kind === "choice" ? "wizard" : undefined,
      });
      if (speakReplies) speech.speak(text);
      setRunning(false);
    },
    [pushMessage, speakReplies, speech],
  );

  const runGeneration = useCallback(
    async (result: ReturnType<typeof buildResult>, pendingId: string) => {
      const onApp = onAppPage();
      if (!onApp) {
        updateMessage(pendingId, {
          pending: false,
          ...canned("notInWorkspace", { topic: result.topic }),
        });
        return;
      }

      // 1) Create the pipeline config so the settings persist for future clips.
      let pipelineId: string | undefined;
      try {
        const res = await fetch("/api/pipeline-configs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({
            name: result.name,
            generationSettings: result.generationSettings,
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as { config?: { id?: string } };
          pipelineId = data.config?.id;
        }
      } catch (err) {
        console.warn("[ai-director-help] create pipeline failed:", err);
      }

      if (pipelineId) {
        setMcpRelayPipelineId(pipelineId);
        try {
          writeActiveRail("pipeline", "account", pipelineId);
        } catch {
          /* storage unavailable */
        }
        const catalog = await fetchDirectorCatalog(pipelineId);
        catalogRef.current = catalog;
        setWorkPlace(
          catalog.place.pipelineId
            ? catalog.place
            : {
                pipelineId,
                pipelineName: result.name,
                groupId: null,
                groupName: null,
                pipelineCount: 1,
              },
        );
      }

      // 2) Build + save a first video into Review using the live editor engine.
      updateMessage(pendingId, canned("startingEditor"));
      const onProgress = (info: VideoTemplateProgress) => {
        const pct =
          typeof info.progress === "number" && info.progress > 0
            ? ` · ${Math.round(info.progress)}%`
            : "";
        updateMessage(pendingId, { text: `${info.message}${pct}` });
      };

      const [{ waitForEditorReady }, { DirectorSession }] = await Promise.all([
        import("@/lib/editor/automation"),
        import("@/lib/ai-director/session"),
      ]);
      await waitForEditorReady();

      const session = new DirectorSession({
        topic: result.topic,
        files: [],
        settings: result.settings,
        pipelineId,
        context: buildAppContext(),
      });

      const build = await session.createFromSource(result.topic, onProgress);
      if (!build.ok) {
        updateMessage(pendingId, {
          pending: false,
          ...canned(
            "buildFailed",
            { name: result.name, error: build.error ?? t("unknownError") },
            { name: result.name, error: build.error ?? hubEnglish("unknownError") },
          ),
        });
        return;
      }

      const saved = await session.saveToReview(onProgress);
      updateMessage(pendingId, {
        pending: false,
        ...(saved.ok
          ? canned("buildDone", { name: result.name, topic: result.topic })
          : canned(
              "generationFailed",
              { name: result.name, error: saved.error ?? t("unknownError") },
              { name: result.name, error: saved.error ?? hubEnglish("unknownError") },
            )),
      });
    },
    [updateMessage, t, canned],
  );

  const finishWizard = useCallback(
    async (state: WizardState) => {
      const result = buildResult(state);
      setMode("generating");
      const pendingId = uid();
      pushMessage({ id: pendingId, role: "assistant", ...canned("settingUp"), pending: true });
      try {
        await runGeneration(result, pendingId);
      } catch (err) {
        updateMessage(pendingId, {
          pending: false,
          ...canned("somethingWrong", { error: err instanceof Error ? err.message : String(err) }),
        });
      } finally {
        wizardRef.current = null;
        setMode("help");
      }
    },
    [pushMessage, updateMessage, runGeneration, canned],
  );

  const advanceWizard = useCallback(
    async (rawAnswer: string) => {
      const state = wizardRef.current;
      if (!state) return;
      const q = currentQuestion(state);
      if (!q) return;

      let stored = rawAnswer.trim();
      if (q.kind === "choice") {
        const matched = await interpretAnswer(q, rawAnswer);
        if (!matched) {
          pushMessage({
            id: uid(),
            role: "assistant",
            ...canned("didntCatch"),
            options: q.options,
            choiceKind: "wizard",
          });
          return;
        }
        stored = matched;
      }
      recordAnswer(state, stored);

      const next = currentQuestion(state);
      if (next) {
        await askQuestion(next, state.answers);
      } else {
        await finishWizard(state);
      }
    },
    [pushMessage, askQuestion, finishWizard, canned],
  );

  const startWizard = useCallback(async () => {
    setupOfferedRef.current = true;
    const state = createWizardState();
    wizardRef.current = state;
    setMode("wizard");
    const first = currentQuestion(state);
    if (first) await askQuestion(first, state.answers);
  }, [askQuestion]);

  const rememberPipeline = useCallback((id: string) => {
    const onApp = onAppPage();
    if (onApp) {
      try {
        writeActiveRail("pipeline", "account", id);
      } catch {
        /* private mode */
      }
    }
    setMcpRelayPipelineId(id);
  }, []);

  const offerPipelines = useCallback(() => {
    const choices = catalogRef.current?.pipelineChoices ?? [];
    pushMessage({
      id: uid(),
      role: "assistant",
      ...canned("whichPipeline"),
      options: [
        ...choices,
        {
          label: t("newPipeline"),
          modelLabel: hubEnglish("newPipeline"),
          value: "__new__",
          detail: t("newPipelineDetail"),
        },
      ],
      choiceKind: "pipeline",
    });
  }, [pushMessage, t, canned]);

  const applyPipeline = useCallback(
    (id: string) => {
      const catalog = catalogFromConfigs(catalogRef.current?.configs ?? [], id);
      catalogRef.current = catalog;
      setWorkPlace(catalog.place);
      rememberPipeline(id);
      if (catalog.groupChoices.length > 1) {
        pushMessage({
          id: uid(),
          role: "assistant",
          ...canned("workingInWhichGroup", { pipeline: catalog.place.pipelineName ?? "" }),
          options: catalog.groupChoices,
          choiceKind: "group",
        });
        return;
      }
      const only = catalog.groupChoices[0];
      pushMessage({
        id: uid(),
        role: "assistant",
        ...(only
          ? canned("workingInWithGroup", { pipeline: catalog.place.pipelineName ?? "", group: only.label, detail: only.detail ?? "" })
          : canned("workingInNoGroup", { pipeline: catalog.place.pipelineName ?? "" })),
      });
    },
    [pushMessage, rememberPipeline, canned],
  );

  const offerGroups = useCallback(
    (query?: string) => {
      const catalog = catalogRef.current;
      const groups = catalog?.groupChoices ?? [];
      const name = catalog?.place.pipelineName ?? t("thisPipeline");
      const englishName = catalog?.place.pipelineName ?? hubEnglish("thisPipeline");
      if (!groups.length) {
        pushMessage({
          id: uid(),
          role: "assistant",
          ...canned("noGroupYet", { name }, { name: englishName }),
        });
        return;
      }
      const narrowed = query ? narrowGroupChoices(groups, query) : { choices: groups, note: null };
      if (!narrowed.choices.length) {
        pushMessage({
          id: uid(),
          role: "assistant",
          ...(narrowed.note ? { text: narrowed.note } : canned("noGroupMatches")),
          options: groups,
          choiceKind: "group",
        });
        return;
      }
      pushMessage({
        id: uid(),
        role: "assistant",
        ...(narrowed.choices.length === groups.length
          ? canned("whichGroupIn", { name }, { name: englishName })
          : canned("groupsMatch", { name }, { name: englishName })),
        options: narrowed.choices,
        choiceKind: "group",
      });
    },
    [pushMessage, t, canned],
  );

  const chooseGroup = useCallback(
    async (groupId: string) => {
      const place = catalogRef.current?.place;
      const choice = catalogRef.current?.groupChoices.find((group) => group.value === groupId);
      if (!place?.pipelineId) return;
      setWorkPlace({ ...place, groupId, groupName: choice?.label ?? place.groupName });
      const detail = choice ? `${choice.label}. ${choice.detail}` : t("thatGroup");
      const englishDetail = choice ? detail : hubEnglish("thatGroup");
      try {
        const res = await fetch("/api/mcp/invoke", {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            tool: "pipeline_select_template_group",
            args: { pipelineId: place.pipelineId, groupId },
          }),
        });
        if (!res.ok) throw new Error("save failed");
        pushMessage({
          id: uid(),
          role: "assistant",
          ...canned("workingIn", { detail }, { detail: englishDetail }),
        });
      } catch {
        pushMessage({
          id: uid(),
          role: "assistant",
          ...canned("useGroupForChat", { detail }, { detail: englishDetail }),
        });
      }
    },
    [pushMessage, t, canned],
  );

  useEffect(() => {
    if (!isOpen) {
      setupOfferedRef.current = false;
      setPlaceLoaded(false);
      return;
    }
    const onApp = onAppPage();
    if (!onApp) {
      catalogRef.current = null;
      setWorkPlace(EMPTY_WORK_PLACE);
      setPlaceLoaded(true);
      return;
    }
    let cancelled = false;
    const preferred = getMcpRelayPipelineId() || workingPipelineId();
    void fetchDirectorCatalog(preferred).then((catalog) => {
      if (cancelled) return;
      catalogRef.current = catalog;
      setWorkPlace(catalog.place);
      setPlaceLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  useEffect(() => {
    if (!placeLoaded || !isOpen || helpMode !== "do" || mode !== "help") return;
    // An open video is work enough: no pipeline is asked for until a message needs one.
    if (setupOfferedRef.current || !onAppPage() || videoOpenHere()) return;
    if (workPlace.pipelineCount === 0) {
      setupOfferedRef.current = true;
      void startWizard();
      return;
    }
    if (!workPlace.pipelineId) {
      setupOfferedRef.current = true;
      offerPipelines();
      return;
    }
    if (!workPlace.groupId && (catalogRef.current?.groupChoices.length ?? 0) > 1) {
      setupOfferedRef.current = true;
      offerGroups();
    }
  }, [
    placeLoaded,
    isOpen,
    helpMode,
    mode,
    workPlace.pipelineCount,
    workPlace.pipelineId,
    startWizard,
    offerPipelines,
    offerGroups,
  ]);

  /**
   * The next job that has ended has its say. What was made for a plan that is put away waits here until that is brought
   * back, and what no slide waits for any more is dropped: a file was chosen instead, or the plan was written anew.
   */
  const nextFollowUp = useCallback(() => {
    if (busyRef.current) return;
    const open = draftRowRef.current;
    const waiting = followUps.current.filter(({ shot }) => shot?.row !== open || isShotJob(shot.jobId));
    const at = waiting.findIndex(({ shot }) => !shot || shot.row === open);
    const [next] = at < 0 ? [] : waiting.splice(at, 1);
    followUps.current = waiting;
    if (next) void helpReplyRef.current(next.note);
  }, []);

  /** The open plan's card, for an answer that brings none of its own: the card is on the newest message only. */
  const openCard = useCallback((): StoryboardCardData | null => {
    const plan = slideDraftRef.current;
    return plan && Array.isArray(plan.slides) ? storyboardCardFromArgs(plan) : null;
  }, []);

  const watchJob = useCallback(
    (job: { jobId: string; tool: string }) => {
      if (watchedJobs.current.has(job.jobId)) return;
      watchedJobs.current.add(job.jobId);
      const tool = job.tool;
      let jobId = job.jobId;
      const shot = isShotJob(jobId) ? { jobId, row: draftRowRef.current } : undefined;
      // By the number it was started under, which its slide knows, also when another machine took it over.
      const say = (outcome: Parameters<typeof backgroundJobNote>[2]) => {
        followUps.current.push({ note: backgroundJobNote(tool, job.jobId, outcome), shot });
        nextFollowUp();
      };
      void (async () => {
        // The server errors a job that stops making progress (2 min idle, longer
        // for Comfy / transcription), so while it still reports the job live it
        // is worth waiting on. The ceiling only bounds a tab left open for hours.
        const deadline = Date.now() + BACKGROUND_JOB_WATCH_MS;
        const startedAt = Date.now();
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 8000));
          try {
            const res = await fetch("/api/mcp/invoke", {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ tool: "mcp_job_status", args: { jobId } }),
            });
            const body = (await res.json().catch(() => null)) as { result?: unknown } | null;
            const reported = adoptPolledJobId(jobId, body?.result);
            if (reported !== jobId) {
              watchedJobs.current.add(reported);
              jobId = reported;
            }
            const read = readJobPoll(body?.result);
            if (read.kind === "wait") {
              if (read.retryJobId && read.retryJobId !== jobId) {
                watchedJobs.current.add(read.retryJobId);
                jobId = read.retryJobId;
              }
              // A check nobody picked up is not coming: the vision boxes are
              // offline. The title and description should not wait an hour
              // on it, so let the job go and carry on without the verdict.
              if (
                tool === "queue_qc_render" &&
                read.status === "pending" &&
                Date.now() - startedAt > QC_UNCLAIMED_MS
              ) {
                void fetch("/api/mcp/invoke", {
                  method: "POST",
                  credentials: "include",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ tool: "mcp_job_cancel", args: { jobId } }),
                }).catch(() => null);
                say(qcSkippedOutcome("no checking machine came online"));
                return;
              }
              continue;
            }
            say(read);
            return;
          } catch {
            // The next poll retries. A dropped status check is not a failed job.
          }
        }
        // Not a failure, and not worth re-running: say so rather than going quiet.
        pushMessage({
          id: uid(),
          role: "assistant",
          ...canned(
            "stillRunning",
            { tool: tool || t("thatJob"), jobId },
            { tool: tool || hubEnglish("thatJob"), jobId },
          ),
        });
      })();
    },
    [nextFollowUp, pushMessage, t, canned],
  );

  const helpReply = useCallback(
    async (
      text: string,
      fileNote?: string,
      sources?: { files: DirectorClipFile[]; pipelineId: string | null; from?: "picked" | "pipeline" | "none" },
    ) => {
      const facts = matchHelpFacts(text);
      const factReply = facts[0]?.answer;
      const help = async (how: boolean) => [helpFactsPromptBlock(facts), how ? await howToFacts(text, tourWords, featureText) : ""].filter(Boolean).join("\n\n");
      const background = text.startsWith("BACKGROUND JOB");
      busyRef.current = true;
      setRunning(true);
      const pendingId = uid();
      const waiting = background ? t("addingToVideo") : helpMode === "do" ? t("doingThat") : "…";
      pushMessage({ id: pendingId, role: "assistant", text: waiting, pending: true });
      // Canned bubbles go to the model in English, like the rest of the prompt.
      const history = directorHistory(messages);
      // A message with no video in progress starts one; the rest revise it.
      // This is what the cloud director's free trial counts.
      // A background job's follow-up belongs to the turn that started it.
      if (helpMode === "do") {
        if (!background) {
          if (!taskRef.current || !directorThreadRef.current) {
            directorThreadRef.current = { threadId: uid(), turn: 0 };
          }
          directorThreadRef.current.turn += 1;
        }
        setDirectorTurn(directorThreadRef.current ? { ...directorThreadRef.current } : null);
      }
      // The reply replaces the status line once. A poll loop that is still
      // winding down after the turn settled must not write over the reply.
      let settled = false;
      const onStatus = (status: string) => {
        if (!settled) updateMessage(pendingId, { text: status, pending: true });
      };
      try {
        let turnAsk: DirectorAskKind | undefined;
        let turnCard: StoryboardCardData | null = null;
        let turnPublish: PublishCardData | null = null;
        let turnVideos: RenderedVideo[] = [];
        let turnUpgrade: DirectorUpgrade | null = null;
        const reply =
          helpMode === "do"
            ? await runDirectorAgent({
                message: [
                  text,
                  fileNote,
                  workPlace.pipelineId
                    ? `WORKING IN pipelineId=${workPlace.pipelineId} name=${workPlace.pipelineName ?? ""} groupId=${workPlace.groupId ?? ""} group=${workPlace.groupName ?? "none"}`
                    : guestPipeline
                      ? `WORKING IN pipelineId=${guestPipeline.id} name=${guestPipeline.name} (saved in this browser)`
                      : "",
                ]
                  .filter(Boolean)
                  .join("\n\n"),
                request: text,
                files: sources?.files,
                filesFrom: sources?.from,
                pipelineId: sources?.pipelineId ?? workPlace.pipelineId ?? guestPipeline?.id ?? null,
                groupId: workPlace.groupId ?? null,
                history,
                transcript: taskRef.current,
                slideDraft: taskRef.current ? slideDraftRef.current : null,
                help,
                onStatus,
              }).then((turn) => {
                const keep = turn.waiting || (turn.backgroundJobs?.length ?? 0) > 0;
                const before = slideDraftRef.current;
                // Somebody who goes on with something else has done with the plan. A job that has ended is not them, and
                // while pictures are made for the plan they were told to ask whatever they like.
                const stays = !turn.planBuilt && (background || shotsOnTheWay());
                const plan = (keep || stays ? turn.slideDraft : null) ?? (stays ? before : null);
                // A plan with no notes beside it is still what the next message is about.
                taskRef.current = keep || plan ? turn.transcript || (plan ? " " : "") : "";
                slideDraftRef.current = plan;
                for (const job of turn.backgroundJobs ?? []) watchJob(job);
                turnAsk = turn.ask;
                turnCard = turn.storyboard && plan ? turn.storyboard : openCard();
                turnPublish = turn.publish ?? null;
                turnVideos = turn.videos ?? [];
                turnUpgrade = turn.upgrade ?? null;
                if (plan && before && before !== plan && Array.isArray(before.slides)) {
                  draftHistoryRef.current = pushDraftHistory(draftHistoryRef.current, before);
                  setDraftVersions(draftHistoryRef.current.length);
                }
                if (!plan) {
                  draftHistoryRef.current = [];
                  setDraftVersions(0);
                }
                persistDraftRef.current(turnCard);
                return turn.reply;
              })
            : await explainDirectorStep({
                message: text,
                facts: await help(true),
                onStatus,
              });
        const fallbackKey = helpMode === "show" ? "walkthroughsBelow" : "couldNotDo";
        const answered = reply.trim() || factReply;
        const shown = answered || t(fallbackKey);
        // The tab Director has no storyboard flow: its replies get no slideshow choices.
        const ask = directorAskForReply(shown, { slideChoices: !tabDirector() });
        const onThisPage = new Set(routeFilteredTours.map((tour) => tour.config.id));
        const source = sourceShowMe(text);
        const showMe = [
          ...(source
            ? [
                {
                  id: `source:${source.kind}`,
                  label: source.label,
                  tourId: "website-sources",
                  stepIndex: source.kind === "rss" ? 1 : 0,
                  source: { kind: source.kind, url: source.url },
                },
              ]
            : []),
          ...showMeTargets(
            text,
            buildSearchIndex(tourWords).filter(
              (item) => item.tourId && onThisPage.has(item.tourId),
            ),
          ).map((item) => ({
            id: item.id,
            label: item.label,
            tourId: item.tourId ?? "",
            stepIndex: item.stepIndex ?? 0,
          })),
        ].slice(0, 3);
        settled = true;
        updateMessage(pendingId, {
          pending: false,
          text: ask?.text ?? shown,
          modelText: answered || ask?.text ? undefined : hubEnglish(fallbackKey),
          ask: turnAsk ?? ask?.kind,
          storyboard: turnCard,
          publish: turnPublish,
          // The card plays the file itself; a reply without a card plays it here.
          ...(turnVideos.length && !turnPublish ? { videos: turnVideos } : {}),
          upgrade: turnUpgrade,
          ...(showMe.length ? { showMe } : {}),
        });
        if (speakReplies) speech.speak(ask?.text ?? shown);
      } catch (err) {
        const detail = err instanceof Error ? err.message.trim() : "";
        const fallbackKey = helpMode === "show" ? "troubleAnswering" : "tryAgainSoon";
        const own = factReply || (detail && detail.length < 240 && !detail.includes("\n") ? detail : "");
        settled = true;
        updateMessage(pendingId, {
          pending: false,
          ...(own ? { text: own } : canned(fallbackKey)),
          storyboard: openCard(),
        });
      } finally {
        setDirectorTurn(null);
        setRunning(false);
        busyRef.current = false;
        nextFollowUp();
      }
    },
    [pushMessage, updateMessage, speakReplies, speech, helpMode, messages, workPlace.pipelineId, workPlace.pipelineName, workPlace.groupId, workPlace.groupName, guestPipeline, routeFilteredTours, watchJob, nextFollowUp, openCard, t, canned, tourWords, featureText],
  );
  helpReplyRef.current = helpReply;

  const send = useCallback(
    /** `label` is what the bubble shows when `raw` is a chip's English answer. */
    async (raw: string, label?: string) => {
      const text = raw.trim();
      if (!text || running || mode === "generating") return;
      const bubble: ChatMsg = label ? { id: uid(), role: "user", text: label, modelText: text } : { id: uid(), role: "user", text };
      setInput("");
      speech.stop();
      // Asking for a person goes to the team, not the Director.
      if ((team.visible || isClaudeArtifact()) && !label && wantsPerson(text)) {
        openTeam(text);
        return;
      }
      if (mode === "wizard") {
        pushMessage(bubble);
        await advanceWizard(text);
        return;
      }
      // An answer the site owner approved from "Ask our team" (admin →
      // Questions) answers at once, with or without a model.
      const learned = label ? null : matchLearnedFact(text);
      if (learned) {
        pushMessage(bubble);
        pushMessage({ id: uid(), role: "assistant", text: learned.answer });
        return;
      }
      if (helpMode === "show" && wantsPipeline(text)) {
        pushMessage(bubble);
        await startWizard();
        return;
      }
      // "What is in this video?" needs no pipeline: it goes to the vision
      // model (lib/ai-director/look.ts), not to the pipeline pick or wizard.
      const looking = helpMode === "do" && detectLookRequest(text, pickedFilesRef.current) !== null;
      // A guest has no workspace: the pipeline pick and the wizard (which
      // ends in "open this inside your experience workspace") have nothing to
      // offer, so every message goes to the Director and its guest tools
      // (lib/ai-director/guest-tools.ts).
      const noPipelines = !getEditorHost().libraries.account;
      // An edit of the open video, or a question about it, needs none either.
      const needsPipeline = helpMode === "do" && !looking && !noPipelines && !aboutTheOpenVideo(text);
      if (helpMode === "do" && !looking && !noPipelines && wantsTemplateGroups(text) && workPlace.pipelineId) {
        pushMessage(bubble);
        offerGroups(text);
        return;
      }
      if (needsPipeline && !workPlace.pipelineId && placeLoaded && workPlace.pipelineCount > 0) {
        pushMessage(bubble);
        offerPipelines();
        return;
      }
      const wantsNewPipeline = /\b(new|another|create|set ?up)\b/i.test(text) && /\bpipeline\b/i.test(text);
      if (needsPipeline && (wantsNewPipeline || (placeLoaded && workPlace.pipelineCount === 0))) {
        pushMessage(bubble);
        await startWizard();
        return;
      }
      let fileNote: string | undefined;
      let sources: { files: DirectorClipFile[]; pipelineId: string | null; from?: "picked" | "pipeline" | "none" } | undefined;
      if (helpMode === "do") {
        const onApp = onAppPage();
        // The pipeline chosen in this chat comes first. The relay's and the
        // editor's last pipeline are fallbacks, never a different pipeline
        // whose Sources get attached behind the user's back.
        const pipelineId =
          workPlace.pipelineId || getMcpRelayPipelineId() || workingPipelineId();
        let files = pickedFilesRef.current;
        let from: "picked" | "pipeline" | "none" = files.length ? "picked" : "none";
        let pipelineBrand = "";
        if (!files.length && onApp && pipelineId) {
          const sources = await fetchPipelineDirectorSources(pipelineId);
          files = sources.files;
          from = files.length ? "pipeline" : "none";
          pipelineBrand = sources.brandText;
        }
        // The tab Director (the Claude artifact's, a website guest's) has no server Sources: its files are the ones on this computer.
        if (!files.length && tabDirector()) {
          const local = await listLocalSources().catch(() => []);
          files = local.slice(0, 40).map((f) => ({ fileId: f.id, provider: "Local", name: f.name, sourceId: LOCAL_SOURCE_ID, contentType: f.type }));
          from = files.length ? "pipeline" : "none";
        }
        // A file taken from the list leaves the others on it, for the next slide.
        setOfferFiles((offered) => (files.length > 0 && files.every((file) => offered.includes(file)) ? offered : files));
        sources = { files, pipelineId: pipelineId || null, from };
        fileNote = formatDirectorClipFiles({ files, pipelineId, from });
        const chosenBrand = formatBrandGuideForPrompt(lookRef.current);
        if (chosenBrand) {
          fileNote += `\n\nBRAND the user chose. Use it on the slides. Do not ask about a logo, colors, or fonts.\n${chosenBrand}`;
        } else if (pipelineBrand) {
          fileNote += `\n\nBRAND on this pipeline. Use it on the slides. Do not ask about a logo, colors, or fonts.\n${pipelineBrand}`;
        } else if (!tabDirector() && /\b(slides?|slideshow|deck)\b/i.test(text)) {
          // The storyboard flow's questions: the tab Director has no storyboard flow (it builds the slideshow at once).
          fileNote +=
            "\nBRAND: none. Ask about a logo (they can skip), then colors, then fonts, one question at a time. Do not list options.";
        }
      }
      pushMessage(bubble);
      await helpReply(text, fileNote, sources);
    },
    [
      running,
      mode,
      helpMode,
      speech,
      team.visible,
      openTeam,
      pushMessage,
      advanceWizard,
      startWizard,
      helpReply,
      pickedFiles,
      placeLoaded,
      workPlace.pipelineCount,
      workPlace.pipelineId,
      offerGroups,
      offerPipelines,
    ],
  );

  const handleOptionClick = useCallback(
    (opt: ChatChoice) => {
      if (running) return;
      const last = messages[messages.length - 1];
      if (!last || last.role !== "assistant") return;
      if (last.choiceKind === "pipeline") {
        pushMessage({ id: uid(), role: "user", text: opt.label, modelText: opt.modelLabel });
        if (opt.value === "__new__") {
          void startWizard();
          return;
        }
        applyPipeline(opt.value);
        return;
      }
      if (last.choiceKind === "group") {
        pushMessage({ id: uid(), role: "user", text: opt.label, modelText: opt.modelLabel });
        void chooseGroup(opt.value);
        return;
      }
      if (mode !== "wizard") return;
      pushMessage({ id: uid(), role: "user", text: opt.label, modelText: opt.modelLabel });
      void advanceWizard(opt.value);
    },
    [running, mode, messages, pushMessage, startWizard, applyPipeline, chooseGroup, advanceWizard],
  );

  const handleAskAnswer = useCallback(
    (answer: DirectorAskAnswer) => {
      if (running) return;
      if (answer.look && !isBrandGuideEmpty(answer.look)) {
        lookRef.current = mergeBrandGuide(lookRef.current, answer.look);
        const pipelineId =
          getMcpRelayPipelineId() ||
          workingPipelineId() ||
          workPlace.pipelineId;
        if (pipelineId) {
          void fetch("/api/mcp/invoke", {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              tool: "pipeline_set_brand_guide",
              args: {
                pipelineId,
                scope: "pipeline",
                brandGuide: answer.look,
              },
            }),
          }).catch(() => {
            /* the next message still carries the chosen look */
          });
        }
      }
      if (answer.file) {
        pickedFilesRef.current = [answer.file];
        setPickedFiles([answer.file]);
      }
      // It goes on the slide whose button was pressed, as long as that one still waits for a file.
      const slide = answer.file ? fileForSlideRef.current : null;
      if (answer.file) fileForSlideRef.current = null;
      const waiting = filePending((slideDraftRef.current?.slides as SlidePlanItem[] | undefined) ?? []);
      void send(waiting.some((p) => p.index === slide) ? `${answer.text} for slide ${Number(slide) + 1}` : answer.text, answer.label);
    },
    [running, send, workPlace.pipelineId],
  );

  /** The open plan as its row keeps it. */
  const draftState = useCallback(
    (draft: Record<string, unknown>, card: StoryboardCardData): StoryboardDraftState => ({
      slideDraft: draft,
      transcript: taskRef.current,
      history: draftHistoryRef.current,
      title: card.title,
      targetSeconds: card.targetSeconds,
      profile: card.profile,
      review: card.review,
    }),
    [],
  );

  /** The open plan is none any more. Resolves with whether its row will not bring it back. */
  const endDraft = useCallback((): Promise<boolean> => {
    if (draftSaveTimer.current) clearTimeout(draftSaveTimer.current);
    const row = draftRowRef.current;
    draftRowRef.current = storyboardDraftRow();
    const ended = row.saves.then(() => finishStoryboardDraft(row.id));
    row.saves = ended.then(() => {});
    return ended;
  }, []);

  /** Save the open draft to its chat row, a moment after the last change. */
  const persistDraft = useCallback((card: StoryboardCardData | null) => {
    if (draftSaveTimer.current) clearTimeout(draftSaveTimer.current);
    const onApp = onAppPage();
    const draft = slideDraftRef.current;
    if (!onApp) return;
    if (!draft || !card) {
      void endDraft();
      return;
    }
    const state = draftState(draft, card);
    const pipelineId =
      (typeof draft.pipelineId === "string" ? draft.pipelineId : null) || workPlace.pipelineId || null;
    const row = draftRowRef.current;
    draftSaveTimer.current = setTimeout(() => {
      row.saves = row.saves.then(async () => {
        row.id = await saveStoryboardDraft({ chatId: row.id, pipelineId, state });
      });
    }, 800);
  }, [workPlace.pipelineId, draftState, endDraft]);
  persistDraftRef.current = persistDraft;

  /** A plan that was left open, or put away, is in the chat to go on with. */
  const showDraft = useCallback(
    (state: StoryboardDraftState, row: StoryboardDraftRow, says: (title: string) => { text: string; modelText: string }): StoryboardCardData => {
      draftRowRef.current = row;
      slideDraftRef.current = state.slideDraft;
      taskRef.current = state.transcript || " ";
      draftHistoryRef.current = state.history;
      setDraftVersions(state.history.length);
      directorThreadRef.current = directorThreadRef.current ?? { threadId: uid(), turn: 1 };
      const card = storyboardCardFromArgs(state.slideDraft, {
        title: state.title,
        targetSeconds: state.targetSeconds,
        profile: state.profile as StoryboardCardData["profile"],
        review: state.review,
      });
      pushMessage({ id: uid(), role: "assistant", ...says(card.title), storyboard: card });
      return card;
    },
    [pushMessage],
  );

  /** The person wants no video of this plan. Until they go on with something else it can be brought back from here. */
  const putPlanAway = useCallback(
    (card: StoryboardCardData) => {
      const draft = slideDraftRef.current;
      if (!draft) return;
      const putAway = { state: draftState(draft, card), row: draftRowRef.current, shots: putShotsAway() };
      slideDraftRef.current = null;
      taskRef.current = "";
      draftHistoryRef.current = [];
      fileForSlideRef.current = null;
      directorThreadRef.current = null;
      setDraftVersions(0);
      const id = uid();
      pushMessage({ id, role: "assistant", ...canned("planPutAway", { title: card.title }), putAway });
      void endDraft().then((ended) => {
        if (!ended) updateMessage(id, canned("planMayComeBack", { title: card.title }));
      });
    },
    [draftState, endDraft, pushMessage, updateMessage, canned],
  );
  const bringPlanBack = useCallback(
    ({ state, row, shots }: NonNullable<ChatMsg["putAway"]>) => {
      shots();
      persistDraft(showDraft(state, row, (title) => canned("planIsBack", { title })));
      // Pictures made for it meanwhile go on their slides.
      nextFollowUp();
    },
    [persistDraft, showDraft, nextFollowUp, canned],
  );

  /**
   * A card edit changes the draft the next turn sends, and the card's own
   * numbers. Slides or deck-wide settings; the previous draft goes on the
   * history so Undo can bring it back, `whole`: what was added since goes.
   * Letter after letter in the same field is one step of it.
   */
  const updateStoryboardArgs = useCallback(
    (id: string, patch: Record<string, unknown>, opts: { history?: boolean; whole?: boolean; typedIn?: string } = {}) => {
      const draft = slideDraftRef.current;
      const args = opts.whole ? patch : { ...(draft ?? {}), ...patch };
      const typedIn = opts.typedIn ? `${id} ${opts.typedIn}` : null;
      const typesOn = typedIn !== null && typedIn === typedInRef.current;
      typedInRef.current = typedIn;
      if (draft && opts.history !== false && !typesOn) {
        draftHistoryRef.current = pushDraftHistory(draftHistoryRef.current, draft);
        setDraftVersions(draftHistoryRef.current.length);
      }
      if (draft) slideDraftRef.current = args;
      const shown = messagesRef.current.find((m) => m.id === id)?.storyboard;
      if (!shown) return;
      const slides = Array.isArray(args.slides) ? (args.slides as SlidePlanItem[]) : shown.slides;
      // AI shot states follow their slides across moves and removals.
      if (slides !== shown.slides) remapShotStatesBySlides(shown.slides, slides);
      // Made here, and not where the messages are updated: React may do that later, and a plan saved without its card is put away as finished.
      const card = storyboardCardFromArgs(args, {
        title: shown.title,
        targetSeconds: typeof args.targetSeconds === "number" || opts.whole ? undefined : shown.targetSeconds,
        profile: shown.profile,
        review: shown.review,
      });
      updateMessage(id, { storyboard: card });
      persistDraft(card);
    },
    [persistDraft, updateMessage],
  );
  const updateStoryboard = useCallback(
    (id: string, slides: SlidePlanItem[], { targetSeconds, typedIn }: StoryboardSlidesChange = {}) =>
      updateStoryboardArgs(id, { slides, ...(targetSeconds ? { targetSeconds } : {}) }, { typedIn }),
    [updateStoryboardArgs],
  );

  /** Deck-wide choices from the card's panels. No model call. */
  const updateStoryboardSettings = useCallback(
    (id: string, patch: StoryboardSettingsPatch) => {
      const { narration, voiceId, karaoke, soundtrackUrl, ...rest } = patch;
      const args: Record<string, unknown> = { ...rest };
      if (narration) args.narration = narration;
      if (voiceId !== undefined) args.voiceId = voiceId ?? undefined;
      if (karaoke !== undefined) args.karaoke = karaoke;
      if (soundtrackUrl !== undefined) args.soundtrackUrl = /^https?:\/\//.test(soundtrackUrl) ? soundtrackUrl : undefined;
      updateStoryboardArgs(id, args);
    },
    [updateStoryboardArgs],
  );

  /** Synthesize one slide's line in the tab; the measured seconds replace the estimate. */
  const hearSlide = useCallback(
    async (id: string, index: number) => {
      const draft = slideDraftRef.current;
      const slides = (draft?.slides as SlidePlanItem[] | undefined) ?? [];
      const slide = slides[index];
      if (!slide?.spoken?.trim() || hearing != null) return;
      setHearing(index);
      try {
        const seconds = await hearLine(slide.spoken, typeof draft?.voiceId === "string" ? draft.voiceId : undefined);
        if (seconds > 0) {
          const current = (slideDraftRef.current?.slides as SlidePlanItem[] | undefined) ?? [];
          updateStoryboardArgs(
            id,
            { slides: current.map((s, i) => (i === index && s.spoken === slide.spoken ? { ...s, spokenSec: seconds } : s)) },
            { history: false },
          );
        }
      } catch (e) {
        pushMessage({
          id: uid(),
          role: "assistant",
          ...canned("couldNotPlayLine", { error: e instanceof Error ? e.message : String(e) }),
        });
      } finally {
        setHearing(null);
      }
    },
    [hearing, pushMessage, updateStoryboardArgs, t],
  );

  const storyboardAction = useCallback(
    (id: string, action: StoryboardAction, index?: number) => {
      if (running) return;
      if (action === "build") {
        void send("Build it");
        return;
      }
      if (action === "putAway") {
        const card = messagesRef.current.find((m) => m.id === id)?.storyboard;
        if (card) putPlanAway(card);
        return;
      }
      if (action === "regenerate" && index != null) {
        void send(`Regenerate shot ${index + 1}`);
        return;
      }
      if (action === "clone") {
        void send("Clone my voice");
        return;
      }
      if (action === "brand") {
        updateMessage(id, { ask: "colors" });
        return;
      }
      if (action === "undo") {
        const previous = draftHistoryRef.current.pop();
        setDraftVersions(draftHistoryRef.current.length);
        if (previous) updateStoryboardArgs(id, previous, { history: false, whole: true });
        return;
      }
      if (action === "file" && index != null) {
        // The slide switches to a source file, and the one that is picked below goes on it.
        fileForSlideRef.current = index;
        const slides = (slideDraftRef.current?.slides as SlidePlanItem[] | undefined) ?? [];
        if (slides[index] && filePending([slides[index]]).length === 0) {
          updateStoryboard(
            id,
            slides.map((slide, i) =>
              i === index
                ? slide.videoFrom === "ai"
                  ? { ...slide, videoFrom: "source" as const, videoUrl: undefined, videoPrompt: undefined }
                  : { ...slide, imageFrom: "source" as const, mediaUrl: undefined, imagePrompt: undefined }
                : slide,
            ),
          );
        }
        updateMessage(id, { ask: "file" });
        return;
      }
      if (action === "regenerate" || action === "file") return;
      updateMessage(id, { ask: action });
    },
    [running, send, updateMessage, updateStoryboard, updateStoryboardArgs, putPlanAway],
  );

  /** Every publish button is one tool call; the card shows what came back. */
  const publishAction = useCallback(
    async (id: string, action: PublishAction) => {
      const current = messages.find((m) => m.id === id)?.publish;
      if (!current || publishBusy) return;
      const show = (card: PublishCardData) => {
        rememberPublishCard(card.status === "posted" || card.status === "rejected" ? null : card);
        updateMessage(id, { publish: card });
      };
      if (action.kind === "toggle_account") {
        const accounts = current.accounts.map((a) => (a.id === action.id ? { ...a, selected: !a.selected } : a));
        const next = { ...current, accounts, notes: [] };
        show(next);
        const added = accounts.find((a) => a.id === action.id);
        if (added?.selected && !next.copy.some((c) => c.platform === added.platform)) {
          setPublishBusy(true);
          try {
            show({ ...next, writing: true });
            const copy = await writePublishCopy(next, { platforms: [added.platform] });
            show({ ...next, copy, writing: false });
          } finally {
            setPublishBusy(false);
          }
        }
        return;
      }
      setPublishBusy(true);
      try {
        switch (action.kind) {
          case "save_copy": {
            const note = await savePublishCopy(current, action.copy);
            show({ ...current, copy: current.copy.some((c) => c.platform === action.copy.platform) ? current.copy.map((c) => (c.platform === action.copy.platform ? action.copy : c)) : [...current.copy, action.copy], notes: [note] });
            break;
          }
          case "regenerate_copy": {
            show({ ...current, writing: true, notes: [] });
            const copy = await writePublishCopy(current, { platforms: [action.platform], rewrite: true });
            show({ ...current, copy, writing: false, notes: [t("freshCopy", { platform: action.platform })] });
            break;
          }
          case "platform_settings": {
            const note = await savePlatformSettings(current, action.platform, action.settings);
            show({ ...current, notes: [note] });
            break;
          }
          case "set_schedule":
            show(await scheduleCard(current, action.schedule));
            break;
          case "approve":
            show(await approveCard(current));
            break;
          case "post_now":
            show(await postNowCard(current));
            break;
          case "reject": {
            const { card, did } = await rejectCard(current);
            const notes = did.ok
              ? [t(did.postLeft ? "rejectedHeld" : "rejectedNote")]
              : did.held
                ? [tUpcoming("deleteHeld", { service: did.held.service || tUpcoming("deleteHeldService") }), ...(did.held.takenBack ? [tUpcoming("deleteHeldRest")] : []), t("rejectAgain")]
                : [t("couldNotReject", { error: did.error || t("unknownError") })];
            show({ ...card, notes });
            break;
          }
        }
      } catch (e) {
        show({ ...current, writing: false, notes: [e instanceof Error ? e.message : String(e)] });
      } finally {
        setPublishBusy(false);
      }
    },
    [messages, publishBusy, updateMessage, t, tUpcoming],
  );

  // A draft left open in an earlier session comes back when the panel opens.
  useEffect(() => {
    // The plan is one of the pipeline the chat works in, so that has to be known first.
    if (!isOpen || !placeLoaded || draftRestoredRef.current || taskRef.current || helpMode !== "do") return;
    const onApp = onAppPage();
    if (!onApp) return;
    let live = true;
    void loadOpenStoryboardDraft(workPlace.pipelineId || null).then((found) => {
      if (!live) return;
      draftRestoredRef.current = true;
      if (!found || taskRef.current) return;
      showDraft(found.state, storyboardDraftRow(found.chatId), (title) => canned("planStillHere", { title }));
    });
    return () => {
      live = false;
    };
  }, [isOpen, placeLoaded, helpMode, workPlace.pipelineId, showDraft, canned]);

  // ── Saved conversations ──
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  /** Queue a write of this conversation, once it has a message from the person and has changed. */
  const saveChatNow = useCallback(
    (bubbles: ChatMsg[]) => {
      if (chatSaveOffRef.current) return;
      const stored = directorChatMessages(bubbles);
      if (!hasUserTurn(stored)) return;
      const transcript = taskRef.current.trim() ? taskRef.current : "";
      const signature = JSON.stringify([stored, transcript]);
      if (signature === lastSavedRef.current) return;
      lastSavedRef.current = signature;
      const gen = chatGenRef.current;
      const state = {
        kind: DIRECTOR_CHAT_KIND,
        ...(transcript ? { transcript } : {}),
        pipelineId: workPlace.pipelineId ?? null,
        pipelineName: workPlace.pipelineName ?? null,
      } as const;
      chatSaveChain.current = chatSaveChain.current.then(async () => {
        try {
          const id = await saveDirectorChat({
            id: chatIdsByGen.current.get(gen) ?? null,
            title: directorChatTitle(stored),
            messages: stored,
            state,
          });
          if (id) chatIdsByGen.current.set(gen, id);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (/unauthori[sz]ed|sign in/i.test(message)) chatSaveOffRef.current = true;
          if (gen === chatGenRef.current) lastSavedRef.current = "";
          console.warn("[ai-director-help] saving the chat failed:", message);
        }
      });
    },
    [workPlace.pipelineId, workPlace.pipelineName],
  );

  // Past chats reload each time they are opened; closing the box leaves them.
  useEffect(() => {
    if (!isOpen) setHistoryOpen(false);
  }, [isOpen]);

  // Save a moment after the conversation changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `messages` is the trigger; the save reads messagesRef
  useEffect(() => {
    if (chatSaveTimer.current) clearTimeout(chatSaveTimer.current);
    chatSaveTimer.current = setTimeout(() => {
      chatSaveTimer.current = null;
      saveChatNow(messagesRef.current);
    }, 1000);
    return () => {
      if (chatSaveTimer.current) clearTimeout(chatSaveTimer.current);
    };
  }, [messages, saveChatNow]);

  /** Write any change still waiting on the timer, now. */
  const flushChatSave = useCallback(() => {
    if (chatSaveTimer.current) {
      clearTimeout(chatSaveTimer.current);
      chatSaveTimer.current = null;
    }
    saveChatNow(messagesRef.current);
  }, [saveChatNow]);

  /** Put another conversation on screen. An open storyboard keeps its own draft row. */
  const switchConversation = useCallback(
    (next: { id: string | null; messages: ChatMsg[]; transcript: string }) => {
      chatGenRef.current += 1;
      if (next.id) chatIdsByGen.current.set(chatGenRef.current, next.id);
      lastSavedRef.current = next.id
        ? JSON.stringify([directorChatMessages(next.messages), next.transcript])
        : "";
      taskRef.current = next.transcript;
      directorThreadRef.current = next.transcript ? { threadId: uid(), turn: 1 } : null;
      setDirectorTurn(null);
      if (draftSaveTimer.current) clearTimeout(draftSaveTimer.current);
      slideDraftRef.current = null;
      draftHistoryRef.current = [];
      draftRowRef.current = storyboardDraftRow();
      resetShotMedia();
      setDraftVersions(0);
      wizardRef.current = null;
      followUps.current = [];
      setMode("help");
      setConfirmDeleteId(null);
      setHistoryOpen(false);
      setMessages(next.messages);
    },
    [],
  );

  const startNewChat = useCallback(() => {
    if (busyRef.current) return;
    flushChatSave();
    switchConversation({ id: null, messages: [{ id: uid(), role: "assistant", ...greeting }], transcript: "" });
  }, [flushChatSave, switchConversation, greeting]);

  const openHistory = useCallback(() => {
    flushChatSave();
    setHistoryOpen(true);
    setConfirmDeleteId(null);
    setHistoryError(false);
    setSavedChats(null);
    void chatSaveChain.current
      .then(() => listDirectorChats())
      .then((list) => setSavedChats(list))
      .catch((err) => {
        console.warn("[ai-director-help] listing chats failed:", err);
        setSavedChats([]);
        setHistoryError(true);
      });
  }, [flushChatSave]);

  const openSavedChat = useCallback(
    async (id: string) => {
      if (busyRef.current) return;
      setHistoryError(false);
      const chat = await loadDirectorChat(id).catch(() => null);
      if (!chat || chat.messages.length === 0) {
        setHistoryError(true);
        return;
      }
      flushChatSave();
      switchConversation({
        id: chat.id,
        messages: chat.messages.map((m) => ({ ...m })),
        transcript: chat.state.transcript ?? "",
      });
    },
    [flushChatSave, switchConversation],
  );

  const removeSavedChat = useCallback(
    async (id: string) => {
      setConfirmDeleteId(null);
      try {
        await chatSaveChain.current;
        await deleteDirectorChat(id);
      } catch (err) {
        console.warn("[ai-director-help] deleting the chat failed:", err);
        setHistoryError(true);
        return;
      }
      setSavedChats((list) => (list ?? []).filter((c) => c.id !== id));
      // The open conversation was this one: start fresh rather than write it back.
      if (chatIdsByGen.current.get(chatGenRef.current) === id && !busyRef.current) {
        if (chatSaveTimer.current) clearTimeout(chatSaveTimer.current);
        switchConversation({ id: null, messages: [{ id: uid(), role: "assistant", ...greeting }], transcript: "" });
        setHistoryOpen(true);
      }
    },
    [switchConversation, greeting],
  );

  useEffect(() => {
    if (!isOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsOpen(false);
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [isOpen]);

  useEffect(() => {
    if (!isOwner) return;
    dispatchHelpPanel(isOpen);
    return () => {
      if (isOpen) dispatchHelpPanel(false);
    };
  }, [isOpen, isOwner]);

  useEffect(() => {
    if (!isOwner) return;
    const close = () => setIsOpen(false);
    window.addEventListener(HELP_PANEL_CLOSE_EVENT, close);
    const ask = (e: Event) => {
      setIsOpen(true);
      setTeamOpen(false);
      setHistoryOpen(false);
      setInput((e as CustomEvent<string>).detail);
    };
    window.addEventListener(HELP_PANEL_ASK_EVENT, ask);
    return () => {
      window.removeEventListener(HELP_PANEL_CLOSE_EVENT, close);
      window.removeEventListener(HELP_PANEL_ASK_EVENT, ask);
    };
  }, [isOwner]);

  const toursVisible = helpMode === "show" || toursOpen;

  if (!isOwner) return null;

  const lastMessageId = messages[messages.length - 1]?.id;

  return (
    <div className="openreel-editor">
      <motion.button
        onClick={toggleOpen}
        data-tour="help-launcher"
        className="fixed z-(--layer-hub) w-12 h-12 bg-primary text-primary-foreground shadow-lg hover:bg-primary/90 transition-colors flex items-center justify-center bottom-0 right-0 rounded-none min-[640px]:bottom-6 min-[640px]:right-6 min-[640px]:rounded-full"
        whileHover={{ scale: 1.05 }}
        whileTap={{ scale: 0.95 }}
        aria-label={t("title")}
      >
        <HelpCircle size={22} />
      </motion.button>

      <AnimatePresence>
        {isOpen && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="fixed inset-0 z-(--layer-hub)"
              onClick={() => setIsOpen(false)}
            />

            <motion.div
              initial={{ opacity: 0, y: 20, scale: 0.95 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 20, scale: 0.95 }}
              transition={{ type: "spring", stiffness: 400, damping: 30 }}
              className="fixed bottom-20 right-6 z-[calc(var(--layer-hub)+1)] w-96 max-w-[calc(100vw-3rem)] bg-background-secondary border border-border rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[75vh]"
            >
              {/* Header */}
              <div className="px-4 py-3 border-b border-border shrink-0">
                {/* One line each: the title truncates before anything wraps. */}
                <div className="flex items-center justify-between gap-2">
                  <h3 className="min-w-0 text-2 font-semibold text-text-primary flex items-center gap-1.5">
                    <Sparkles size={14} className="text-primary shrink-0" />
                    <span className="truncate">{t("title")}</span>
                  </h3>
                  <div className="flex items-center gap-1 shrink-0">
                    <BrowserAiStatus variant="chip" />
                    <button
                      type="button"
                      onClick={startNewChat}
                      disabled={running}
                      aria-label={t("newChat")}
                      title={t("newChat")}
                      className="p-1.5 rounded hover:bg-background-tertiary text-text-muted hover:text-text-primary transition-colors disabled:opacity-40 disabled:pointer-events-none"
                    >
                      <SquarePen size={14} />
                    </button>
                    {(team.visible || isClaudeArtifact()) && (
                      <button
                        type="button"
                        onClick={() => (teamOpen ? setTeamOpen(false) : openTeam(""))}
                        aria-label={team.unread > 0 ? t("askTeamUnread", { count: team.unread }) : t("askTeam")}
                        aria-pressed={teamOpen}
                        title={t("askTeam")}
                        data-testid="ask-team-button"
                        className={`relative p-1.5 rounded hover:bg-background-tertiary text-text-muted hover:text-text-primary transition-colors ${teamOpen ? "bg-primary/10 text-primary" : ""}`}
                      >
                        <LifeBuoy size={14} />
                        {team.unread > 0 && (
                          <span aria-hidden className="absolute right-0.5 top-0.5 h-2 w-2 rounded-full bg-error" />
                        )}
                      </button>
                    )}
                    {/* The Claude artifact keeps no chats to pull back up. */}
                    {!isClaudeArtifact() && (
                      <button
                        type="button"
                        onClick={() => {
                          setTeamOpen(false);
                          if (historyOpen) setHistoryOpen(false);
                          else openHistory();
                        }}
                        aria-label={t("pastChats")}
                        aria-pressed={historyOpen}
                        title={t("pastChats")}
                        className={`p-1.5 rounded hover:bg-background-tertiary text-text-muted hover:text-text-primary transition-colors disabled:opacity-40 disabled:pointer-events-none ${historyOpen ? "bg-primary/10 text-primary" : ""}`}
                      >
                        <History size={14} />
                      </button>
                    )}
                    <button
                      onClick={() => setSpeakReplies((v) => !v)}
                      title={speakReplies ? t("muteReplies") : t("speakReplies")}
                      className={`p-1.5 rounded transition-colors ${
                        speakReplies
                          ? "bg-primary/10 text-primary"
                          : "text-text-muted hover:bg-background-tertiary hover:text-text-primary"
                      }`}
                    >
                      {speakReplies ? <Volume2 size={14} /> : <VolumeX size={14} />}
                    </button>
                    <button
                      onClick={() => setIsOpen(false)}
                      aria-label={t("close")}
                      title={t("close")}
                      className="p-1.5 rounded hover:bg-background-tertiary text-text-muted hover:text-text-primary transition-colors"
                    >
                      <X size={16} />
                    </button>
                  </div>
                </div>
                <DirectorModelMenu className="mt-2" />
                <div className="mt-1.5 flex min-w-0 items-center gap-2 text-10px text-text-muted">
                  <span className="truncate">
                    {workPlace.pipelineName ?? guestPipeline?.name ?? t("noPipeline")}
                    {" · "}
                    {workPlace.groupName ?? t("noGroup")}
                  </span>
                  {!workPlace.pipelineId && !guestPipeline && (
                    <button
                      type="button"
                      onClick={() => {
                        if (workPlace.pipelineCount === 0) {
                          void startWizard();
                          return;
                        }
                        offerPipelines();
                      }}
                      className="shrink-0 font-medium text-primary hover:underline"
                    >
                      {workPlace.pipelineCount === 0 ? t("setUp") : t("choose")}
                    </button>
                  )}
                </div>
              </div>

              {/* Past chats */}
              {teamOpen && !historyOpen && (
                <AskTeamView
                  thread={team.thread}
                  draft={teamDraft}
                  directorReply={
                    [...messages].reverse().find((m) => m.role === "assistant" && !m.pending && m.id !== messages[0]?.id)?.text ?? null
                  }
                  onBack={() => setTeamOpen(false)}
                  onSent={() => team.refresh(true)}
                />
              )}

              {historyOpen && (
                <div className="flex-1 overflow-y-auto px-3 py-3" data-testid="director-chat-history">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setHistoryOpen(false)}
                      className="flex items-center gap-1 text-1 font-medium text-text-secondary hover:text-text-primary"
                    >
                      <ArrowLeft size={12} />
                      {t("backToChat")}
                    </button>
                    <span className="truncate text-10px text-text-muted">
                      {!getEditorHost().storage.account ? t("chatsKeptHere") : t("chatsKeptInAccount")}
                    </span>
                  </div>
                  {historyError && (
                    <p role="alert" className="mb-2 text-1 text-error">
                      {t("chatHistoryError")}
                    </p>
                  )}
                  {savedChats === null ? (
                    <p className="text-1 text-text-muted">{t("loadingChats")}</p>
                  ) : savedChats.length === 0 ? (
                    <p className="text-1 text-text-muted">{t("noPastChats")}</p>
                  ) : (
                    <ul className="flex flex-col gap-1">
                      {savedChats.map((chat) => {
                        const current = chatIdsByGen.current.get(chatGenRef.current) === chat.id;
                        return (
                          <li key={chat.id} className="flex items-center gap-1">
                            <button
                              type="button"
                              disabled={running}
                              onClick={() => (current ? setHistoryOpen(false) : void openSavedChat(chat.id))}
                              className={`min-w-0 flex-1 rounded-lg border px-3 py-1.5 text-left transition-colors disabled:opacity-50 ${
                                current
                                  ? "border-primary/50 bg-primary/10"
                                  : "border-border bg-background-tertiary hover:border-primary/50"
                              }`}
                            >
                              <span className="block truncate text-1 font-medium text-text-primary">{chat.title}</span>
                              <span className="block text-10px text-text-muted">
                                {new Date(chat.updatedAt).toLocaleString(locale, {
                                  dateStyle: "medium",
                                  timeStyle: "short",
                                })}
                              </span>
                            </button>
                            {confirmDeleteId === chat.id ? (
                              <button
                                type="button"
                                disabled={running}
                                onClick={() => void removeSavedChat(chat.id)}
                                className="shrink-0 rounded px-2 py-1 text-1 font-medium text-error hover:bg-background-tertiary disabled:opacity-40"
                              >
                                {t("confirmDeleteChat")}
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={running}
                                onClick={() => setConfirmDeleteId(chat.id)}
                                aria-label={t("deleteChat", { title: chat.title })}
                                title={t("deleteChat", { title: chat.title })}
                                className="p-1.5 rounded hover:bg-background-tertiary text-text-muted hover:text-text-primary transition-colors disabled:opacity-40 disabled:pointer-events-none shrink-0"
                              >
                                <Trash2 size={13} />
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              )}

              {/* Messages */}
              <div ref={listRef} className={`flex-1 overflow-y-auto px-3 py-3 space-y-3 ${historyOpen || teamOpen ? "hidden" : ""}`}>
                {messages.map((m) => (
                  <div
                    key={m.id}
                    className={`flex flex-col ${m.role === "user" ? "items-end" : "items-start"}`}
                  >
                    <div
                      className={`max-w-[85%] whitespace-pre-wrap rounded-2xl px-3 py-2 text-2 ${
                        m.role === "user"
                          ? "bg-primary text-primary-foreground"
                          : m.pending
                            ? "bg-background-tertiary text-text-muted"
                            : "bg-background-tertiary text-text-primary"
                      }`}
                    >
                      {m.text}
                    </div>
                    {m.role === "assistant" && m.videos && m.videos.length > 0 && (
                      <div className="mt-2 flex w-[95%] flex-wrap gap-2">
                        {m.videos.map((v) => (
                          <figure key={v.url} className="flex flex-col gap-0.5">
                            {/* biome-ignore lint/a11y/useMediaCaption: the captions are burned into the render */}
                            <video src={v.url} controls preload="metadata" playsInline className="max-h-56 max-w-full rounded-lg bg-black" />
                            {(v.ratioId || v.title) && (
                              <figcaption className="text-10px text-text-muted">{[v.title, v.ratioId].filter(Boolean).join(" · ")}</figcaption>
                            )}
                          </figure>
                        ))}
                      </div>
                    )}
                    {m.role === "assistant" && m.showMe && m.showMe.length > 0 && (
                      <div className="mt-2 flex w-[85%] flex-col gap-1.5">
                        {m.showMe.map((target) => (
                          <button
                            key={target.id}
                            type="button"
                            onClick={() => {
                              if (target.source) {
                                void revealSource(target.source, target.stepIndex);
                                return;
                              }
                              startTourFromItem({
                                type: "tour-step",
                                id: target.id,
                                label: target.label,
                                description: "",
                                keywords: [],
                                category: "",
                                tourId: target.tourId,
                                stepIndex: target.stepIndex,
                              });
                            }}
                            className="w-full rounded-lg border border-border bg-background-tertiary px-3 py-1.5 text-left text-1 font-medium text-text-primary hover:border-primary/50"
                          >
                            {t("showMe", { label: target.label })}
                          </button>
                        ))}
                      </div>
                    )}
                    {m.role === "assistant" && m.publish && m.id === lastMessageId && (
                      <div className="w-[95%]">
                        <PublishCard
                          card={m.publish}
                          disabled={running}
                          busy={publishBusy}
                          onAction={(action) => void publishAction(m.id, action)}
                        />
                      </div>
                    )}
                    {m.role === "assistant" && m.storyboard && m.id === lastMessageId && (
                      <div className="w-[95%]">
                        <StoryboardCard
                          card={m.storyboard}
                          disabled={running}
                          canUndo={draftVersions > 0}
                          hearing={hearing}
                          onChange={(slides, more) => updateStoryboard(m.id, slides, more)}
                          onAction={(action, index) => storyboardAction(m.id, action, index)}
                          onSettings={(patch) => updateStoryboardSettings(m.id, patch)}
                          onHear={(index) => void hearSlide(m.id, index)}
                          askControls={(kind) => (
                            <DirectorAskControls
                              kind={kind}
                              files={offerFiles}
                              disabled={running}
                              onAnswer={handleAskAnswer}
                              onPreview={setPreviewFile}
                            />
                          )}
                        />
                      </div>
                    )}
                    {m.putAway && !messages.slice(messages.indexOf(m) + 1).some((later) => later.role === "user" || later.storyboard) && (
                      <button
                        type="button"
                        disabled={running}
                        onClick={() => m.putAway && bringPlanBack(m.putAway)}
                        className="mt-2 rounded-full border border-border bg-background-tertiary px-3 py-1 text-1 text-text-primary hover:border-primary/50 disabled:opacity-40"
                      >
                        {t("bringPlanBack")}
                      </button>
                    )}
                    {m.role === "assistant" && m.upgrade && (
                      <div className="w-[85%]">
                        <UpgradeChip upgrade={m.upgrade} />
                      </div>
                    )}
                    {m.role === "assistant" &&
                      (team.visible || isClaudeArtifact()) &&
                      m.id === lastMessageId &&
                      !m.pending &&
                      (couldNotAnswer(m.modelText ?? m.text) ||
                        m.text === t("troubleAnswering") ||
                        m.text === t("tryAgainSoon")) && (
                        <button
                          type="button"
                          onClick={() =>
                            openTeam([...messages].reverse().find((x) => x.role === "user")?.text ?? "")
                          }
                          data-testid="ask-team-offer"
                          className="mt-1.5 flex items-center gap-1 rounded-full border border-primary/40 px-2.5 py-1 text-11px font-medium text-primary hover:bg-primary/10"
                        >
                          <LifeBuoy size={12} />
                          {t("askTeamOffer")}
                        </button>
                      )}
                    {m.role === "assistant" && m.ask && m.id === lastMessageId && (
                      <div className="w-[85%]">
                        <DirectorAskControls
                          kind={m.ask}
                          files={offerFiles}
                          disabled={running}
                          onAnswer={handleAskAnswer}
                          onPreview={setPreviewFile}
                        />
                      </div>
                    )}
                    {m.role === "assistant" && m.options && m.id === lastMessageId && (
                      <div
                        className={
                          m.options.some((opt) => opt.detail)
                            ? "mt-2 flex flex-col gap-1.5"
                            : "mt-2 flex flex-wrap gap-1.5"
                        }
                      >
                        {m.options.map((opt) => {
                          const listed = m.choiceKind === "pipeline" || m.choiceKind === "group";
                          return (
                            <button
                              key={opt.value}
                              onClick={() => handleOptionClick(opt)}
                              disabled={running || (!listed && mode !== "wizard")}
                              className={
                                opt.detail
                                  ? "w-full rounded-lg border border-border bg-background-tertiary px-3 py-1.5 text-left hover:bg-background-elevated hover:border-primary/50 transition-colors disabled:opacity-40"
                                  : "rounded-full border border-border bg-background-tertiary px-3 py-1 text-1 text-text-primary hover:bg-background-elevated hover:border-primary/50 transition-colors disabled:opacity-40"
                              }
                            >
                              <span className="block text-1 font-medium text-text-primary">{opt.label}</span>
                              {opt.detail && (
                                <span className="mt-0.5 block text-10px leading-snug text-text-muted">
                                  {opt.detail}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ))}
                {messages.length <= 1 && !messages.some((m) => m.role === "user") && mode === "help" && helpMode === "do" && !running && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {STARTER_CHIPS.map((chip) => (
                      <button
                        key={chip.id}
                        type="button"
                        onClick={() => {
                          if (chip.send) void send(chip.text);
                          else setInput(chip.text);
                        }}
                        className="rounded-full border border-border bg-background-tertiary px-3 py-1 text-1 text-text-primary hover:border-primary/50 hover:bg-background-elevated transition-colors"
                      >
                        {t(`starters.${chip.id}`)}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Walkthroughs stay reachable in both modes. Show me how opens them. */}
              {suggestions.length > 0 && mode !== "generating" && helpMode === "do" && !toursOpen && (
                <div className="border-t border-border px-3 py-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => setToursOpen(true)}
                    className="text-11px font-medium text-text-secondary hover:text-text-primary"
                  >
                    {t("walkthroughs")}
                  </button>
                </div>
              )}
              {suggestions.length > 0 && mode !== "generating" && toursVisible && (
                <div className="border-t border-border px-3 py-2 shrink-0">
                  <div className="flex items-center gap-1 mb-1.5">
                    <span className="text-10px font-medium text-text-muted uppercase tracking-wider">
                      {input.trim() ? t("suggestedWalkthroughs") : t("pageWalkthroughs")}
                    </span>
                    {helpMode === "do" && (
                      <button
                        type="button"
                        onClick={() => setToursOpen(false)}
                        className="ml-auto text-10px text-text-muted hover:text-text-primary"
                      >
                        {t("hide")}
                      </button>
                    )}
                  </div>
                  <div className="flex flex-col gap-1 max-h-48 overflow-y-auto custom-scrollbar">
                    {suggestions.map((item) => (
                      <button
                        key={item.id}
                        onClick={() => startTourFromItem(item)}
                        className="w-full flex items-center gap-2 px-2 py-1.5 rounded-lg hover:bg-background-tertiary transition-colors text-left group"
                      >
                        <span className="w-6 h-6 rounded-md bg-primary/10 flex items-center justify-center text-primary shrink-0">
                          {(item.tourId && TOUR_ICONS[item.tourId]) || <Play size={12} />}
                        </span>
                        <span className="flex-1 min-w-0">
                          <span className="text-1 text-text-primary font-medium block truncate">
                            {item.tourLabel}
                          </span>
                          <span className="text-10px text-text-muted block truncate">
                            {item.label}
                          </span>
                        </span>
                        <ArrowRight
                          size={12}
                          className="text-text-muted group-hover:text-text-secondary shrink-0"
                        />
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Composer */}
              <div className={`border-t border-border p-2 shrink-0 ${historyOpen || teamOpen ? "hidden" : ""}`}>
                {pickedFiles.length > 0 ? (
                  <div className="mb-2 flex flex-wrap gap-1">
                    {pickedFiles.map((file) => (
                      <span
                        key={`${file.provider}:${file.fileId}`}
                        className="inline-flex max-w-full items-center gap-1 rounded-full bg-background-tertiary px-2 py-0.5 text-10px text-text-primary"
                      >
                        <span className="truncate">{file.name}</span>
                        <button
                          type="button"
                          title={t("removeFile", { name: file.name })}
                          onClick={() =>
                            setPickedFiles((current) =>
                              current.filter(
                                (item) =>
                                  item.fileId !== file.fileId || item.provider !== file.provider,
                              ),
                            )
                          }
                          className="text-text-muted hover:text-text-primary"
                        >
                          <X size={10} />
                        </button>
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="mb-2 text-10px text-text-muted">
                    {t("noFilesPicked")}
                  </p>
                )}
                <div className="flex items-end gap-2">
                  <textarea
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        void send(input);
                      }
                    }}
                    rows={2}
                    disabled={mode === "generating"}
                    placeholder={
                      dictation.recording
                        ? t("listening")
                        : dictation.transcribing
                          ? t("transcribing")
                            : mode === "wizard"
                            ? t("typeAnswer")
                            : helpMode === "show"
                              ? t("askHow")
                              : t("tellMe")
                    }
                    className="flex-1 resize-none rounded-lg border border-border bg-background-tertiary px-3 py-2 text-2 text-text-primary placeholder:text-text-muted outline-none focus:border-primary disabled:opacity-50"
                  />
                  <div className="flex flex-col gap-1">
                    <button
                      type="button"
                      onClick={() => (!getEditorHost().libraries.account ? localPickRef.current?.click() : setPickingFiles(true))}
                      disabled={mode === "generating"}
                      title={!getEditorHost().libraries.account ? t("attachLocal") : t("chooseSources")}
                      className="rounded-lg bg-background-tertiary p-2 text-text-secondary hover:bg-background-elevated disabled:opacity-50"
                    >
                      <Paperclip size={16} />
                    </button>
                    <input
                      ref={localPickRef}
                      type="file"
                      accept="image/*,video/*"
                      multiple
                      className="sr-only"
                      aria-label={t("attachLocal")}
                      onChange={(e) => {
                        if (e.target.files?.length) void attachLocalFiles(e.target.files);
                        e.target.value = "";
                      }}
                    />
                    {dictation.supported && (
                      <button
                        type="button"
                        onClick={dictation.toggle}
                        disabled={dictation.transcribing || mode === "generating"}
                        title={dictation.recording ? t("stopTranscribe") : t("speak")}
                        className={`rounded-lg p-2 text-2 disabled:opacity-50 transition-colors ${
                          dictation.recording
                            ? "bg-red-9 text-white animate-pulse"
                            : "bg-background-tertiary text-text-secondary hover:bg-background-elevated"
                        }`}
                      >
                        {dictation.recording ? <Square size={16} /> : <Mic size={16} />}
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void send(input)}
                    disabled={!input.trim() || running || mode === "generating"}
                    title={t("send")}
                    className="rounded-lg bg-primary p-2 text-primary-foreground hover:bg-primary/90 disabled:opacity-40 transition-colors"
                  >
                    <Send size={16} />
                  </button>
                </div>
              </div>
              {previewFile && (
                <SourceFilePreviewDialog
                  file={previewFile}
                  siblings={offerFiles}
                  onClose={() => setPreviewFile(null)}
                />
              )}
              {pickingFiles && (
                <LibraryFilePicker
                  title={t("pickerTitle")}
                  accept={["video", "image"]}
                  multiple
                  alreadyPicked={pickedFiles.map((file) => file.url).filter((url): url is string => Boolean(url))}
                  onClose={() => setPickingFiles(false)}
                  onPick={(files) => {
                    setPickedFiles((current) => {
                      const next = [...current];
                      for (const file of files) {
                        if (!file.fileId || !file.provider) continue;
                        if (
                          next.some(
                            (item) => item.fileId === file.fileId && item.provider === file.provider,
                          )
                        ) {
                          continue;
                        }
                        next.push({
                          fileId: file.fileId,
                          provider: file.provider,
                          name: file.name,
                          sourceId: file.sourceId,
                          url: file.url,
                        });
                      }
                      return next;
                    });
                  }}
                />
              )}
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </div>
  );
};
