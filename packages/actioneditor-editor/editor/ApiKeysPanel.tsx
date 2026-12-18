"use client";

import { publicSiteOrigin } from "@/lib/site/public-site";
import React, { useCallback, useEffect, useState } from "react";
import {
  KeyRound,
  Plus,
  Trash2,
  Copy,
  Check,
  Loader2,
  AlertTriangle,
  ShieldCheck,
  ExternalLink,
  ChevronDown,
  ChevronUp,
  Info,
  X,
} from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import { useLocale, useTranslations } from "use-intl";
import { getEditorHost } from "@/packages/editor-host";
import { GuestSignupCard, useGuestSession } from "./GuestSignupCard";
import { LocalAgentSection } from "./LocalAgentSection";
import { openExternalUrl } from "./open-external-url";

interface ApiKeyRecord {
  id: string;
  name: string;
  key_prefix: string;
  last_used_at: string | null;
  created_at: string;
}

interface ApiKeysPanelProps {
  isOpen?: boolean;
  onClose?: () => void;
  /** Render inline (HighLevel settings) instead of a modal. */
  embedded?: boolean;
  /** Shell already shows the title. Skip this panel's header row. */
  hideHeader?: boolean;
}

// Raw keys are never persisted server-side (only a hash is), so to let users
// copy a key more than once we cache the raw value in this browser's
// localStorage, keyed by the key's record id. This keeps the secret on the
// user's own device and never re-sends it to the server.
const RAW_KEYS_STORAGE = "ec_mcp_raw_keys";

function readStoredRawKeys(): Record<string, string> {
  if (typeof window === "undefined") return {};
  try {
    const parsed = JSON.parse(
      window.localStorage.getItem(RAW_KEYS_STORAGE) || "{}",
    );
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeStoredRawKeys(map: Record<string, string>) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(RAW_KEYS_STORAGE, JSON.stringify(map));
  } catch {
    // Ignore quota / privacy-mode failures — copying just falls back to once.
  }
}

type Translate = ReturnType<typeof useTranslations<"apiKeys">>;

function formatRelative(iso: string | null, t: Translate, locale: string): string {
  if (!iso) return t("time.never");
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return t("time.unknown");
  const diffMs = Date.now() - then;
  const sec = Math.round(diffMs / 1000);
  if (sec < 45) return t("time.justNow");
  const min = Math.round(sec / 60);
  if (min < 60) return t("time.minutesAgo", { count: min });
  const hr = Math.round(min / 60);
  if (hr < 24) return t("time.hoursAgo", { count: hr });
  const day = Math.round(hr / 24);
  if (day < 30) return t("time.daysAgo", { count: day });
  return new Date(iso).toLocaleDateString(locale);
}

