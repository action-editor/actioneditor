import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { flushSync } from "react-dom";
import { useTranslations } from "use-intl";
import {
  GraduationCap,
  Loader2,
  MessagesSquare,
  Radio,
  Workflow,
  Plus,
  ChevronRight,
  ChevronUp,
  ChevronDown,
  PanelLeftOpen,
  Upload,
  ExternalLink,
} from "lucide-react";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { PROJECT_HOME, PROJECT_HOME_HOST } from "@/lib/site/project-home";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@actioneditor/ui";
import type { SourceKitFile } from "@/lib/source/project-kit";
import { isLocalPipelineId, LOCAL_PIPELINES_CHANGED_EVENT } from "@/lib/editor/session";
import {
  createLocalPipeline,
  deleteLocalPipeline,
  listLocalPipelines,
  type LocalPipelineRow,
  patchLocalPipeline,
} from "../services/local-pipelines";
import {
  createLocalLivestream,
  listLocalLivestreams,
  subscribeLocalLivestreams,
} from "../services/local-livestreams";
import { useUIStore } from "../stores/ui-store";
import { scrollAreaBy, useScrollEdges } from "../hooks/useScrollEdges";
import { useCondenseLevel } from "../hooks/useCondenseLevel";
import { TrainingRailItems } from "../training/TrainingRailItems";
import { CommunityRailItems } from "../community/CommunityRailItems";
import { nextLivestreamName } from "@/lib/livestream/settings";
import {
  isRailSectionId,
  openRailSection,
  parseRailSections,
  RAIL_OPEN_SECTION_EVENT,
  RAIL_OPEN_SECTION_KEY,
  type RailSectionId,
  shownRailSections,
} from "@/lib/rail/sections";
import { isBuiltinPanelHidden, visibleRailSections } from "./builtin-parts";
import { useHiddenParts } from "./use-builtin-parts";

/** The site's manifest (lib/site/manifest.ts), which says which rail sections it shows. */
const SITE_MANIFEST_PATH = "/.well-known/action-editor";

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

export interface PipelineConfig {
  id: string;
  name: string;
  generation_settings?: Record<string, unknown>;
  shared_role?: "viewer" | "editor";
  /** Saved in this browser only ("On this device"); see services/local-pipelines.ts. */
  local?: boolean;
  /**
   * The pipeline's kit as the server normalizes it. Anything that only needs to
   * *read* the pipeline's sources takes them from here.
   */
  source_kit?: { selectedFiles?: Record<string, SourceKitFile> };
}

export interface LivestreamPlaylistBadge {
  id: string;
  name: string;
}

