import { platformInfo } from "@/lib/posting/platforms";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslations } from "use-intl";
import {
  Check,
  Film,
  Type,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  ListVideo,
  Sparkles,
} from "lucide-react";
import { queueQcPassed, queueQcSummary } from "@/lib/pipeline/queue-qc";
import { fetchSocialAccounts, type ReviewQueueItem } from "@/lib/clip/review-actions";
import type { SocialAccount } from "@/app/(workspace)/workspace/media/components/review-card";
import { useOwnKeyChoice } from "@/lib/hooks/useOwnKeyChoice";
import { BrowserLLMEngine, type LLMStatus } from "@/lib/llm/engine";
import { socialMetaHasCopy } from "@/lib/pipeline/agent/harvest";
import { withAiCopy } from "@/lib/posting/copy";
import { postKindOf } from "@/lib/posting/post-kind";
import { chooseCopyGrounding } from "@/lib/social/copy-text";
import type { GenerateSocialMetaOptions } from "@/lib/social/meta-llm";
import { ContentWritingModelPicker } from "./ContentWritingModelPicker";
import { useEditorPipelineScope } from "./useEditorPipelineScope";
import { RunLater, scheduleToolCallLater } from "./RunLater";
import { useUIStore } from "../stores/ui-store";

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

/** All platforms mentioned by a queue row (generated copy + suggested target). */
function itemPlatforms(item: ReviewQueueItem): string[] {
  const set = new Set<string>();
  const meta = (item.social_meta || {}) as {
    platforms?: Array<{ platform?: string }>;
  };
  for (const p of meta.platforms ?? []) {
    if (p?.platform) set.add(p.platform);
  }
  const suggested = item.suggested_platform;
  if (suggested && suggested !== "all") set.add(suggested);
  return Array.from(set);
}

const PLATFORM_LABEL: Record<string, string> = {
  facebook: "Facebook",
  instagram: "Instagram",
  youtube: "YouTube",
  tiktok: "TikTok",
  linkedin: "LinkedIn",
  pinterest: "Pinterest",
  google_business: "Google Business",
};

function platformLabel(p: string): string {
  return PLATFORM_LABEL[p] ?? platformInfo(p).label;
}

function ratioToAspect(item: ReviewQueueItem): string {
  const r = (item.social_meta as { reframe_ratio?: string } | undefined)?.reframe_ratio;
  if (r && r.includes(":")) {
    const [w, h] = r.split(":").map((n) => parseInt(n, 10));
    if (w > 0 && h > 0) return `${w}/${h}`;
  }
  return "9/16";
}

function itemTitle(
  item: ReviewQueueItem,
  fallback: (start: number, end: number) => string,
): string {
  const meta = (item.social_meta || {}) as { platforms?: Array<{ title?: string }> };
  return (
    meta.platforms?.[0]?.title ||
    item.clip_title ||
    fallback(Math.round(item.start_sec), Math.round(item.end_sec))
  );
}

export type CopyFilter = "all" | "missing" | "ready";

export interface ReviewSocialCopyConfig {
  pipelineId: string;
  aiSettings: NonNullable<GenerateSocialMetaOptions["aiSettings"]>;
  requiredTextRules: NonNullable<GenerateSocialMetaOptions["requiredTextRules"]>;
  targetPlatforms: string[];
}

/* ------------------------------------------------------------------ */
/*  Component                                                          */
/* ------------------------------------------------------------------ */

