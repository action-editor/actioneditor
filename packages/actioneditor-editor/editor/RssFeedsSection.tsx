"use client";

import {
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  Film,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Rss,
  Trash2,
} from "lucide-react";
import { askConfirm } from "@/lib/editor/web-confirm";
import React, { useCallback, useEffect, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { selectedFileLookupKey } from "@/lib/pipeline/selected-files";
import { isLocalPipelineId } from "@/lib/editor/session";
import { DEFAULT_FEED_MAX_MB, FEED_MAX_MB_CHOICES, NO_FEED_LIMIT, RSS_PROVIDER, rssSourceId } from "@/lib/rss/types";
import { checkDueFeedsOnThisComputer, sourcesFetch } from "../services/local-web-sources";
import type { SourceFileRef } from "../services/source-timeline-add";
import type { SelectedFile } from "./PipelineSourcesTab";
import { SourceAddToTimelineButton, sourceRowDragProps } from "./SourceAddToTimelineButton";
import { peekShowSource, sameSourceHost } from "./show-source";
import { SourceErrorText } from "./SourceErrorText";
import { EditorModalPortal } from "./editor-modal-portal";

export interface RssFeedSummary {
  id: string;
  url: string;
  title: string | null;
  timezone: string;
  cadence: string;
  timeSlots: string[];
  activeDays: number[];
  monthDay: number | null;
  historyLimit: number;
  /** Largest feed document read, in MB. */
  maxFeedMb?: number;
  paused: boolean;
  lastCheckedAt: string | null;
  nextDueAt: string | null;
  lastFetchVia: "browser" | "server" | null;
  lastError: string | null;
  pendingCount: number;
  itemCount: number;
}

export interface RssFeedItem {
  id: string;
  title: string | null;
  itemUrl: string | null;
  publishedAt: string | null;
  status: string;
  skipReason: string | null;
  hostedUrl: string | null;
  enclosureType: string | null;
  hasText: boolean;
  bodyPreview: string;
  /** A pipeline kept in this browser, inside the desktop app: the "This computer" file the media was saved as. */
  localFileId?: string | null;
  /** Why the desktop app could not save the media. */
  mediaCopyError?: string | null;
}

/** Sunday first; labels are pipelineSources.rssFeeds.days.d0…d6. */
const DAYS = ["d0", "d1", "d2", "d3", "d4", "d5", "d6"] as const;

/**
 * The largest feed document this feed is read up to. A podcast that lists
 * every episode it ever published can run to tens of MB.
 */
function FeedSizeSelect(props: { value: number; onChange: (mb: number) => void; disabled?: boolean }) {
  // 0 is "No limit" and sorts last.
  const size = (mb: number) => (mb === NO_FEED_LIMIT ? Number.POSITIVE_INFINITY : mb);
  const t = useTranslations("pipelineSources.rssFeeds");
  const choices: number[] = FEED_MAX_MB_CHOICES.includes(props.value as (typeof FEED_MAX_MB_CHOICES)[number])
    ? [...FEED_MAX_MB_CHOICES]
    : [...FEED_MAX_MB_CHOICES, props.value].sort((a, b) => size(a) - size(b));
  return (
    <label
      className="flex items-center gap-1 text-9px text-text-muted"
      title={t("largestFeedTitle")}
    >
      {t("largestFeed")}
      <select
        value={props.value}
        disabled={props.disabled}
        onChange={(e) => props.onChange(Number(e.target.value))}
        className="text-10px bg-background-tertiary border border-border rounded px-1 py-0.5"
      >
        {choices.map((mb) => (
          <option key={mb} value={mb}>
            {mb === NO_FEED_LIMIT ? t("noLimit") : `${mb} MB`}
          </option>
        ))}
      </select>
    </label>
  );
}

function WeekdayPicker(props: {
  selected: number[];
  onChange: (days: number[]) => void;
}) {
  const t = useTranslations("pipelineSources.rssFeeds");
  return (
    <div className="flex gap-0.5">
      {DAYS.map((label, i) => {
        const on = props.selected.includes(i);
        return (
          <button
            key={`${label}-${i}`}
            type="button"
            title={t(`daysLong.${label}`)}
            onClick={() => {
              const next = on
                ? props.selected.filter((d) => d !== i)
                : [...props.selected, i].sort((a, b) => a - b);
              props.onChange(next.length ? next : [i]);
            }}
            className={`w-5 h-5 text-9px rounded ${
              on
                ? "bg-primary/20 text-primary"
                : "bg-background-tertiary text-text-muted"
            }`}
          >
            {t(`days.${label}`)}
          </button>
        );
      })}
    </div>
  );
}

export function RssFeedsSection(props: {
  pipelineId?: string | null;
  selectedFiles: Record<string, SelectedFile>;
  onToggleFile: (file: SelectedFile) => void;
  onPreviewMedia: (url: string, name: string, contentType?: string) => void;
  /** Shared-pipeline viewers see only feed items selected on this pipeline. */
  restrictToSelection?: boolean;
}) {
  const { pipelineId } = props;
  const t = useTranslations("pipelineSources.rssFeeds");
  const format = useFormatter();
  const [open, setOpen] = useState(false);
  const [feeds, setFeeds] = useState<RssFeedSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [adding, setAdding] = useState(false);
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [cadence, setCadence] = useState("daily");
  const [timeSlots, setTimeSlots] = useState("09:00");
  const [activeDays, setActiveDays] = useState<number[]>([1]);
  const [monthDay, setMonthDay] = useState(1);
  const [historyLimit, setHistoryLimit] = useState(1);
  const [maxFeedMb, setMaxFeedMb] = useState<number>(DEFAULT_FEED_MAX_MB);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editCadence, setEditCadence] = useState("daily");
  const [editSlots, setEditSlots] = useState("09:00");
  const [editDays, setEditDays] = useState<number[]>([1]);
  const [editMonthDay, setEditMonthDay] = useState(1);
  const [timezone] = useState(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York",
  );
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [itemsByFeed, setItemsByFeed] = useState<Record<string, RssFeedItem[]>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [textPreview, setTextPreview] = useState<{ title: string; body: string } | null>(null);
  const [highlightUrl, setHighlightUrl] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!pipelineId) return;
    setLoading(true);
    try {
      const res = await sourcesFetch(
        `/api/pipeline-rss-feeds?pipelineId=${encodeURIComponent(pipelineId)}`,
        { credentials: "include" },
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t("errors.load"));
      setFeeds(data.feeds ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [pipelineId, t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // A pipeline kept in this browser has no server to check its feeds on time:
  // the ones that are due are read now, and every ten minutes while this is on screen.
  useEffect(() => {
    if (!isLocalPipelineId(pipelineId)) return;
    let stopped = false;
    const run = () => {
      void checkDueFeedsOnThisComputer(pipelineId as string).then((checked) => {
        if (checked > 0 && !stopped) void refresh();
      });
    };
    run();
    const timer = setInterval(run, 10 * 60_000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [pipelineId, refresh]);

  useEffect(() => {
    const apply = () => {
      const pending = peekShowSource();
      if (!pending || pending.kind !== "rss") return;
      setOpen(true);
      setHighlightUrl(pending.url || null);
      void refresh();
    };
    apply();
    window.addEventListener("ec-show-source", apply);
    return () => window.removeEventListener("ec-show-source", apply);
  }, [refresh]);

  useEffect(() => {
    if (!highlightUrl) return;
    const feed = feeds.find((row) => sameSourceHost(row.url, highlightUrl));
    if (!feed) return;
    setExpandedId(feed.id);
    document
      .querySelector("[data-tour='pipeline-rss-highlight']")
      ?.scrollIntoView({ block: "center" });
  }, [highlightUrl, feeds]);

  const loadItems = async (feedId: string) => {
    const res = await sourcesFetch(`/api/pipeline-rss-feeds/${feedId}/items`, {
      credentials: "include",
    });
    const data = await res.json();
    if (res.ok) {
      setItemsByFeed((prev) => ({ ...prev, [feedId]: data.items ?? [] }));
    }
  };

  const addFeed = async () => {
    if (!pipelineId || !url.trim()) return;
    setBusyId("add");
    setError(null);
    try {
      const slots = timeSlots
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await sourcesFetch("/api/pipeline-rss-feeds", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pipelineId,
          url: url.trim(),
          title: title.trim() || undefined,
          cadence,
          timeSlots: slots.length ? slots : ["09:00"],
          timezone,
          historyLimit,
          maxFeedMb,
          activeDays:
            cadence === "weekly" || cadence === "biweekly" ? activeDays : [],
          monthDay: cadence === "monthly" ? monthDay : null,
          anchorAt:
            cadence === "biweekly"
              ? new Date().toISOString().slice(0, 10)
              : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t("errors.add"));
      setUrl("");
      setTitle("");
      setMaxFeedMb(DEFAULT_FEED_MAX_MB);
      setAdding(false);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  const patchFeed = async (id: string, body: Record<string, unknown>) => {
    setBusyId(id);
    setError(null);
    try {
      const res = await sourcesFetch(`/api/pipeline-rss-feeds/${id}`, {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t("errors.update"));
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  const checkNow = async (id: string) => {
    setBusyId(id);
    setError(null);
    try {
      const res = await sourcesFetch(`/api/pipeline-rss-feeds/${id}/check`, {
        method: "POST",
        credentials: "include",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t("errors.check"));
      await refresh();
      if (expandedId === id) await loadItems(id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  const removeFeed = async (id: string) => {
    if (!(await askConfirm(t("confirmDelete"), "delete"))) return;
    setBusyId(id);
    try {
      const res = await sourcesFetch(`/api/pipeline-rss-feeds/${id}`, {
        method: "DELETE",
        credentials: "include",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t("errors.delete"));
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  if (!pipelineId) return null;

  const visibleFeeds = props.restrictToSelection
    ? feeds.filter((feed) =>
        Object.values(props.selectedFiles).some(
          (file) => file.sourceId === rssSourceId(feed.id),
        ),
      )
    : feeds;

  return (
    <div data-tour="pipeline-rss" className="border-b border-border last:border-b-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="w-full px-3 py-2.5 flex items-center gap-2 text-left hover:bg-background-tertiary transition-colors"
      >
        {open ? (
          <ChevronDown size={12} className="text-text-muted shrink-0" />
        ) : (
          <ChevronRight size={12} className="text-text-muted shrink-0" />
        )}
        <Rss size={12} className="text-orange-11 shrink-0" />
        <span className="text-11px font-medium text-text-primary flex-1">
          {t("title")}
        </span>
        {feeds.length > 0 && (
          <span className="text-10px text-text-muted">{feeds.length}</span>
        )}
      </button>
      {open && (
        <div className="px-2 pb-2 space-y-2">
          <p className="text-9px text-text-muted px-1 leading-relaxed">
            {t("intro")}
          </p>
          {error && (
            <SourceErrorText text={error} className="text-10px text-red-11 px-1" />
          )}
          {visibleFeeds.map((feed) => {
            const srcId = rssSourceId(feed.id);
            const expanded = expandedId === feed.id;
            const items = itemsByFeed[feed.id] ?? [];
            const highlighted = !!highlightUrl && sameSourceHost(feed.url, highlightUrl);
            return (
              <div
                key={feed.id}
                data-tour={highlighted ? "pipeline-rss-highlight" : undefined}
                className={
                  highlighted
                    ? "rounded border border-primary ring-2 ring-primary"
                    : "rounded border border-border"
                }
              >
                <div className="flex items-center gap-1 px-2 py-1.5">
                  <button
                    type="button"
                    className="flex-1 min-w-0 text-left"
                    onClick={() => {
                      const next = expanded ? null : feed.id;
                      setExpandedId(next);
                      if (next) void loadItems(next);
                    }}
                  >
                    <div className="text-11px font-medium text-text-primary truncate">
                      {feed.title || feed.url}
                    </div>
                    <div className="text-9px text-text-muted truncate">
                      {feed.paused
                        ? t("paused")
                        : feed.nextDueAt
                          ? t("next", {
                              when: format.dateTime(new Date(feed.nextDueAt), { dateStyle: "short", timeStyle: "short" }),
                            })
                          : t.has(`cadence.${feed.cadence}` as never)
                            ? t(`cadence.${feed.cadence}` as never)
                            : feed.cadence}
                      {feed.lastFetchVia
                        ? ` · ${feed.lastFetchVia === "browser" ? t("lastViaComputer") : t("lastViaServers")}`
                        : ""}
                      {feed.pendingCount > 0
                        ? ` · ${t("catchingUp", { count: feed.pendingCount })}`
                        : ""}
                    </div>
                  </button>
                  <button
                    type="button"
                    disabled={!!feed.paused || busyId === feed.id}
                    onClick={() => void checkNow(feed.id)}
                    title={t("checkNow")}
                    className="p-1 text-text-muted hover:text-primary disabled:opacity-40"
                  >
                    <RefreshCw size={12} />
                  </button>
                  <button
                    type="button"
                    disabled={busyId === feed.id}
                    onClick={() => void patchFeed(feed.id, { paused: !feed.paused })}
                    title={feed.paused ? t("resume") : t("pause")}
                    className="p-1 text-text-muted hover:text-primary"
                  >
                    {feed.paused ? <Play size={12} /> : <Pause size={12} />}
                  </button>
                  <button
                    type="button"
                    disabled={busyId === feed.id}
                    onClick={() => void removeFeed(feed.id)}
                    title={t("delete")}
                    className="p-1 text-text-muted hover:text-red-11"
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
                {feed.lastError && (
                  <SourceErrorText text={feed.lastError} className="px-2 pb-1 text-9px text-amber-11" />
                )}
                {expanded && (
                  <div className="px-2 pb-2 space-y-1">
                    <div className="flex items-center justify-between px-1 mb-1">
                      <button
                        type="button"
                        className="text-9px text-primary"
                        onClick={() => {
                          if (editingId === feed.id) {
                            setEditingId(null);
                            return;
                          }
                          setEditingId(feed.id);
                          setEditCadence(feed.cadence);
                          setEditSlots(feed.timeSlots.join(", "));
                          setEditDays(
                            feed.activeDays.length ? feed.activeDays : [1],
                          );
                          setEditMonthDay(feed.monthDay ?? 1);
                        }}
                      >
                        {editingId === feed.id ? t("closeSchedule") : t("editSchedule")}
                      </button>
                      <FeedSizeSelect
                        value={feed.maxFeedMb ?? DEFAULT_FEED_MAX_MB}
                        disabled={busyId === feed.id}
                        onChange={(mb) => void patchFeed(feed.id, { maxFeedMb: mb })}
                      />
                    </div>
                    {editingId === feed.id && (
                      <div className="space-y-1 px-1 pb-1">
                        <div className="flex gap-1">
                          <select
                            value={editCadence}
                            onChange={(e) => setEditCadence(e.target.value)}
                            className="text-10px bg-background-tertiary border border-border rounded px-1 py-0.5"
                          >
                            <option value="daily">{t("cadence.daily")}</option>
                            <option value="weekly">{t("cadence.weekly")}</option>
                            <option value="biweekly">{t("cadence.biweekly")}</option>
                            <option value="monthly">{t("cadence.monthly")}</option>
                          </select>
                          <input
                            value={editSlots}
                            onChange={(e) => setEditSlots(e.target.value)}
                            title={t("slotsTitle")}
                            className="flex-1 text-10px bg-background-tertiary border border-border rounded px-1 py-0.5"
                          />
                        </div>
                        {(editCadence === "weekly" ||
                          editCadence === "biweekly") && (
                          <WeekdayPicker
                            selected={editDays}
                            onChange={setEditDays}
                          />
                        )}
                        {editCadence === "monthly" && (
                          <label className="flex items-center gap-1 text-9px text-text-muted">
                            {t("day")}
                            <input
                              type="number"
                              min={1}
                              max={28}
                              value={editMonthDay}
                              onChange={(e) =>
                                setEditMonthDay(Number(e.target.value))
                              }
                              className="w-10 text-10px bg-background-tertiary border border-border rounded px-1 py-0.5"
                            />
                          </label>
                        )}
                        <button
                          type="button"
                          disabled={busyId === feed.id}
                          onClick={() => {
                            const slots = editSlots
                              .split(",")
                              .map((s) => s.trim())
                              .filter(Boolean);
                            void patchFeed(feed.id, {
                              cadence: editCadence,
                              timeSlots: slots.length ? slots : ["09:00"],
                              timezone: feed.timezone,
                              activeDays:
                                editCadence === "weekly" ||
                                editCadence === "biweekly"
                                  ? editDays
                                  : [],
                              monthDay:
                                editCadence === "monthly" ? editMonthDay : null,
                              anchorAt:
                                editCadence === "biweekly"
                                  ? new Date().toISOString().slice(0, 10)
                                  : undefined,
                            }).then(() => setEditingId(null));
                          }}
                          className="text-10px px-2 py-0.5 rounded bg-primary/20 text-primary"
                        >
                          {t("saveSchedule")}
                        </button>
                      </div>
                    )}
                    {(props.restrictToSelection
                      ? items.filter((item) => {
                          const mediaKey = item.hostedUrl
                            ? selectedFileLookupKey(RSS_PROVIDER, srcId, item.id)
                            : null;
                          const textKey = item.hasText
                            ? selectedFileLookupKey(
                                RSS_PROVIDER,
                                srcId,
                                `${item.id}:text`,
                              )
                            : null;
                          return (
                            (!!mediaKey && !!props.selectedFiles[mediaKey]) ||
                            (!!textKey && !!props.selectedFiles[textKey])
                          );
                        })
                      : items
                    ).map((item) => {
                      const mediaKey = item.hostedUrl
                        ? selectedFileLookupKey(RSS_PROVIDER, srcId, item.id)
                        : null;
                      const textKey = item.hasText
                        ? selectedFileLookupKey(RSS_PROVIDER, srcId, `${item.id}:text`)
                        : null;
                      const mediaOn = mediaKey
                        ? !!props.selectedFiles[mediaKey]
                        : false;
                      const textOn = textKey
                        ? !!props.selectedFiles[textKey]
                        : false;
                      // The episode's media onto the timeline: the copy the desktop
                      // app saved under This computer when there is one, else
                      // the media at its address (a guest's tab reads the site).
                      const timelineFile: SourceFileRef | null = item.localFileId
                        ? {
                            provider: "Local",
                            fileId: item.localFileId,
                            name: item.title || "RSS media",
                            ...(item.enclosureType ? { contentType: item.enclosureType } : {}),
                          }
                        : item.hostedUrl
                          ? {
                              provider: RSS_PROVIDER,
                              fileId: item.id,
                              sourceId: srcId,
                              name: item.title || "RSS media",
                              url: item.hostedUrl,
                              ...(item.enclosureType ? { contentType: item.enclosureType } : {}),
                            }
                          : null;
                      return (
                        <div
                          key={item.id}
                          className="flex items-start gap-1.5 px-1 py-1 rounded hover:bg-background-tertiary"
                          {...sourceRowDragProps(timelineFile)}
                        >
                          {item.hostedUrl ? (
                            <Film size={11} className="mt-0.5 text-text-muted shrink-0" />
                          ) : (
                            <FileText size={11} className="mt-0.5 text-text-muted shrink-0" />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="text-10px text-text-primary truncate">
                              {item.title || t("untitled")}
                            </div>
                            <div className="flex gap-1 mt-0.5">
                              {item.hostedUrl && (
                                <span className="text-8px px-1 rounded bg-primary/15 text-primary">
                                  {t("tagMedia")}
                                </span>
                              )}
                              {item.hasText && (
                                <span className="text-8px px-1 rounded bg-background-tertiary text-text-muted">
                                  {t("tagText")}
                                </span>
                              )}
                              {item.localFileId ? (
                                <span
                                  className="text-8px px-1 rounded bg-background-tertiary text-text-muted"
                                  title={t("onComputerTitle")}
                                >
                                  {t("onComputer")}
                                </span>
                              ) : item.mediaCopyError ? (
                                <span className="text-8px text-red-11" title={item.mediaCopyError}>
                                  {t("notSavedHere")}
                                </span>
                              ) : null}
                              {item.status === "ingested" && item.skipReason && !item.hostedUrl ? (
                                <span className="text-8px text-amber-11" title={item.skipReason}>
                                  {t("mediaOnSite")}
                                </span>
                              ) : null}
                              <span className="text-8px text-text-muted">
                                {t.has(`status.${item.status}` as never) ? t(`status.${item.status}` as never) : item.status}
                              </span>
                            </div>
                          </div>
                          {item.hostedUrl && (
                            <button
                              type="button"
                              className={`p-0.5 ${mediaOn ? "text-primary" : "text-text-muted"}`}
                              onClick={() =>
                                props.onToggleFile({
                                  fileId: item.id,
                                  sourceId: srcId,
                                  provider: RSS_PROVIDER,
                                  name: item.title || "RSS media",
                                  url: item.hostedUrl ?? undefined,
                                  contentType: item.enclosureType || "video/mp4",
                                })
                              }
                            >
                              <Check size={11} />
                            </button>
                          )}
                          {item.hasText && (
                            <button
                              type="button"
                              className={`p-0.5 ${textOn ? "text-primary" : "text-text-muted"}`}
                              title={t("selectText")}
                              onClick={() =>
                                props.onToggleFile({
                                  fileId: `${item.id}:text`,
                                  sourceId: srcId,
                                  provider: RSS_PROVIDER,
                                  name: item.title || "RSS article",
                                  contentType: "text/plain",
                                })
                              }
                            >
                              <FileText size={11} />
                            </button>
                          )}
                          {item.hasText && (
                            <button
                              type="button"
                              className="p-0.5 text-text-muted"
                              onClick={() => {
                                void sourcesFetch(
                                  `/api/pipeline-rss-feeds/${feed.id}/items/${item.id}`,
                                  { credentials: "include" },
                                )
                                  .then((r) => r.json())
                                  .then((d) =>
                                    setTextPreview({
                                      title: d.item?.title || item.title || t("article"),
                                      body: d.item?.bodyText || item.bodyPreview || "",
                                    }),
                                  );
                              }}
                            >
                              {t("view")}
                            </button>
                          )}
                          {item.hostedUrl && (
                            <button
                              type="button"
                              className="p-0.5 text-text-muted"
                              onClick={() =>
                                props.onPreviewMedia(
                                  item.hostedUrl!,
                                  item.title || t("media"),
                                  item.enclosureType ?? undefined,
                                )
                              }
                            >
                              {t("play")}
                            </button>
                          )}
                          <SourceAddToTimelineButton file={timelineFile} />
                        </div>
                      );
                    })}
                    {items.length === 0 && (
                      <p className="text-10px text-text-muted px-1">{t("noItems")}</p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {!props.restrictToSelection && (adding ? (
            <div className="space-y-1.5 px-1">
              <input
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://example.com/feed.xml"
                className="w-full text-11px bg-background-tertiary border border-border rounded px-2 py-1"
              />
              <input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t("optionalTitle")}
                className="w-full text-11px bg-background-tertiary border border-border rounded px-2 py-1"
              />
              <div className="flex gap-1">
                <select
                  value={cadence}
                  onChange={(e) => setCadence(e.target.value)}
                  className="text-10px bg-background-tertiary border border-border rounded px-1 py-0.5"
                >
                  <option value="daily">{t("cadence.daily")}</option>
                  <option value="weekly">{t("cadence.weekly")}</option>
                  <option value="biweekly">{t("cadence.biweekly")}</option>
                  <option value="monthly">{t("cadence.monthly")}</option>
                </select>
                <input
                  value={timeSlots}
                  onChange={(e) => setTimeSlots(e.target.value)}
                  title={t("slotsTitle")}
                  className="flex-1 text-10px bg-background-tertiary border border-border rounded px-1 py-0.5"
                />
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={historyLimit}
                  onChange={(e) => setHistoryLimit(Number(e.target.value))}
                  title={t("firstSyncHistory")}
                  className="w-12 text-10px bg-background-tertiary border border-border rounded px-1 py-0.5"
                />
              </div>
              <FeedSizeSelect value={maxFeedMb} onChange={setMaxFeedMb} />
              {(cadence === "weekly" || cadence === "biweekly") && (
                <WeekdayPicker selected={activeDays} onChange={setActiveDays} />
              )}
              {cadence === "monthly" && (
                <label className="flex items-center gap-1 text-9px text-text-muted">
                  {t("dayOfMonth")}
                  <input
                    type="number"
                    min={1}
                    max={28}
                    value={monthDay}
                    onChange={(e) => setMonthDay(Number(e.target.value))}
                    className="w-10 text-10px bg-background-tertiary border border-border rounded px-1 py-0.5"
                  />
                </label>
              )}
              <div className="flex gap-1">
                <button
                  type="button"
                  disabled={busyId === "add"}
                  onClick={() => void addFeed()}
                  className="text-10px px-2 py-1 rounded bg-primary/20 text-primary"
                >
                  {t("add")}
                </button>
                <button
                  type="button"
                  onClick={() => setAdding(false)}
                  className="text-10px px-2 py-1 text-text-muted"
                >
                  {t("cancel")}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setAdding(true)}
              className="flex items-center gap-1 px-1 text-10px text-primary"
            >
              <Plus size={11} /> {t("addFeed")}
            </button>
          ))}
          {loading && (
            <p className="text-10px text-text-muted px-1">{t("loading")}</p>
          )}
        </div>
      )}
      {textPreview && (
        <EditorModalPortal>
          <div className="openreel-editor fixed inset-0 z-(--layer-modal) flex items-center justify-center bg-black/60 p-4">
            <div className="max-h-[80vh] w-full max-w-lg overflow-y-auto rounded border border-border bg-background p-3">
              <div className="flex items-center justify-between gap-2 mb-2">
                <h3 className="text-2 font-medium text-text-primary truncate">
                  {textPreview.title}
                </h3>
                <button
                  type="button"
                  className="text-11px text-text-muted"
                  onClick={() => setTextPreview(null)}
                >
                  {t("close")}
                </button>
              </div>
              <p className="text-12px text-text-secondary whitespace-pre-wrap">
                {textPreview.body || t("noArticleText")}
              </p>
            </div>
          </div>
        </EditorModalPortal>
      )}
    </div>
  );
}