interface PipelineSidebarProps {
  pipelines: PipelineConfig[];
  activePipelineId: string | null;
  /** True when the active pipeline's detail panel is minimized. */
  detailCollapsed?: boolean;
  onSelectPipeline: (id: string | null) => void;
  /** Re-open the detail panel for the already-selected pipeline. */
  onExpandDetail?: () => void;
  onCreatePipeline: () => void;
  /** Open a pipeline zip made by "Download a copy". */
  onImportPipeline?: (file: File) => void;
  importing?: boolean;
  creating?: boolean;
  loading?: boolean;
  livestreams?: LivestreamPlaylistBadge[];
  activeLivestreamId?: string | null;
  livestreamDetailCollapsed?: boolean;
  onSelectLivestream?: (id: string | null) => void;
  onExpandLivestreamDetail?: () => void;
  onCreateLivestream?: () => void;
  creatingLivestream?: boolean;
  livestreamsLoading?: boolean;
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

/** Pick a deterministic colour for the pipeline initial icon. */
const PALETTE = [
  "from-violet-9 to-indigo-9",
  "from-emerald-9 to-teal-9",
  "from-orange-9 to-amber-9",
  "from-rose-9 to-pink-9",
  "from-cyan-9 to-accent-9",
  "from-fuchsia-9 to-purple-9",
  "from-lime-9 to-green-9",
  "from-sky-9 to-accent-9",
];

function pipelineColor(index: number): string {
  return PALETTE[index % PALETTE.length];
}

function pipelineInitial(name: string): string {
  return (name.charAt(0) || "P").toUpperCase();
}

/** Icon column. Vertical scroll only — a horizontal scrollbar here was the
 * name chips (`left-full`, nowrap) counting as scrollable overflow. */
const RAIL_SCROLL =
  "h-full flex flex-col items-center gap-1 w-full min-w-0 overflow-x-hidden overflow-y-auto scrollbar-none py-1";

/**
 * Smallest height a list keeps before the rail itself scrolls: two avatars,
 * or one when that is all there is. Without it a short window squeezed the
 * list to a 5px sliver of the active avatar.
 */
function railListMinHeight(count: number): string {
  if (count >= 2) return "min-h-[5.25rem]";
  if (count === 1) return "min-h-[2.75rem]";
  return "min-h-0";
}

/**
 * Smallest height of an open section. Pipelines and Livestream keep room for
 * their list and the buttons under it: squeezed below that, the buttons drew
 * over the next section's name. The rail then drops its labels, and scrolls.
 * Training and Community scroll as one list, so they only need one square.
 */
const SECTION_MIN_HEIGHT: Record<RailSectionId, string> = {
  training: "min-h-[2.75rem]",
  community: "min-h-[2.75rem]",
  pipelines: "min-h-fit",
  livestream: "min-h-fit",
};

const RAIL_ARROW =
  "absolute left-1/2 -translate-x-1/2 z-10 flex items-center justify-center w-8 h-4 rounded bg-background-secondary/95 text-text-muted hover:text-text-primary shadow-sm";

/** A scrolling avatar list with arrows at whichever end has more avatars. */
function RailList({
  count,
  label,
  children,
}: {
  count: number;
  label: string;
  children: React.ReactNode;
}) {
  const t = useTranslations("toolbar.pipelineSidebar");
  const ref = useRef<HTMLDivElement | null>(null);
  const edges = useScrollEdges(ref, "y");
  // Space is shared by how many avatars each list holds, so 24 pipelines are
  // not squeezed to the same height as one livestream.
  return (
    <div
      className={`relative basis-0 w-full ${railListMinHeight(count)}`}
      style={{ flexGrow: Math.max(1, count) }}
    >
      {edges.before && (
        <button
          type="button"
          onClick={() => scrollAreaBy(ref.current, "y", -1)}
          aria-label={t("scrollUp", { label })}
          title={t("more", { label })}
          className={`${RAIL_ARROW} top-0`}
        >
          <ChevronUp size={12} />
        </button>
      )}
      <div ref={ref} className={RAIL_SCROLL}>
        {children}
      </div>
      {edges.after && (
        <button
          type="button"
          onClick={() => scrollAreaBy(ref.current, "y", 1)}
          aria-label={t("scrollDown", { label })}
          title={t("more", { label })}
          className={`${RAIL_ARROW} bottom-0`}
        >
          <ChevronDown size={12} />
        </button>
      )}
    </div>
  );
}

const RAIL_LABEL =
  "shrink-0 max-w-full text-9px font-semibold uppercase tracking-widest text-text-muted select-none leading-none [writing-mode:vertical-lr]";

/** Portaled so the label paints over the editor. An in-rail `absolute`
 * chip is clipped by this column and by the workspace `overflow-hidden`. */
const RAIL_TIP =
  "z-(--layer-sidebar) whitespace-nowrap border-0 bg-gray-12 px-2 py-1 text-10px font-medium text-gray-1 shadow-lg";

function RailTip({
  label,
  children,
}: {
  label: React.ReactNode;
  children: React.ReactElement;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="right" sideOffset={8} className={RAIL_TIP}>
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The Claude artifact cannot reach the site: community boards and streaming
 * (which needs a player window or the desktop app) open on the website.
 */
function WebsiteSquare({ label }: { label: string }) {
  return (
    <RailTip label={label}>
      <a
        href={`${PROJECT_HOME}/app`}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={label}
        className="shrink-0 w-9 h-9 rounded-lg flex items-center justify-center text-text-muted hover:text-text-primary hover:bg-background-tertiary"
      >
        <ExternalLink size={16} aria-hidden="true" />
      </a>
    </RailTip>
  );
}

const PROJECT_HOME_SITE = PROJECT_HOME_HOST.replace(/^www\./, "");

/* ------------------------------------------------------------------ */
/*  Component                                                          */
/* ------------------------------------------------------------------ */

export const PipelineSidebar: React.FC<PipelineSidebarProps> = ({
  pipelines,
  activePipelineId,
  detailCollapsed = false,
  onSelectPipeline,
  onExpandDetail,
  onCreatePipeline,
  onImportPipeline,
  importing = false,
  creating = false,
  loading = false,
  livestreams = [],
  activeLivestreamId = null,
  livestreamDetailCollapsed = false,
  onSelectLivestream,
  onExpandLivestreamDetail,
  onCreateLivestream,
  creatingLivestream = false,
  livestreamsLoading = false,
}) => {
  const t = useTranslations("toolbar.pipelineSidebar");
  const importInputRef = useRef<HTMLInputElement>(null);
  // A short rail drops its vertical section labels (~175px) before anything
  // else; each section header then shows its icon, and every button still
  // names itself in its tooltip.
  const railRef = useRef<HTMLDivElement | null>(null);
  const showLabels = useCondenseLevel(railRef, 1, "y") === 0;
  const sections = useRailSections();
  // A window too short for every section scrolls the rail, whose scrollbar is hidden.
  const railEdges = useScrollEdges(railRef, "y");
  const [openSection, setOpenSection] = useOpenRailSection(sections);

  // Something outside the rail chose a pipeline or a livestream (a restored
  // selection, "Publish" after an export, the Upcoming bar): show its section.
  useEffect(() => {
    if (activePipelineId) setOpenSection("pipelines", false);
  }, [activePipelineId, setOpenSection]);
  useEffect(() => {
    if (activeLivestreamId) setOpenSection("livestream", false);
  }, [activeLivestreamId, setOpenSection]);

  // A panel a plugin has hidden has nothing to reopen.
  const hiddenParts = useHiddenParts();
  const collapsedPipeline =
    activePipelineId && detailCollapsed && !isBuiltinPanelHidden("pipeline", hiddenParts)
      ? pipelines.find((p) => p.id === activePipelineId)
      : undefined;
  const collapsedLivestream =
    activeLivestreamId && livestreamDetailCollapsed && !isBuiltinPanelHidden("livestream", hiddenParts)
      ? livestreams.find((l) => l.id === activeLivestreamId)
      : undefined;

  const openIndex = openSection ? sections.indexOf(openSection) : -1;

  /** A section's folding header: its name written down the rail, or its icon on a short rail. */
  const header = (id: RailSectionId, index: number) => {
    const isOpen = openSection === id;
    const label = t(`sections.${id}`);
    // Folded sections point toward where they open: those under the open one
    // grow upward, those above it downward.
    const Arrow = index > openIndex && openIndex >= 0 ? ChevronUp : ChevronDown;
    const Icon = SECTION_ICONS[id];
    return (
      <RailTip label={isOpen ? t("hideSection", { label }) : t("showSection", { label })}>
        <button
          type="button"
          data-tour={`rail-section-${id}`}
          aria-expanded={isOpen}
          aria-controls={isOpen ? `rail-section-${id}` : undefined}
          aria-label={label}
          onClick={() => setOpenSection(isOpen ? null : id, true)}
          className={`shrink-0 w-9 rounded-lg flex flex-col items-center gap-1 py-1 transition-colors ${
            isOpen
              ? "text-text-primary"
              : "text-text-muted hover:text-text-primary hover:bg-background-tertiary"
          }`}
        >
          {showLabels ? (
            <span className={RAIL_LABEL}>{label}</span>
          ) : (
            <Icon size={16} aria-hidden="true" />
          )}
          {isOpen ? null : <Arrow size={12} aria-hidden="true" />}
        </button>
      </RailTip>
    );
  };

  const pipelinesBody = (
    <>
      {/* ── Pipeline Icons (scrollable middle) ─────────────────────── */}
      <RailList count={pipelines.length} label={t("lists.pipelines")}>
        {loading && (
          <div className="w-8 h-8 flex items-center justify-center">
            <div className="w-4 h-4 border-2 border-primary border-t-transparent rounded-full animate-spin" />
          </div>
        )}
        {pipelines.map((pipeline, index) => {
          const isActive = activePipelineId === pipeline.id;
          const isCollapsedActive = isActive && detailCollapsed;
          return (
            <RailTip
              key={pipeline.id}
              label={
                <>
                  {isCollapsedActive ? t("expandNamed", { name: pipeline.name }) : pipeline.name}
                  {pipeline.shared_role && (
                    <span className="ml-1 text-gray-11">
                      · {t(`roles.${pipeline.shared_role}`)}
                    </span>
                  )}
                  {pipeline.local && (
                    <span className="ml-1 text-gray-11">· {t("onThisDevice")}</span>
                  )}
                </>
              }
            >
            <button
              type="button"
              data-tour="pipeline-badge"
              aria-label={isCollapsedActive ? t("expandNamed", { name: pipeline.name }) : pipeline.name}
              aria-pressed={isActive}
              onClick={() => {
                if (isActive) {
                  // Collapsed → expand the panel (stay selected).
                  // Expanded → toggle selection off.
                  if (detailCollapsed) onExpandDetail?.();
                  else onSelectPipeline(null);
                } else {
                  onSelectPipeline(pipeline.id);
                }
              }}
              className={`
                group relative w-9 h-9 rounded-lg flex items-center justify-center
                transition-all duration-200 shrink-0
                ${
                  isActive
                    ? "ring-2 ring-primary/60 scale-105 shadow-md"
                    : "hover:scale-105 hover:shadow-sm"
                }
              `}
            >
              {/* Gradient initial circle */}
              <div
                className={`
                  w-8 h-8 rounded-lg bg-gradient-to-br ${pipelineColor(index)}
                  flex items-center justify-center text-gray-12 text-1 font-bold
                  shadow-sm transition-transform duration-200
                  ${isActive ? "shadow-lg" : "group-hover:shadow-md"}
                `}
              >
                {pipelineInitial(pipeline.name)}
              </div>

              {/* Active indicator dot */}
              {isActive && (
                <div className="absolute -left-0.5 top-1/2 -translate-y-1/2 w-1 h-4 bg-primary rounded-r-full" />
              )}

              {/* Expand arrow — shown on the selected pipeline while its panel is collapsed */}
              {isCollapsedActive && (
                <div className="absolute -right-1 top-1/2 -translate-y-1/2 w-4 h-4 rounded-full bg-primary text-primary-foreground flex items-center justify-center shadow-md ring-2 ring-background-secondary">
                  <ChevronRight size={11} strokeWidth={3} />
                </div>
              )}
            </button>
            </RailTip>
          );
        })}
        </RailList>

        {/* ── Divider ────────────────────────────────────────────────── */}
        <div className="w-6 h-px bg-border my-1 shrink-0" />

        {/* ── Add Pipeline Button (bottom) ───────────────────────────── */}
      <RailTip label={creating ? t("creating") : t("createPipeline")}>
      <button
        type="button"
        data-tour="new-pipeline-btn"
        onClick={onCreatePipeline}
        aria-label={creating ? t("creating") : t("createPipeline")}
        disabled={creating}
        className="group relative shrink-0 w-9 h-9 rounded-lg flex items-center justify-center text-text-muted hover:text-text-primary hover:bg-background-tertiary transition-all duration-200 disabled:opacity-60 disabled:cursor-not-allowed"
      >
        {creating ? <Loader2 size={18} className="animate-spin" /> : <Plus size={18} />}
      </button>
      </RailTip>
      {onImportPipeline ? (
        <>
        <RailTip label={importing ? t("opening") : t("openDownloadedZip")}>
          <button
            type="button"
            data-tour="import-pipeline-btn"
            onClick={() => importInputRef.current?.click()}
            disabled={importing}
            aria-label={t("openDownloaded")}
            className="shrink-0 w-9 h-7 rounded-lg flex items-center justify-center text-text-muted hover:text-text-primary hover:bg-background-tertiary transition-all duration-200 disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {importing ? <Loader2 size={15} className="animate-spin" /> : <Upload size={15} />}
          </button>
        </RailTip>
        <input
          ref={importInputRef}
          type="file"
          accept=".zip,application/zip"
          data-tour="import-pipeline-input"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) onImportPipeline(file);
          }}
        />
        </>
      ) : null}

    </>
  );