interface ReviewQueueRailProps {
  /**
   * `rail` is the standalone strip between the pipeline drawer and Assets.
   * `embedded` fills the parent (the pipeline Publish tab) and hides collapse.
   */
  variant?: "rail" | "embedded";
  /** Currently-open review item id, for highlighting. */
  activeId?: string | null;
  /** Called when a clip is clicked — opens it in the review view. */
  onSelect: (item: ReviewQueueItem) => void;
  /**
   * Fallback pipeline scope (e.g. the pipeline selected in the sidebar). The
   * rail primarily auto-scopes to the open template's pipeline; this is only
   * used when the template can't be resolved to one.
   */
  pipelineId?: string | null;
  /**
   * Use `pipelineId` even when the open template belongs to a different
   * pipeline. The mobile Review Queue menu does this for the selected pipeline.
   */
  preferSelected?: boolean;
  /** Bump to force a re-fetch (e.g. after an approve/reject closes the view). */
  reloadToken?: number;
  /**
   * When set, the embedded Publish list can load the writing model and generate
   * social copy for selected clips. Missing this keeps the standalone rail as a
   * picker-only list.
   */
  socialCopy?: ReviewSocialCopyConfig | null;
  /** Hint that Auto posting will take clips after copy + QC. */
  autoPostingEnabled?: boolean;
  /** Called after social copy is saved so sibling state can refresh. */
  onCopyGenerated?: () => void;
  /**
   * When true, model picker / Load / Generate are not inlined in this list.
   * They render into `socialCopyHost` when that node is mounted (Publish AI
   * Settings panel).
   */
  extractSocialCopy?: boolean;
  socialCopyHost?: HTMLElement | null;
  /** Hide the "To review" title row (parent accordion already has one). */
  hideTitle?: boolean;
  onLlmStatusChange?: (status: LLMStatus) => void;
  onGeneratingChange?: (generating: boolean) => void;
  onQueueCountChange?: (count: number) => void;
}

/**
 * A vertical, scrollable list of clips awaiting review (status "reviewing").
 * Embedded in the pipeline Publish tab (or rendered as a standalone rail).
 * Each entry shows a video thumbnail + title; clicking one opens it in the
 * review canvas. Filters at the top narrow the list by account, platform, and
 * whether social copy exists. On Publish, Load model / Generate writes titles
 * and descriptions; Auto posting then takes ready clips on its own schedule.
 */