export const ApiKeysPanel: React.FC<ApiKeysPanelProps> = ({
  isOpen = true,
  onClose,
  embedded = false,
  hideHeader = false,
}) => {
  // A guest has no keys: the sign-up card stands in for the list and the form.
  const guest = useGuestSession();
  const tAll = useTranslations("apiKeys");
  const t = useTranslations("apiKeys.keysPanel");
  const locale = useLocale();
  const [keys, setKeys] = useState<ApiKeyRecord[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  // The freshly-created raw key, shown exactly once until dismissed.
  const [freshKey, setFreshKey] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  // Raw keys cached in this browser (id → raw key), so they stay copyable.
  const [rawKeys, setRawKeys] = useState<Record<string, string>>({});
  // Which stored-key rows have their connect details expanded.
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  // Which per-connector setup guides are shown (keyed by `${ns}:${id}`).
  const [guideOpen, setGuideOpen] = useState<Record<string, boolean>>({});
  // The site's remote MCP endpoint: its own public address (/admin → Site), so the URL
  // shown is the same whichever host the app happens to be loaded from.
  const mcpUrl = `${publicSiteOrigin()}/api/mcp`;
  const mcpDocsUrl = `${publicSiteOrigin()}/mcp/docs`;
  const chatgptSetupUrl = `${mcpDocsUrl}/chatgpt-setup`;

  // One-click connectors. Each opens the client's "add custom connector" flow;
  // users then paste the MCP URL (with the freshly-created key appended) that
  // we let them copy alongside.
  const connectors: Array<{
    id: "claude" | "chatgpt" | "gemini";
    label: string;
    setupUrl: string;
  }> = [
    {
      id: "claude",
      label: "Claude",
      setupUrl:
        "https://claude.ai/new?modal=add-custom-connector#settings/customize-connectors",
    },
    {
      id: "chatgpt",
      label: "ChatGPT",
      setupUrl:
        "https://chatgpt.com/plugins#settings/Connectors?create-connector=true&redirectAfter=%2Fplugins",
    },
    {
      id: "gemini",
      label: "Gemini",
      setupUrl: "https://gemini.google.com/u/6/apps",
    },
  ];

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/api-keys", { credentials: "include" });
      if (!res.ok) throw new Error(t("errors.requestFailed", { status: res.status }));
      const data = (await res.json()) as { keys?: ApiKeyRecord[] };
      const list = data.keys ?? [];
      setKeys(list);

      // Prune any locally-cached raw keys that no longer exist server-side
      // (e.g. revoked from another device), so we never hold stale secrets.
      const liveIds = new Set(list.map((k) => k.id));
      const stored = readStoredRawKeys();
      const pruned: Record<string, string> = {};
      for (const [id, value] of Object.entries(stored)) {
        if (liveIds.has(id)) pruned[id] = value;
      }
      writeStoredRawKeys(pruned);
      setRawKeys(pruned);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("errors.loadKeys"));
      setKeys(null);
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (isOpen && getEditorHost().libraries.account) {
      load();
      setFreshKey(null);
      setNewName("");
      setError(null);
    }
  }, [isOpen, load]);

  const handleCreate = useCallback(async () => {
    setCreating(true);
    setError(null);
    try {
      const res = await fetch("/api/api-keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ name: newName.trim() || "MCP Key" }),
      });
      if (!res.ok) throw new Error(t("errors.createFailed", { status: res.status }));
      const data = (await res.json()) as {
        key: string;
        record?: { id: string };
      };
      setFreshKey(data.key);
      // Cache the raw key locally so it can be revealed/copied again later.
      if (data.record?.id) {
        const next = { ...readStoredRawKeys(), [data.record.id]: data.key };
        writeStoredRawKeys(next);
        setRawKeys(next);
      }
      setNewName("");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("errors.createKey"));
    } finally {
      setCreating(false);
    }
  }, [newName, load, t]);

  const handleRevoke = useCallback(
    async (id: string) => {
      setError(null);
      try {
        const res = await fetch(`/api/api-keys?id=${encodeURIComponent(id)}`, {
          method: "DELETE",
          credentials: "include",
        });
        if (!res.ok) throw new Error(t("errors.revokeFailed", { status: res.status }));
        // Drop the locally-cached raw key for the revoked record.
        const next = { ...readStoredRawKeys() };
        delete next[id];
        writeStoredRawKeys(next);
        setRawKeys(next);
        setExpanded((prev) => {
          const copy = { ...prev };
          delete copy[id];
          return copy;
        });
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : t("errors.revokeKey"));
      }
    },
    [load, t],
  );

  const copyText = useCallback((text: string, kind: string) => {
    void navigator.clipboard?.writeText(text);
    setCopied(kind);
    setTimeout(() => setCopied(null), 2000);
  }, []);

  // Small copy button that tracks its own "Copied" state via a unique kind.
  const copyButton = (text: string, kind: string, label: string) => (
    <button
      type="button"
      onClick={() => copyText(text, kind)}
      className="inline-flex items-center gap-1 text-11px font-medium px-2.5 py-1.5 rounded-lg border border-border text-text-secondary hover:text-text-primary hover:border-primary/50 transition-colors shrink-0"
    >
      {copied === kind ? (
        <Check size={12} className="text-emerald-11" />
      ) : (
        <Copy size={12} />
      )}
      {copied === kind ? t("copied") : label}
    </button>
  );

  // Bearer token, MCP URL, and one-click connectors for a given raw key.
  // `ns` namespaces the copy state so multiple key panels can coexist.
  const renderKeyDetails = (rawKey: string, ns: string) => {
    const connectUrl = `${mcpUrl}?key=${rawKey}`;
    return (
      <>
        <div className="flex flex-col gap-1.5">
          <div className="text-10px font-semibold text-text-secondary">
            {t("bearerToken")}
          </div>
          <div className="flex items-center gap-2">
            <code className="flex-1 min-w-0 break-all text-11px bg-background/60 rounded-lg px-2 py-1.5 text-text-primary">
              {rawKey}
            </code>
            {copyButton(rawKey, `bearer:${ns}`, t("copy"))}
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="text-10px font-semibold text-text-secondary">
            {t("mcpUrl")}
          </div>
          <div className="flex items-center gap-2">
            <code className="flex-1 min-w-0 break-all text-11px bg-background/60 rounded-lg px-2 py-1.5 text-text-primary">
              {connectUrl}
            </code>
            {copyButton(connectUrl, `chatgpt:${ns}`, t("copyUrl"))}
          </div>
        </div>

        {/* One-click connectors — open the client's connector flow and
            copy the MCP URL with this key already appended. */}
        <div className="flex flex-col gap-2 pt-1 border-t border-border/60">
          <div className="text-10px font-semibold text-text-secondary pt-1">
            {t("connectClient")}
          </div>
          {connectors.map((c) => {
            const guideKey = `${ns}:${c.id}`;
            const showGuide = !!guideOpen[guideKey];
            return (
              <div
                key={c.id}
                className="rounded-lg border border-border bg-background/40 px-2.5 py-2 flex flex-col gap-2"
              >
                <div className="flex items-center gap-2">
                  <div className="flex-1 min-w-0">
                    <div className="text-11px font-semibold text-text-primary">
                      {c.label}
                    </div>
                    <div className="text-10px text-text-muted truncate">
                      {t(`connectors.${c.id}.hint`)}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      setGuideOpen((prev) => ({
                        ...prev,
                        [guideKey]: !prev[guideKey],
                      }))
                    }
                    className="inline-flex items-center gap-1 text-11px font-medium px-2.5 py-1.5 rounded-lg border border-border text-text-secondary hover:text-text-primary hover:border-primary/50 transition-colors shrink-0"
                    title={showGuide ? t("hideGuide") : t("showGuide")}
                  >
                    <Info size={12} />
                    {showGuide ? t("hide") : t("guide")}
                  </button>
                  <button
                    type="button"
                    onClick={() => openExternalUrl(c.setupUrl)}
                    className="inline-flex items-center gap-1 text-11px font-medium px-2.5 py-1.5 rounded-lg border border-border text-text-secondary hover:text-text-primary hover:border-primary/50 transition-colors shrink-0"
                  >
                    <ExternalLink size={12} />
                    {t("open")}
                  </button>
                  {copyButton(connectUrl, `connect-${c.id}:${ns}`, t("copyUrl"))}
                </div>

                {showGuide && (
                  <div className="flex flex-col gap-1.5">
                    <p className="text-10px text-text-muted leading-relaxed">
                      {t(`connectors.${c.id}.guide`)}
                    </p>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </>
    );
  };

  if (!embedded && !isOpen) return null;

  const count = keys?.length ?? 0;
  const panelBody = (
    <>
        {/* Header */}
        {hideHeader ? null : (
        <div className="flex items-center justify-between px-5 py-4 border-b border-border">
          <div className="flex items-center gap-2">
            <KeyRound size={16} className="text-primary" />
            {embedded ? (
              <h2 className="text-2 font-bold text-text-primary tracking-tight">
                {t("title")}
              </h2>
            ) : (
              <DialogTitle className="text-2 font-bold text-text-primary tracking-tight">
                {t("title")}
              </DialogTitle>
            )}
            {count > 0 && (
              <span className="text-10px font-semibold bg-primary/15 text-primary px-2 py-0.5 rounded-full">
                {t("keyCount", { count })}
              </span>
            )}
          </div>
          {!embedded && onClose ? (
          <button
            type="button"
            data-tour="api-keys-close"
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-background-elevated text-text-muted hover:text-text-primary"
            aria-label={t("close")}
          >
            <X size={14} />
          </button>
          ) : null}
        </div>
        )}

        <LocalAgentSection guest={guest} />

        {guest ? (
          <GuestSignupCard
            panel="api-keys"
            icon={KeyRound}
            name={t("guest.name")}
            title={t("guest.title")}
            body={t("guest.body")}
            need={t("guest.need")}
          />
        ) : (
        <>
        <p className="px-5 pt-3 text-11px text-text-muted">
          {t.rich("intro", {
            url: mcpUrl,
            code: (chunks) => <code className="text-text-secondary">{chunks}</code>,
            docs: (chunks) => (
              <button
                type="button"
                data-tour="mcp-docs"
                onClick={() => openExternalUrl(mcpDocsUrl)}
                className="text-primary hover:underline bg-transparent border-0 p-0 cursor-pointer"
              >
                {chunks}
              </button>
            ),
          })}
        </p>

        {/* Body */}
        <div className="max-h-[55vh] overflow-y-auto px-5 py-3 custom-scrollbar flex flex-col gap-3">
          {/* Freshly-created key (shown once) */}
          {freshKey && (
            <div className="rounded-xl border border-emerald-8/40 bg-emerald-9/5 px-3 py-3 flex flex-col gap-3">
              <div className="flex items-center gap-1.5 text-11px font-semibold text-emerald-11">
                <ShieldCheck size={12} />
                {t("freshKey")}
              </div>

              {renderKeyDetails(freshKey, "fresh")}

              <p className="text-10px text-amber-11/90 leading-relaxed">
                {t.rich("chatgptWarning", {
                  guide: (chunks) => (
                    <button
                      type="button"
                      onClick={() => openExternalUrl(chatgptSetupUrl)}
                      className="underline hover:text-amber-11 bg-transparent border-0 p-0 cursor-pointer"
                    >
                      {chunks}
                    </button>
                  ),
                })}
              </p>
            </div>
          )}

          {/* Create form */}
          <div data-tour="api-key-create-row" className="flex items-center gap-2">
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder={t("namePlaceholder")}
              className="flex-1 min-w-0 text-12px bg-background/60 border border-border rounded-lg px-3 py-2 text-text-primary placeholder:text-text-muted focus:outline-none focus:border-primary/50"
              onKeyDown={(e) => {
                if (e.key === "Enter" && !creating) handleCreate();
              }}
            />
            <button
              type="button"
              data-tour="api-key-create"
              onClick={handleCreate}
              disabled={creating}
              className="inline-flex items-center gap-1.5 text-11px font-semibold px-3 py-2 rounded-lg bg-primary/90 text-white hover:bg-primary transition-colors disabled:opacity-50 shrink-0"
            >
              {creating ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}
              {t("create")}
            </button>
          </div>

          <div
            data-tour="mcp-connectors"
            className="rounded-xl border border-border bg-background/40 px-3 py-2.5 flex flex-col gap-2"
          >
            <div className="text-11px font-semibold text-text-primary">
              {t("addUrlTitle")}
            </div>
            <p className="text-10px text-text-muted leading-relaxed">
              {t("addUrlBody")}
            </p>
            <div className="flex flex-wrap gap-1.5">
              {connectors.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  data-tour={`mcp-connector-${c.id}`}
                  onClick={() => openExternalUrl(c.setupUrl)}
                  className="inline-flex items-center gap-1 text-11px font-medium px-2.5 py-1.5 rounded-lg border border-border text-text-secondary hover:text-text-primary hover:border-primary/50 transition-colors"
                >
                  <ExternalLink size={12} />
                  {c.label}
                </button>
              ))}
            </div>
          </div>

          {error && (
            <div className="flex items-center gap-2 py-2 px-3 text-12px text-amber-11">
              <AlertTriangle size={14} className="shrink-0" />
              {error}
            </div>
          )}

          {loading && !keys && (
            <div className="flex items-center justify-center gap-2 py-10 text-text-muted text-2">
              <Loader2 size={16} className="animate-spin" />
              {t("loading")}
            </div>
          )}

          {keys && keys.length === 0 && !loading && (
            <div className="py-8 text-center text-2 text-text-muted">
              {t("empty")}
            </div>
          )}

          {keys?.map((k) => {
            const rawKey = rawKeys[k.id];
            const isExpanded = !!expanded[k.id];
            return (
              <div
                key={k.id}
                className="rounded-xl border border-border bg-background/40 px-3 py-2.5 flex flex-col gap-3"
              >
                <div className="flex items-center gap-3">
                  <KeyRound className="w-4 h-4 text-text-secondary shrink-0" />
                  <div className="flex-1 min-w-0">
                    <div className="text-2 font-medium text-text-primary truncate">
                      {k.name}
                    </div>
                    <div className="text-11px text-text-muted truncate">
                      <code>{k.key_prefix}…</code>
                      {" · "}
                      {t("keyMeta", {
                        created: formatRelative(k.created_at, tAll, locale),
                        lastUsed: formatRelative(k.last_used_at, tAll, locale),
                      })}
                      {!rawKey && ` · ${t("notSaved")}`}
                    </div>
                  </div>
                  {rawKey && (
                    <button
                      type="button"
                      onClick={() =>
                        setExpanded((prev) => ({ ...prev, [k.id]: !prev[k.id] }))
                      }
                      className="inline-flex items-center gap-1 text-11px font-medium px-2.5 py-1.5 rounded-lg border border-border text-text-secondary hover:text-text-primary hover:border-primary/50 transition-colors shrink-0"
                      title={isExpanded ? t("hideKey") : t("showKey")}
                    >
                      {isExpanded ? (
                        <ChevronUp size={12} />
                      ) : (
                        <ChevronDown size={12} />
                      )}
                      {isExpanded ? t("hide") : t("copyAgain")}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleRevoke(k.id)}
                    className="inline-flex items-center gap-1 text-11px font-medium px-2.5 py-1.5 rounded-lg border border-border text-text-secondary hover:text-red-11 hover:border-red-8/50 transition-colors shrink-0"
                    title={t("revokeKey")}
                  >
                    <Trash2 size={12} />
                    {t("revoke")}
                  </button>
                </div>

                {rawKey && isExpanded && (
                  <div className="flex flex-col gap-3 pt-1 border-t border-border/60">
                    {renderKeyDetails(rawKey, k.id)}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        </>
        )}

    </>
  );

  if (embedded) {
    return (
      // The whole tab scrolls: with the local connection above the keys it is taller than a short window.
      <div data-tour="api-keys-panel" className="bg-background-secondary max-h-[calc(88vh-7rem)] overflow-y-auto custom-scrollbar">
        {panelBody}
      </div>
    );
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose?.()}>
      <DialogContent
        data-tour="api-keys-panel"
        className="max-w-lg p-0 gap-0 top-[10vh] translate-y-0 max-h-[85vh] overflow-y-auto custom-scrollbar bg-background-secondary border-border rounded-2xl"
        hideCloseButton
      >
        {panelBody}
      </DialogContent>
    </Dialog>
  );
};

export default ApiKeysPanel;