  const livestreamBody = (
    <>
      <RailList count={livestreams.length} label={t("lists.livestreams")}>
        {livestreamsLoading && (
          <div className="w-8 h-8 flex items-center justify-center">
            <div className="w-4 h-4 border-2 border-primary border-t-transparent rounded-full animate-spin" />
          </div>
        )}
        {livestreams.map((list, index) => {
          const isActive = activeLivestreamId === list.id;
          const isCollapsedActive = isActive && livestreamDetailCollapsed;
          return (
            <RailTip
              key={list.id}
              label={isCollapsedActive ? t("expandNamed", { name: list.name }) : list.name}
            >
            <button
              type="button"
              data-tour="livestream-badge"
              aria-label={isCollapsedActive ? t("expandNamed", { name: list.name }) : list.name}
              aria-pressed={isActive}
              onClick={() => {
                if (isActive) {
                  if (livestreamDetailCollapsed) onExpandLivestreamDetail?.();
                  else onSelectLivestream?.(null);
                } else {
                  onSelectLivestream?.(list.id);
                }
              }}
              className={`
                group relative w-9 h-9 rounded-lg flex items-center justify-center
                transition-all duration-200 shrink-0
                ${
                  isActive
                    ? "ring-2 ring-primary/60 scale-105 shadow-md"
                    : "hover:scale-105 hover:shadow-sm"
                }
              `}
            >
              <div
                className={`
                  w-8 h-8 rounded-lg bg-gradient-to-br ${pipelineColor(index + 3)}
                  flex items-center justify-center text-gray-12 text-1 font-bold
                  shadow-sm transition-transform duration-200
                  ${isActive ? "shadow-lg" : "group-hover:shadow-md"}
                `}
              >
                {pipelineInitial(list.name)}
              </div>
              {isActive && (
                <div className="absolute -left-0.5 top-1/2 -translate-y-1/2 w-1 h-4 bg-primary rounded-r-full" />
              )}
              {isCollapsedActive && (
                <div className="absolute -right-1 top-1/2 -translate-y-1/2 w-4 h-4 rounded-full bg-primary text-primary-foreground flex items-center justify-center shadow-md ring-2 ring-background-secondary">
                  <ChevronRight size={11} strokeWidth={3} />
                </div>
              )}
            </button>
            </RailTip>
          );
        })}
        </RailList>
        <div className="w-6 h-px bg-border my-1 shrink-0" />
        <RailTip
        label={
          creatingLivestream ? t("creating") : t("createLivestream")
        }
      >
      <button
        type="button"
        data-tour="new-livestream-btn"
        onClick={onCreateLivestream}
        aria-label={creatingLivestream ? t("creating") : t("createLivestream")}
        disabled={creatingLivestream || !onCreateLivestream}
        className="group relative shrink-0 w-9 h-9 rounded-lg flex items-center justify-center text-text-muted hover:text-text-primary hover:bg-background-tertiary transition-all duration-200 disabled:opacity-60 disabled:cursor-not-allowed"
      >
        {creatingLivestream ? (
          <Loader2 size={18} className="animate-spin" />
        ) : (
          <Plus size={18} />
        )}
      </button>
      </RailTip>
    </>
  );