export const ReviewQueueRail: React.FC<ReviewQueueRailProps> = ({
  variant = "rail",
  activeId,
  onSelect,
  pipelineId,
  preferSelected = false,
  reloadToken = 0,
  socialCopy = null,
  autoPostingEnabled: _autoPostingEnabled = false,
  onCopyGenerated,
  extractSocialCopy = false,
  socialCopyHost = null,
  hideTitle = false,
  onLlmStatusChange,
  onGeneratingChange,
  onQueueCountChange,
}) => {
  const {
    pipelineId: effectivePipelineId,
    resolving,
  } = useEditorPipelineScope(pipelineId, { preferSelected });
  const t = useTranslations("pipelinePublish.reviewQueue");
  const clipFallback = (start: number, end: number) => t("clipRange", { start, end });
  // A guest has no review queue on the server.
  const signedIn = !useUIStore((s) => s.sessionMode === "guest");
  const [items, setItems] = useState<ReviewQueueItem[]>([]);
  const [accounts, setAccounts] = useState<SocialAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [collapsed, setCollapsed] = useState(false);
  const [accountFilter, setAccountFilter] = useState<string>("all");
  const [platformFilter, setPlatformFilter] = useState<string>("all");
  const [copyFilter, setCopyFilter] = useState<CopyFilter>("all");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [llmStatus, setLlmStatus] = useState<LLMStatus>("unloaded");
  // The account's own AI key writes the copy: there is no model to load here.
  const writesWithOwnKey = useOwnKeyChoice("contentWriting") !== null;
  const [loadPct, setLoadPct] = useState(0);
  const [loadMsg, setLoadMsg] = useState("");
  const [generating, setGenerating] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(
    null,
  );
  const [statusById, setStatusById] = useState<Record<string, string>>({});

  // Load the reviewing queue for the effective pipeline (polled + on reload).
  useEffect(() => {
    if (!signedIn || !effectivePipelineId) return;
    let cancelled = false;

    const load = async () => {
      try {
        const params = new URLSearchParams({
          status: "reviewing",
          limit: "200",
          pipelineId: effectivePipelineId,
        });
        const res = await fetch(`/api/pipeline-queue?${params.toString()}`, {
          credentials: "include",
        });
        if (!res.ok) return;
        const { items: rows } = (await res.json()) as { items?: ReviewQueueItem[] };
        if (!cancelled) setItems(rows ?? []);
      } catch (err) {
        console.warn("[ReviewQueueRail] Failed to load review queue:", err);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    setLoading(true);
    load();
    const interval = setInterval(load, 30000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [signedIn, effectivePipelineId, reloadToken]);

  // Load connected accounts for the filter (scoped to the effective pipeline).
  useEffect(() => {
    if (!effectivePipelineId) return;
    let cancelled = false;
    (async () => {
      const list = await fetchSocialAccounts(effectivePipelineId);
      if (!cancelled) setAccounts(list);
    })();
    return () => {
      cancelled = true;
    };
  }, [effectivePipelineId]);

  const socialCopyEnabled = !!socialCopy;
  useEffect(() => {
    if (!socialCopyEnabled) return;
    const engine = BrowserLLMEngine.getInstance();
    setLlmStatus(engine.status);
    return engine.subscribe(setLlmStatus);
  }, [socialCopyEnabled]);

  useEffect(() => {
    onLlmStatusChange?.(llmStatus);
  }, [llmStatus, onLlmStatusChange]);

  useEffect(() => {
    onGeneratingChange?.(generating);
  }, [generating, onGeneratingChange]);

  useEffect(() => {
    onQueueCountChange?.(items.length);
  }, [items.length, onQueueCountChange]);

  useEffect(() => {
    setSelectedIds((prev) => {
      const ids = new Set(items.map((it) => it.id));
      const next = new Set<string>();
      for (const id of prev) if (ids.has(id)) next.add(id);
      return next.size === prev.size ? prev : next;
    });
  }, [items]);

  // Platforms present across the current items (for the platform filter).
  const availablePlatforms = useMemo(() => {
    const set = new Set<string>();
    for (const it of items) for (const p of itemPlatforms(it)) set.add(p);
    return Array.from(set).sort();
  }, [items]);

  const selectedAccount = accounts.find((a) => a.id === accountFilter);

  const filtered = useMemo(() => {
    return items.filter((it) => {
      const platforms = itemPlatforms(it);
      const hasCopy = socialMetaHasCopy(it.social_meta);

      if (copyFilter === "missing" && hasCopy) return false;
      if (copyFilter === "ready" && !hasCopy) return false;

      if (platformFilter !== "all" && !platforms.includes(platformFilter)) {
        return false;
      }

      if (accountFilter !== "all") {
        const byId = (it.selected_account_ids ?? []).includes(accountFilter);
        const byPlatform = selectedAccount
          ? platforms.includes(selectedAccount.platform)
          : false;
        if (!byId && !byPlatform) return false;
      }

      return true;
    });
  }, [items, platformFilter, accountFilter, selectedAccount, copyFilter]);

  const missingCount = useMemo(
    () => items.filter((it) => !socialMetaHasCopy(it.social_meta)).length,
    [items],
  );

  /** Checked clips, else visible clips without copy, else every visible clip. */
  const generateTargets = useMemo(() => {
    const selected = items.filter((it) => selectedIds.has(it.id));
    if (selected.length > 0) return selected;
    const missing = filtered.filter((it) => !socialMetaHasCopy(it.social_meta));
    if (missing.length > 0) return missing;
    return filtered;
  }, [items, selectedIds, filtered]);

  const allFilteredSelected =
    filtered.length > 0 && filtered.every((it) => selectedIds.has(it.id));

  const toggleSelected = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAllFiltered = () => {
    setSelectedIds((prev) => {
      if (allFilteredSelected) {
        const next = new Set(prev);
        for (const it of filtered) next.delete(it.id);
        return next;
      }
      const next = new Set(prev);
      for (const it of filtered) next.add(it.id);
      return next;
    });
  };

  const loadModel = async () => {
    const engine = BrowserLLMEngine.getInstance();
    if (engine.status === "ready" || engine.status === "loading") return;
    setLoadPct(0);
    setLoadMsg("");
    try {
      // Through the shared session so the ledger counts it and the Director,
      // when it uses the same model, does not load a second copy.
      const { acquireLlm } = await import("@/lib/browser-ai/llm-session");
      const lease = await acquireLlm({
        task: "contentWriting",
        reason: "review queue warm-up",
        priority: "background",
        onProgress: (pct, msg) => {
          setLoadPct(Math.round(pct * 100));
          if (msg) setLoadMsg(msg);
        },
      });
      lease.release();
    } catch (err) {
      console.warn("[ReviewQueueRail] model load failed:", err);
    }
  };

  const runGeneration = async () => {
    if (!socialCopy || generating) return;
    const targets = generateTargets;
    if (targets.length === 0) return;
    setGenerating(true);
    setProgress({ done: 0, total: targets.length });
    setStatusById({});
    // One lease for the whole run, so the model is not swapped between clips.
    let runLease: { release(): void } | null = null;
    try {
      const { acquireLlm } = await import("@/lib/browser-ai/llm-session");
      runLease = await acquireLlm({
        task: "contentWriting",
        reason: "review queue social copy",
        onProgress: (pct, msg) => {
          setLoadPct(Math.round(pct * 100));
          if (msg) setLoadMsg(msg);
        },
      });
      const { generateSocialWhereItFits } = await import("@/lib/social/meta-client");
      const { fetchSocialCopyHintsForPipeline } = await import(
        "@/lib/pipeline/agent/social-copy-hints-client"
      );
      const copyHints = await fetchSocialCopyHintsForPipeline(
        socialCopy.pipelineId,
      );
      const agentCta =
        copyHints.cta.source !== "default" || copyHints.cta.url
          ? {
              line: copyHints.cta.line,
              url: copyHints.cta.url,
              source: copyHints.cta.source,
            }
          : undefined;
      let done = 0;
      for (const clip of targets) {
        const meta = (clip.social_meta ?? {}) as Record<string, unknown>;
        const grounding = chooseCopyGrounding({
          clipTranscript: typeof meta.transcript === "string" ? meta.transcript : "",
          ideaTitle: clip.clip_title,
          ideaSummary: clip.clip_reason,
        });
        const durationSec = Math.max(
          0,
          (Number(clip.end_sec) || 0) - (Number(clip.start_sec) || 0),
        );
        setStatusById((p) => ({ ...p, [clip.id]: t("status.starting") }));
        try {
          const { formatBrandGuideForCopy } = await import("@/lib/pipeline/brand-guide");
          const { usePipelineBrandGuideStore } = await import(
            "../stores/pipeline-brand-guide-store"
          );
          if (grounding.basis === "none") throw new Error(grounding.note);
          const generated = await generateSocialWhereItFits({
            transcript: grounding.text,
            grounding,
            durationSec,
            clipTitle: clip.clip_title || undefined,
            sourceName: clip.source_video_name || undefined,
            aiSettings: socialCopy.aiSettings,
            requiredTextRules: socialCopy.requiredTextRules,
            agentCta,
            brandCopy:
              formatBrandGuideForCopy(
                usePipelineBrandGuideStore.getState().effective,
              ) || undefined,
            targetPlatforms: socialCopy.targetPlatforms.length
              ? socialCopy.targetPlatforms
              : undefined,
            onPlatformComplete: (platform) =>
              setStatusById((p) => ({
                ...p,
                [clip.id]: t("status.generatedPlatform", { platform: platformLabel(platform) }),
              })),
          });
          const mergedSocialMeta = withAiCopy(meta, generated as unknown as Record<string, unknown>, {
            platforms: socialCopy.targetPlatforms,
            clipTitle: clip.clip_title,
          });
          const res = await fetch("/api/pipeline-queue", {
            method: "PATCH",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: clip.id, socialMeta: mergedSocialMeta }),
          });
          if (!res.ok) throw new Error(t("saveFailed", { status: res.status }));
          setStatusById((p) => ({ ...p, [clip.id]: t("status.done") }));
          setItems((prev) =>
            prev.map((c) =>
              c.id === clip.id ? { ...c, social_meta: mergedSocialMeta } : c,
            ),
          );
        } catch (e) {
          setStatusById((p) => ({
            ...p,
            [clip.id]: t("status.error", { message: e instanceof Error ? e.message : String(e) }),
          }));
        } finally {
          done++;
          setProgress({ done, total: targets.length });
        }
      }
      onCopyGenerated?.();
    } finally {
      runLease?.release();
      setGenerating(false);
    }
  };

  const handleSelect = useCallback(
    (item: ReviewQueueItem) => {
      onSelect(item);
    },
    [onSelect],
  );

  const embedded = variant === "embedded";
  const showSocial = embedded && !!socialCopy;

  const socialToolbar = showSocial ? (
    <div
      data-tour="pipeline-generate-social-posts"
      className="px-2 pb-1.5 space-y-1.5"
    >
      {llmStatus === "loading" && (
        <div className="h-1 bg-border rounded-full overflow-hidden">
          <div
            className="h-full bg-primary rounded-full transition-all duration-300"
            style={{ width: `${loadPct}%` }}
          />
        </div>
      )}
      {loadMsg && llmStatus === "loading" && (
        <p className="text-9px text-text-muted truncate">{loadMsg}</p>
      )}
      <ContentWritingModelPicker disabled={generating || llmStatus === "loading"} />
      <div className="flex gap-1">
        {llmStatus !== "ready" && !writesWithOwnKey && (
          <button
            type="button"
            disabled={llmStatus === "loading"}
            onClick={() => void loadModel()}
            className="flex-1 text-10px py-1 rounded border border-primary/40 bg-primary/10 text-primary hover:bg-primary/20 transition-colors disabled:opacity-60"
          >
            {llmStatus === "loading" ? t("loading") : t("loadModel")}
          </button>
        )}
        <button
          type="button"
          onClick={() => void runGeneration()}
          disabled={generating || generateTargets.length === 0}
          title={
            selectedIds.size === 0
              ? t("generateTitleMissing", { count: generateTargets.length })
              : t("generateTitleChecked", { count: generateTargets.length })
          }
          className="flex-1 flex items-center justify-center gap-1 py-1 rounded-md bg-primary text-primary-foreground text-10px font-semibold hover:bg-primary/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {generating ? (
            <>
              <Loader2 size={11} className="animate-spin" />
              {progress ? `${progress.done}/${progress.total}` : "…"}
            </>
          ) : (
            <>
              <Sparkles size={11} />
              {generateTargets.length > 0
                ? t("generateCount", { count: generateTargets.length })
                : t("generate")}
            </>
          )}
        </button>
      </div>
      {/* Run later: the server writes and saves each clip's copy at that time (generate_social_meta). */}
      <RunLater
        className="text-10px"
        disabled={generating || generateTargets.length === 0}
        label={generateTargets.length > 1 ? t("writeLaterCount", { count: generateTargets.length }) : t("writeLater")}
        tool="generate_social_meta"
        schedule={async (at, runOn) => {
          const platforms = socialCopy?.targetPlatforms?.length ? socialCopy.targetPlatforms : undefined;
          for (const clip of generateTargets) {
            await scheduleToolCallLater(
              "generate_social_meta",
              { queueItemId: clip.id, ...(platforms ? { platforms } : {}) },
              at,
              runOn,
            );
          }
          return t("writeLaterScheduled", { count: generateTargets.length });
        }}
      />
    </div>
  ) : null;

  const socialToolbarNode =
    extractSocialCopy && socialCopyHost && socialToolbar
      ? createPortal(socialToolbar, socialCopyHost)
      : extractSocialCopy
        ? null
        : socialToolbar;

  if (!signedIn) return null;
  // Wait until we know the template's pipeline before deciding to show/hide,
  // so the rail doesn't flash in before disappearing.
  if (resolving) {
    if (!embedded) return null;
  }
  // No pipeline (e.g. single-video generation mode) → no clip rail.
  if (!effectivePipelineId && !embedded) return null;

  const statusLabel =
    llmStatus === "ready"
      ? `● ${t("llm.ready")}`
      : llmStatus === "loading"
        ? `◔ ${t("llm.loading")}`
        : llmStatus === "error"
          ? `✕ ${t("llm.error")}`
          : `○ ${t("llm.notLoaded")}`;
  const statusCls =
    llmStatus === "ready"
      ? "text-primary bg-primary/10"
      : llmStatus === "loading"
        ? "text-accent-11 bg-accent-9/10"
        : llmStatus === "error"
          ? "text-red-11 bg-red-9/10"
          : "text-text-muted bg-background-secondary";

  /* ── Collapsed: a thin rail with an expand affordance + count ── */
  if (!embedded && collapsed) {
    return (
      <div
        data-tour="review-rail"
        className="shrink-0 w-10 flex flex-col items-center border-r border-border bg-background-secondary py-2 gap-2"
      >
        <button
          type="button"
          title={t("show")}
          onClick={() => setCollapsed(false)}
          className="flex items-center justify-center w-8 h-8 rounded-md text-text-secondary hover:text-text-primary hover:bg-background-tertiary transition-colors"
        >
          <PanelLeftOpen size={16} />
        </button>
        <div className="relative">
          <ListVideo size={16} className="text-text-muted" />
          {items.length > 0 && (
            <span className="absolute -top-1.5 -right-2 min-w-[15px] h-[15px] px-1 rounded-full bg-primary text-9px font-semibold text-primary-foreground flex items-center justify-center">
              {items.length}
            </span>
          )}
        </div>
        <span
          className="text-9px font-semibold uppercase tracking-widest text-text-muted select-none"
          style={{ writingMode: "vertical-lr" }}
        >
          {t("title")}
        </span>
      </div>
    );
  }

  return (
    <div
      data-tour="review-rail"
      className={
        embedded
          ? "flex-1 min-h-0 h-full flex flex-col overflow-hidden bg-background-secondary"
          : "shrink-0 w-56 flex flex-col border-r border-border bg-background-secondary overflow-hidden"
      }
    >
      {socialToolbarNode}
      {/* Header + compact social / filter toolbar */}
      <div className="shrink-0 border-b border-border">
        {!hideTitle && (
          <div className="flex items-center gap-1.5 px-2 py-1.5">
            <span className="flex items-center gap-1 text-11px font-semibold uppercase tracking-wider text-text-secondary min-w-0">
              <ListVideo size={13} className="shrink-0" />
              <span className="truncate">{t("title")}</span>
              {items.length > 0 && (
                <span className="text-text-muted normal-case tracking-normal">
                  ({items.length})
                </span>
              )}
            </span>
            {showSocial && !extractSocialCopy && (
              <span className={`ml-auto text-9px px-1 py-0.5 rounded font-medium shrink-0 ${statusCls}`}>
                {statusLabel}
              </span>
            )}
            {!embedded && (
              <button
                type="button"
                title={t("hide")}
                onClick={() => setCollapsed(true)}
                className="ml-auto flex items-center justify-center w-6 h-6 rounded-md text-text-muted hover:text-text-primary hover:bg-background-tertiary transition-colors"
              >
                <PanelLeftClose size={14} />
              </button>
            )}
          </div>
        )}
        <div className={`flex items-center gap-1 px-2 ${hideTitle ? "py-1.5" : "pb-1.5"}`}>
          <select
            value={copyFilter}
            onChange={(e) => setCopyFilter(e.target.value as CopyFilter)}
            className="min-w-0 flex-1 text-10px rounded bg-background-tertiary border border-border text-text-primary px-1 py-0.5 focus:outline-none focus:ring-1 focus:ring-primary/50"
          >
            <option value="all">{t("filter.allClips")}</option>
            <option value="missing">
              {missingCount > 0 ? t("filter.noCopyCount", { count: missingCount }) : t("filter.noCopy")}
            </option>
            <option value="ready">{t("filter.hasCopy")}</option>
          </select>
          <select
            value={accountFilter}
            onChange={(e) => setAccountFilter(e.target.value)}
            className="min-w-0 flex-1 text-10px rounded bg-background-tertiary border border-border text-text-primary px-1 py-0.5 focus:outline-none focus:ring-1 focus:ring-primary/50"
          >
            <option value="all">{t("filter.accounts")}</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
          <select
            value={platformFilter}
            onChange={(e) => setPlatformFilter(e.target.value)}
            className="min-w-0 flex-1 text-10px rounded bg-background-tertiary border border-border text-text-primary px-1 py-0.5 focus:outline-none focus:ring-1 focus:ring-primary/50"
          >
            <option value="all">{t("filter.platforms")}</option>
            {availablePlatforms.map((p) => (
              <option key={p} value={p}>
                {platformLabel(p)}
              </option>
            ))}
          </select>
          {showSocial && filtered.length > 0 && (
            <button
              type="button"
              onClick={toggleAllFiltered}
              disabled={generating}
              title={t("selectAll")}
              className={`w-5 h-5 rounded border flex items-center justify-center shrink-0 disabled:opacity-50 ${
                allFilteredSelected
                  ? "bg-primary border-primary"
                  : "border-border bg-background-tertiary"
              }`}
            >
              {allFilteredSelected && <Check size={10} className="text-gray-12" />}
            </button>
          )}
        </div>
      </div>

      {/* List */}
      <div className="flex-1 min-h-0 overflow-y-auto py-1.5">
        {loading && items.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-8 text-1 text-text-muted">
            <Loader2 size={14} className="animate-spin" /> {t("loading")}
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex flex-col items-center gap-1.5 py-10 px-4 text-center">
            <Film size={20} className="text-text-muted opacity-60" />
            <span className="text-1 text-text-muted">
              {items.length === 0 ? t("empty") : t("noMatches")}
            </span>
          </div>
        ) : (
          <ul className="flex flex-col gap-1 px-2">
            {filtered.map((item) => {
              const isActive = item.id === activeId;
              const platforms = itemPlatforms(item);
              const url = item.trimmed_video_url || item.source_video_url || "";
              const hasCopy = socialMetaHasCopy(item.social_meta);
              const selected = selectedIds.has(item.id);
              const status = statusById[item.id];
              const qc = queueQcSummary(item.qc);
              return (
                <li key={item.id}>
                  <div
                    className={`
                      w-full flex items-center gap-2 p-1.5 rounded-lg text-left transition-colors
                      ${
                        isActive
                          ? "bg-primary/15 ring-1 ring-primary/40"
                          : selected
                            ? "bg-primary/5"
                            : "hover:bg-background-tertiary"
                      }
                    `}
                  >
                    {showSocial && (
                      <button
                        type="button"
                        disabled={generating}
                        onClick={() => toggleSelected(item.id)}
                        className={`w-3.5 h-3.5 rounded border flex items-center justify-center shrink-0 disabled:opacity-50 ${
                          selected
                            ? "bg-primary border-primary"
                            : "border-border bg-background-tertiary"
                        }`}
                        aria-label={selected ? t("deselectClip") : t("selectClip")}
                      >
                        {selected && <Check size={10} className="text-gray-12" />}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleSelect(item)}
                      title={itemTitle(item, clipFallback)}
                      className="min-w-0 flex-1 flex items-center gap-2.5"
                    >
                      <div
                        className="shrink-0 w-11 overflow-hidden rounded-md bg-black flex items-center justify-center"
                        style={{ aspectRatio: ratioToAspect(item) }}
                      >
                        {postKindOf(item) === "text" ? (
                          <Type size={14} className="text-text-muted" aria-label={t("textPost")} />
                        ) : url && postKindOf(item) === "image" ? (
                          // biome-ignore lint/performance/noImgElement: a user's posted image, any host
                          <img src={url} alt="" className="w-full h-full object-cover" />
                        ) : url ? (
                          <video
                            src={`${url}#t=0.1`}
                            muted
                            playsInline
                            preload="metadata"
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <Film size={14} className="text-text-muted" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1 flex flex-col gap-0.5">
                        <span
                          className={`text-1 font-medium leading-tight line-clamp-2 ${
                            isActive ? "text-primary" : "text-text-primary"
                          }`}
                        >
                          {itemTitle(item, clipFallback)}
                        </span>
                        {qc ? (
                          <span
                            className={`text-9px truncate ${queueQcPassed(item.qc) ? "text-primary" : "text-red-11"}`}
                            title={qc}
                          >
                            {qc}
                          </span>
                        ) : null}
                        <span className="text-9px text-text-muted truncate">
                          {status
                            ? status
                            : hasCopy
                              ? platforms.length > 0
                                ? platforms.slice(0, 3).map(platformLabel).join(" ")
                                : t("copyGenerated")
                              : t("noCopyYet")}
                        </span>
                      </div>
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
};

export default ReviewQueueRail;