  // One body per rail section (lib/rail/sections.ts, whose header lists what a
  // new section touches). Which sections show, and which is open, is decided
  // there and in useRailSections below; nothing here tests a section's id.
  const bodies: Partial<Record<RailSectionId, React.ReactNode>> = {
    training: (
      <TrainingRailItems
        onChoose={() => {
          // The section decides the main area: a course closes the pipeline or livestream.
          onSelectPipeline(null);
          onSelectLivestream?.(null);
        }}
      />
    ),
    community: isClaudeArtifact() ? (
      <WebsiteSquare label={t("communityOnWebsite", { site: PROJECT_HOME_SITE })} />
    ) : (
      <CommunityRailItems
        onChoose={() => {
          // A board fills the main area too: it closes the pipeline or livestream.
          onSelectPipeline(null);
          onSelectLivestream?.(null);
        }}
      />
    ),
    pipelines: pipelinesBody,
    livestream: isClaudeArtifact() ? (
      <WebsiteSquare label={t("livestreamOnWebsite", { site: PROJECT_HOME_SITE })} />
    ) : (
      livestreamBody
    ),
  };

  return (
    <TooltipProvider delayDuration={300}>
    <div
      ref={railRef}
      data-tour="pipeline-sidebar"
      className="w-12 min-w-12 max-w-12 shrink-0 bg-background-secondary border-r border-border flex flex-col items-center py-2 gap-1 h-full min-h-0 overflow-y-auto overflow-x-hidden scrollbar-none select-none"
    >
      {railEdges.before && sections.length > 0 && (
        <div className="sticky top-0 z-20 -mb-1 h-0 w-full shrink-0">
          <button
            type="button"
            onClick={() => scrollAreaBy(railRef.current, "y", -1)}
            aria-label={t("showSection", { label: t(`sections.${sections[0]}`) })}
            title={t("showSection", { label: t(`sections.${sections[0]}`) })}
            className={`${RAIL_ARROW} -top-2`}
          >
            <ChevronUp size={12} />
          </button>
        </div>
      )}
      {/* Reopen a collapsed panel. Always in view: the chevron on the active
          avatar can be scrolled away, squeezed to nothing or folded away. */}
      {(collapsedLivestream || collapsedPipeline) && (
        <RailTip
          label={
            (collapsedLivestream ?? collapsedPipeline)?.name
              ? t("showNamed", { name: (collapsedLivestream ?? collapsedPipeline)?.name ?? "" })
              : t("showPanel")
          }
        >
          <button
            type="button"
            onClick={() =>
              collapsedLivestream
                ? onExpandLivestreamDetail?.()
                : onExpandDetail?.()
            }
            aria-label={t("expandPanel")}
            className="shrink-0 w-9 h-9 rounded-lg flex items-center justify-center text-primary bg-primary/10 hover:bg-primary/20 transition-colors"
          >
            <PanelLeftOpen size={18} />
          </button>
        </RailTip>
      )}

      {sections.map((id, index) => (
        <React.Fragment key={id}>
          {index > 0 || collapsedLivestream || collapsedPipeline ? (
            <div className="w-6 h-px bg-border my-1 shrink-0" />
          ) : null}
          {header(id, index)}
          {openSection === id ? (
            <div
              id={`rail-section-${id}`}
              className={`flex flex-col items-center gap-1 w-full flex-1 ${SECTION_MIN_HEIGHT[id]}`}
            >
              {bodies[id]}
            </div>
          ) : null}
        </React.Fragment>
      ))}
      {railEdges.after && sections.length > 0 && (
        <div className="sticky bottom-0 z-20 -mt-1 h-0 w-full shrink-0">
          <button
            type="button"
            onClick={() => scrollAreaBy(railRef.current, "y", 1)}
            aria-label={t("showSection", { label: t(`sections.${sections[sections.length - 1]}`) })}
            title={t("showSection", { label: t(`sections.${sections[sections.length - 1]}`) })}
            className={`${RAIL_ARROW} -bottom-2`}
          >
            <ChevronDown size={12} />
          </button>
        </div>
      )}
    </div>
    </TooltipProvider>
  );
};

/* ------------------------------------------------------------------ */
/*  Sections: which are shown, which one is open                       */
/* ------------------------------------------------------------------ */

const SECTION_ICONS: Record<RailSectionId, React.ComponentType<{ size?: number; "aria-hidden"?: "true" }>> = {
  training: GraduationCap,
  community: MessagesSquare,
  pipelines: Workflow,
  livestream: Radio,
};

/** The site's sections (its manifest), read once per page; the default until it answers or when it cannot. */
let siteRailSections: Promise<RailSectionId[]> | null = null;

function loadSiteRailSections(): Promise<RailSectionId[]> {
  siteRailSections ??= fetch(SITE_MANIFEST_PATH)
    .then((r) => (r.ok ? r.json() : null))
    .then((m: { rail?: { sections?: unknown } } | null) =>
      shownRailSections(parseRailSections(m?.rail?.sections ?? null) ?? null),
    )
    .catch(() => shownRailSections(null));
  return siteRailSections;
}

/**
 * The sections the rail draws: the site's, less those a plugin has hidden
 * (`rail.<id>`, services/plugins/builtins.ts). The open section is worked out
 * from this list ({@link openRailSection}), so hiding the open one opens the
 * default or the first that is left, and a rail with every section hidden is
 * the bare strip (the collapsed-panel button only).
 */
function useRailSections(): RailSectionId[] {
  const site = useSiteRailSections();
  const hidden = useHiddenParts();
  return useMemo(() => visibleRailSections(site, hidden), [site, hidden]);
}

function useSiteRailSections(): RailSectionId[] {
  const [sections, setSections] = useState<RailSectionId[]>(() => shownRailSections(null));
  useEffect(() => {
    let alive = true;
    void loadSiteRailSections().then((next) => {
      if (alive) setSections(next);
    });
    return () => {
      alive = false;
    };
  }, []);
  return sections;
}

/**
 * The open section, remembered on this device. `set(id, remember)`: a
 * person's click is remembered; the rail following a selection is not. Tours
 * and helpers open a section with {@link requestRailSection}, applied before
 * the event returns so they can click inside it straight away.
 */
function useOpenRailSection(
  sections: readonly RailSectionId[],
): [RailSectionId | null, (id: RailSectionId | null, remember: boolean) => void] {
  const [chosen, setChosen] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    try {
      setChosen(window.localStorage.getItem(RAIL_OPEN_SECTION_KEY));
    } catch {
      setChosen(null);
    }
  }, []);
  const set = useCallback((id: RailSectionId | null, remember: boolean) => {
    setChosen(id ?? "");
    if (!remember) return;
    try {
      window.localStorage.setItem(RAIL_OPEN_SECTION_KEY, id ?? "");
    } catch {
      /* localStorage unavailable — non-critical */
    }
  }, []);
  useEffect(() => {
    const onOpen = (ev: Event) => {
      const detail = (ev as CustomEvent<{ section?: unknown; immediate?: boolean }>).detail;
      const section = detail?.section;
      if (!isRailSectionId(section)) return;
      if (detail?.immediate === false) setChosen(section);
      else flushSync(() => setChosen(section));
    };
    window.addEventListener(RAIL_OPEN_SECTION_EVENT, onOpen);
    return () => window.removeEventListener(RAIL_OPEN_SECTION_EVENT, onOpen);
  }, []);
  // "" is a person folding every section; undefined is nothing read yet.
  const open = chosen === "" ? null : openRailSection(chosen, sections);
  return [open, set];
}

/* ------------------------------------------------------------------ */
/*  Hook: Fetch pipeline configs from the API                          */
/* ------------------------------------------------------------------ */

export function usePipelineConfigs(): {
  pipelines: PipelineConfig[];
  loading: boolean;
  refresh: () => void;
  createPipeline: () => Promise<PipelineConfig | null>;
  updatePipelineName: (id: string, name: string) => void;
  deletePipeline: (id: string) => Promise<boolean>;
} {
  const [pipelines, setPipelines] = useState<PipelineConfig[]>([]);
  const [loading, setLoading] = useState(true);
  const guest = useUIStore((s) => s.sessionMode === "guest");
  // A guest has only the pipelines saved in this browser; an account sees
  // those too, under "On this device".
  const localOnly = guest;

  const refresh = useCallback(() => {
    const localRows = listLocalPipelines()
      .then((rows) => rows.map(localPipelineConfig))
      .catch(() => [] as PipelineConfig[]);
    if (localOnly) {
      void localRows.then((rows) => {
        setPipelines(rows);
        setLoading(false);
      });
      return;
    }
    setLoading(true);
    fetch("/api/pipeline-configs", { credentials: "include" })
      .then((r) => r.json())
      .then(async (data) => {
        const configs: PipelineConfig[] = (data.configs ?? []).map(
          (c: {
            id: string;
            name: string;
            generation_settings?: Record<string, unknown>;
            shared_role?: string;
            source_kit?: { selectedFiles?: Record<string, SourceKitFile> };
          }) => ({
            id: c.id,
            name: c.name,
            generation_settings: c.generation_settings,
            shared_role: c.shared_role as "viewer" | "editor" | undefined,
            source_kit: c.source_kit,
          }),
        );
        setPipelines([...(await localRows), ...configs]);
      })
      .catch((err) => {
        console.warn("[PipelineSidebar] Failed to load pipeline configs:", err);
      })
      .finally(() => setLoading(false));
  }, [localOnly]);

  const createPipeline = useCallback(async (): Promise<PipelineConfig | null> => {
    if (localOnly) {
      const row = await createLocalPipeline();
      const newPipeline = localPipelineConfig(row);
      setPipelines((prev) => [...prev, newPipeline]);
      return newPipeline;
    }
    try {
      const res = await fetch("/api/pipeline-configs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ name: "New Pipeline" }),
      });
      if (!res.ok) return null;
      const { config } = await res.json();
      const newPipeline: PipelineConfig = {
        id: config.id,
        name: config.name,
        generation_settings: config.generation_settings,
        shared_role: config.shared_role as "viewer" | "editor" | undefined,
      };
      setPipelines((prev) => [...prev, newPipeline]);
      return newPipeline;
    } catch (err) {
      console.warn("[PipelineSidebar] Failed to create pipeline:", err);
      return null;
    }
  }, [localOnly]);

  const updatePipelineName = useCallback((id: string, name: string) => {
    setPipelines((prev) =>
      prev.map((p) => (p.id === id ? { ...p, name } : p)),
    );
    if (isLocalPipelineId(id)) void patchLocalPipeline(id, { name });
  }, []);

  const deletePipeline = useCallback(async (id: string): Promise<boolean> => {
    // Optimistically remove; restore via refresh on failure.
    const snapshot = pipelines;
    setPipelines((prev) => prev.filter((p) => p.id !== id));
    if (isLocalPipelineId(id)) {
      await deleteLocalPipeline(id);
      return true;
    }
    try {
      const res = await fetch(
        `/api/pipeline-configs?id=${encodeURIComponent(id)}`,
        { method: "DELETE", credentials: "include" },
      );
      if (!res.ok) {
        setPipelines(snapshot);
        return false;
      }
      return true;
    } catch (err) {
      console.warn("[PipelineSidebar] Failed to delete pipeline:", err);
      setPipelines(snapshot);
      return false;
    }
  }, [pipelines]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // A local pipeline copied to the account, or made elsewhere in this tab.
  useEffect(() => {
    window.addEventListener(LOCAL_PIPELINES_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(LOCAL_PIPELINES_CHANGED_EVENT, refresh);
  }, [refresh]);

  return { pipelines, loading, refresh, createPipeline, updatePipelineName, deletePipeline };
}

function localPipelineConfig(row: LocalPipelineRow): PipelineConfig {
  return {
    id: row.id,
    name: row.name,
    generation_settings: row.generation_settings,
    local: true,
  };
}

export function useLivestreamPlaylists(): {
  livestreams: LivestreamPlaylistBadge[];
  loading: boolean;
  refresh: () => void;
  createLivestream: () => Promise<LivestreamPlaylistBadge | null>;
} {
  const [livestreams, setLivestreams] = useState<LivestreamPlaylistBadge[]>([]);
  const [loading, setLoading] = useState(true);
  const guest = useUIStore((s) => s.sessionMode === "guest");
  // A guest keeps its playlists in this browser, and plays them from the
  // player window (/guest/live).
  const localOnly = guest;

  const refresh = useCallback(() => {
    if (localOnly) {
      void listLocalLivestreams()
        .then((rows) => setLivestreams(rows.map((r) => ({ id: r.id, name: r.name }))))
        .catch(() => undefined)
        .finally(() => setLoading(false));
      return;
    }
    setLoading(true);
    fetch("/api/livestream-playlists", { credentials: "include" })
      .then((r) => r.json())
      .then((data) => {
        const lists: LivestreamPlaylistBadge[] = (data.playlists ?? []).map(
          (p: { id: string; name: string }) => ({ id: p.id, name: p.name }),
        );
        setLivestreams(lists);
      })
      .catch((err) => {
        console.warn("[PipelineSidebar] Failed to load livestream playlists:", err);
      })
      .finally(() => setLoading(false));
  }, [localOnly]);

  const createLivestream = useCallback(async (): Promise<LivestreamPlaylistBadge | null> => {
    if (localOnly) {
      const row = await createLocalLivestream();
      if (!row) return null;
      const created = { id: row.id, name: row.name };
      setLivestreams((prev) => (prev.some((l) => l.id === created.id) ? prev : [...prev, created]));
      return created;
    }
    try {
      const res = await fetch("/api/livestream-playlists", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          name: nextLivestreamName(livestreams.map((l) => l.name)),
        }),
      });
      if (!res.ok) return null;
      const { playlist } = await res.json();
      const created = { id: playlist.id as string, name: playlist.name as string };
      setLivestreams((prev) => [...prev, created]);
      return created;
    } catch (err) {
      console.warn("[PipelineSidebar] Failed to create livestream:", err);
      return null;
    }
  }, [livestreams, localOnly]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // A local playlist renamed or deleted in the drawer, or changed in another window.
  useEffect(() => {
    if (!localOnly) return;
    return subscribeLocalLivestreams(() => refresh());
  }, [localOnly, refresh]);

  return { livestreams, loading, refresh, createLivestream };
}

export default PipelineSidebar;
