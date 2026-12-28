import React, { useCallback, useEffect, useState } from "react";
import {
  Loader2,
  ExternalLink,
  Users,
  Plus,
  Copy,
  Check,
  RefreshCw,
  X,
} from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import { useLocale, useTranslations } from "use-intl";
import { ConfirmRemoveButton, RemovalUndoBar, removalRequest, useUndoableRemoval } from "./collaborator-removal";
import { useSettingsStore } from "../stores/settings-store";
import { useUIStore } from "../stores/ui-store";
import { openExternalUrl } from "./open-external-url";
import { OwnHighLevelPitch } from "./OwnHighLevelPitch";
import { TypedSocialAccounts } from "./TypedSocialAccounts";
import { platformBadge } from "./platform-brand-colors";
import { NO_PUBLISHER } from "@/lib/posting/types";
import { LinkedText } from "@/components/linked-text";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { PROJECT_HOME, PROJECT_HOME_HOST } from "@/lib/site/project-home";

/**
 * A social media account connected to the current user (or shared with them).
 * Shape mirrors `GET /api/social-connections`.
 */
interface SocialConnection {
  id: string;
  platform: string;
  display_name: string;
  avatar_url: string | null;
  profile_url: string | null;
  account_type?: string | null;
  /** Our shared location, or the user's own HighLevel location the account was imported from. */
  ghl_location_id?: string | null;
  /** The service that posts to it: "highlevel", "upload-post"… (lib/posting/publishers.ts). */
  publisher?: string | null;
  /** "own": the person's own HighLevel or Upload-Post; "hosted": our shared HighLevel. */
  hosting?: string | null;
  /** The service's name, from the API. */
  source?: string | null;
  created_at: string;
  is_owner?: boolean;
  /** Whether it sits on this site's shared HighLevel location (the server knows its id). */
  on_shared_location?: boolean;
  /** The person's own account at the service, as the server works it out. */
  own_account?: boolean;
  /** False: its service only posts now, so a post to it cannot be scheduled. */
  can_schedule?: boolean;
}


interface OwnConnectLink {
  service: string;
  serviceLabel: string;
  name: string;
  url: string;
}

interface ShareEntry {
  id: string;
  user_id: string;
  user_name: string;
  user_email: string | null;
  created_at: string;
}

/**
 * Build a same-origin proxy URL for a social avatar so the browser never
 * makes the cross-origin request that logs 403s for expired CDN URLs.
 * Mirrors `lib/avatar/index.ts#proxiedAvatarUrl`.
 */
function proxiedAvatarUrl(
  url: string | null | undefined,
  name?: string | null,
): string | undefined {
  if (!url) return undefined;
  if (
    url.startsWith("/api/social-avatar") ||
    url.startsWith("data:") ||
    url.startsWith("blob:")
  ) {
    return url;
  }
  const params = new URLSearchParams({ url });
  if (name) params.set("name", name);
  return `/api/social-avatar?${params.toString()}`;
}

function formatDate(value: string, locale: string): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(locale);
}

type PanelT = ReturnType<typeof useTranslations<"socialAccounts.panel">>;

interface SocialAccountsPanelProps {
  isOpen: boolean;
  onClose: () => void;
}

export const SocialAccountsPanel: React.FC<SocialAccountsPanelProps> = (props) =>
  isClaudeArtifact() ? <ArtifactSocialAccounts {...props} /> : <AccountSocialAccounts {...props} />;

/**
 * The Claude artifact has no account and no internet: social accounts and
 * posting live on the website, so the panel says so and links there.
 */
const ArtifactSocialAccounts: React.FC<SocialAccountsPanelProps> = ({ isOpen, onClose }) => {
  const t = useTranslations("socialAccounts.panel");
  if (!isOpen) return null;
  const site = PROJECT_HOME_HOST.replace(/^www\./, "");
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        data-tour="social-panel"
        className="grid-cols-[minmax(0,1fr)] max-w-md p-0 gap-0 top-[10vh] translate-y-0 bg-background-secondary border-border rounded-2xl overflow-hidden"
        hideCloseButton
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-border">
          <DialogTitle className="text-2 font-bold text-text-primary tracking-tight">{t("title")}</DialogTitle>
          <button
            type="button"
            data-tour="social-close"
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-background-elevated text-text-muted hover:text-text-primary"
            aria-label={t("close")}
          >
            <X size={16} />
          </button>
        </div>
        <div className="flex flex-col items-start gap-3 px-5 py-5">
          <Users size={22} className="text-text-muted" aria-hidden="true" />
          <p className="text-2 text-text-secondary">{t("artifactNote", { site })}</p>
          <a
            href={`${PROJECT_HOME}/app`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-2 font-semibold text-primary-foreground hover:opacity-90"
          >
            {t("artifactOpen", { site })}
            <ExternalLink size={14} aria-hidden="true" />
          </a>
        </div>
      </DialogContent>
    </Dialog>
  );
};

const AccountSocialAccounts: React.FC<SocialAccountsPanelProps> = ({
  isOpen,
  onClose,
}) => {
  const [connections, setConnections] = useState<SocialConnection[]>([]);
  const [connectUrl, setConnectUrl] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const canConnectSocial = useUIStore((s) => s.canConnectSocial);
  const [canConnect, setCanConnect] = useState(false);
  const [userId, setUserId] = useState<string | null>(null);
  const [ownLinks, setOwnLinks] = useState<OwnConnectLink[]>([]);
  const [importing, setImporting] = useState(false);
  const [importNote, setImportNote] = useState<string | null>(null);
  const t = useTranslations("socialAccounts.panel");

  const loadConnections = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/social-connections?typed=1", {
        credentials: "include",
      });
      if (!res.ok) {
        throw new Error(
          res.status === 401
            ? t("signInToView")
            : t("loadFailedStatus", { status: res.status }),
        );
      }
      const data = (await res.json()) as {
        connections?: SocialConnection[];
        connectUrl?: string;
        canConnect?: boolean;
        userId?: string;
        ownConnectLinks?: OwnConnectLink[];
      };
      setOwnLinks(data.ownConnectLinks ?? []);
      setConnections(data.connections ?? []);
      setConnectUrl(data.connectUrl ?? "");
      setCanConnect(!!data.canConnect);
      setUserId(data.userId ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (isOpen) {
      loadConnections();
    }
  }, [isOpen, loadConnections]);

  // Pulls the accounts in the Social Planner of the user's own HighLevel, so
  // they can be picked for posting. Run on demand only: an account removed
  // here stays removed until the next import.
  const importOwn = useCallback(async () => {
    setImporting(true);
    setImportNote(null);
    try {
      const res = await fetch("/api/social-connections/import-own", { method: "POST" });
      const data = (await res.json().catch(() => ({}))) as {
        locations?: Array<{ locationName: string | null; locationId: string; imported: number; error?: string }>;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || t("importFailedStatus", { status: res.status }));
      setImportNote(ownImportSummary(data.locations ?? [], t));
      await loadConnections();
    } catch (err) {
      setImportNote(err instanceof Error ? err.message : t("importFailed"));
    } finally {
      setImporting(false);
    }
  }, [loadConnections, t]);

  if (!isOpen) return null;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        data-tour="social-panel"
        className="grid-cols-[minmax(0,1fr)] max-w-2xl p-0 gap-0 top-[10vh] translate-y-0 bg-background-secondary border-border rounded-2xl overflow-hidden"
        hideCloseButton
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-border">
          <div className="flex items-center gap-2">
            <DialogTitle className="text-2 font-bold text-text-primary tracking-tight">
              {t("title")}
            </DialogTitle>
            {connections.length > 0 && (
              <span className="text-10px font-semibold bg-primary text-primary-foreground px-2 py-0.5 rounded-full">
                {connections.length}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={loadConnections}
              disabled={loading}
              className="p-1.5 rounded-lg hover:bg-background-elevated text-text-muted hover:text-text-primary transition-colors disabled:opacity-40"
              title={t("refresh")}
            >
              <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
            </button>
            <button
              type="button"
              data-tour="social-close"
              onClick={onClose}
              className="p-1.5 rounded-lg hover:bg-background-elevated text-text-muted hover:text-text-primary"
              aria-label={t("close")}
            >
              <X size={14} />
            </button>
          </div>
        </div>

        <p className="px-5 pt-3 text-11px text-text-muted">
          {t("intro")}
        </p>

        {/* Body */}
        <div className="max-h-[35vh] overflow-y-auto px-5 py-3 custom-scrollbar">
          {loading ? (
            <div className="py-12 flex flex-col items-center justify-center text-center">
              <Loader2 size={24} className="animate-spin text-text-muted mb-3" />
              <p className="text-1 text-text-muted">{t("loading")}</p>
            </div>
          ) : error ? (
            <div className="py-12 text-center">
              <p className="text-1 text-red-11"><LinkedText text={error} /></p>
              <button
                type="button"
                onClick={loadConnections}
                className="mt-3 text-11px px-3 py-1.5 rounded-lg border border-border text-text-secondary hover:text-text-primary hover:border-primary/50 transition-colors"
              >
                {t("tryAgain")}
              </button>
            </div>
          ) : connections.length === 0 ? (
            <div className="py-10 text-center">
              <p className="text-2 text-text-secondary mb-1">
                {t("emptyTitle")}
              </p>
              <p className="text-1 text-text-muted">{t("emptyOwnAccounts")}</p>
            </div>
          ) : (
            <ul className="flex flex-col gap-2">
              {connections.map((c) => (
                <SocialRow
                  key={c.id}
                  connection={c}
                  onChanged={loadConnections}
                />
              ))}
            </ul>
          )}
        </div>

        {/* Footer */}
        <div className="max-h-[45vh] overflow-y-auto custom-scrollbar px-5 py-4 border-t border-border bg-background-tertiary/40 flex flex-col gap-3">
          <TypedSocialAccounts onSaved={() => void loadConnections()} />
          <p className="text-1 text-text-secondary">{t("autoPost")}</p>
          {/* Each own Upload-Post or HighLevel: connect more socials into it, or send the link to a client. */}
          {ownLinks.map((link) => (
            <div key={link.url} className="flex flex-col gap-1.5" data-own-connect-link={link.service}>
              <button
                type="button"
                onClick={() => openExternalUrl(link.url)}
                className="inline-flex items-center justify-center gap-2 text-1 font-medium px-4 py-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/80 transition-colors"
              >
                <Plus size={14} />
                {t("connectInto", { service: link.serviceLabel, name: link.name })}
              </button>
              <ShareableLink url={link.url} />
            </div>
          ))}
          {/* Any plan: the person's own HighLevel or Upload-Post (Settings → Connections). */}
          <button
            type="button"
            onClick={() => useSettingsStore.getState().openSettings("connections")}
            data-connect-own-accounts
            className={`inline-flex items-center justify-center gap-2 text-1 font-medium px-4 py-2 rounded-lg transition-colors ${
              ownLinks.length > 0
                ? "border border-border text-text-secondary hover:text-text-primary"
                : "bg-primary text-primary-foreground hover:bg-primary/80"
            }`}
          >
            <Plus size={14} />
            {ownLinks.length > 0 ? t("manageOwn") : t("connectOwn")}
          </button>
          {/* Our shared HighLevel, only while this install offers it and the plan has room. */}
          {(canConnect || canConnectSocial) && connectUrl ? (
            <>
            <button
              type="button"
              data-tour="social-connect-link"
              onClick={() => openExternalUrl(connectUrl)}
              className="inline-flex items-center justify-center gap-2 text-1 font-medium px-4 py-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/80 transition-colors"
            >
              <Plus size={14} />
              {t("connectThroughOurs")}
            </button>
            <ShareableLink url={connectUrl} />
            </>
          ) : null}
          <div className="flex flex-col gap-1">
            <button
              type="button"
              data-import-own-highlevel
              disabled={importing}
              onClick={() => void importOwn()}
              className="inline-flex items-center justify-center gap-2 text-1 font-medium px-4 py-2 rounded-lg border border-emerald-8/40 text-emerald-11 hover:bg-emerald-10/10 disabled:opacity-60"
            >
              <RefreshCw size={13} className={importing ? "animate-spin" : ""} />
              {importing ? t("importing") : t("importOwn")}
            </button>
            {importNote ? <p className="text-11px text-text-muted text-center">{importNote}</p> : null}
          </div>
          <OwnHighLevelPitch signedIn />
        </div>
      </DialogContent>
    </Dialog>
  );
};

/** "Imported 3 accounts from Acme Dental." and the like, for the import button. */
export function ownImportSummary(
  locations: ReadonlyArray<{ locationName: string | null; locationId: string; imported: number; error?: string }>,
  t: PanelT,
): string {
  if (locations.length === 0) {
    return t("importNone");
  }
  const name = (l: { locationName: string | null; locationId: string }) => l.locationName || l.locationId;
  const done = locations
    .filter((l) => !l.error)
    .map((l) => t("importedFrom", { count: l.imported, name: name(l) }));
  const failed = locations
    .filter((l) => l.error)
    .map((l) => t("importFailedFrom", { name: name(l), error: l.error ?? "" }));
  return [done.length ? t("imported", { list: done.join(", ") }) : "", ...failed].filter(Boolean).join(" ");
}

function SocialRow({
  connection,
  onChanged,
}: {
  connection: SocialConnection;
  onChanged: () => void;
}) {
  const [showManage, setShowManage] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);
  const t = useTranslations("socialAccounts.row");
  const locale = useLocale();

  const badge = platformBadge(connection.platform);
  const initial = (connection.display_name || "?")[0].toUpperCase();
  const isOwner = connection.is_owner !== false;
  const typedIn = connection.publisher === NO_PUBLISHER;

  const profileHref = connection.profile_url
    ? connection.profile_url.startsWith("http")
      ? connection.profile_url
      : `https://${connection.profile_url}`
    : null;

  const handleDisconnect = useCallback(async () => {
    setPending(true);
    setRowError(null);
    try {
      const res = await fetch(
        `/api/social-connections?id=${encodeURIComponent(connection.id)}`,
        { method: "DELETE", credentials: "include" },
      );
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || t("failedStatus", { status: res.status }));
      }
      onChanged();
    } catch (err) {
      setRowError(err instanceof Error ? err.message : t("disconnectFailed"));
      setPending(false);
    }
  }, [connection.id, onChanged, t]);

  const handleLeave = useCallback(async () => {
    setPending(true);
    setRowError(null);
    try {
      const res = await fetch(
        `/api/social-connections/shares?connection_id=${encodeURIComponent(connection.id)}`,
        { method: "DELETE", credentials: "include" },
      );
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || t("failedStatus", { status: res.status }));
      }
      onChanged();
    } catch (err) {
      setRowError(err instanceof Error ? err.message : t("leaveFailed"));
      setPending(false);
    }
  }, [connection.id, onChanged, t]);

  return (
    <li className="border border-border rounded-lg bg-background">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5">
        {/* Avatar / icon */}
        {connection.avatar_url && !avatarFailed ? (
          // biome-ignore lint/a11y/noNoninteractiveElementInteractions: onError only swaps in the initials fallback when the avatar fails to load; not a user interaction
          <img
            src={proxiedAvatarUrl(connection.avatar_url, connection.display_name)}
            alt=""
            className="w-9 h-9 rounded-full shrink-0 object-cover bg-background-tertiary"
            referrerPolicy="no-referrer"
            onError={() => setAvatarFailed(true)}
          />
        ) : (
          <span
            className="w-9 h-9 rounded-full shrink-0 flex items-center justify-center text-1 font-bold"
            style={badge}
          >
            {initial}
          </span>
        )}

        {/* Info */}
        <div className="flex flex-col min-w-0 flex-1 basis-48">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="max-w-full text-1 font-medium text-text-primary truncate">
              {connection.display_name || t("unknown")}
            </span>
            <span
              className="text-9px font-semibold px-1.5 py-0.5 rounded-full capitalize whitespace-nowrap"
              style={badge}
            >
              {connection.platform}
            </span>
            {!isOwner && (
              <span className="text-9px font-medium px-1.5 py-0.5 rounded-full bg-amber-9/15 text-amber-11 whitespace-nowrap">
                {t("sharedWithYou")}
              </span>
            )}
            {(() => {
              // The service that posts to this account, never guessed from a location id:
              // Upload-Post accounts carry a workspace id too.
              // The API names it (`publisher`, `source`) and says whether the account is the person's own (`own_account`).
              if (typedIn) {
                return <span className="text-9px font-medium px-1.5 py-0.5 rounded-full whitespace-nowrap bg-gray-9/15 text-text-secondary">{t("notConnected")}</span>;
              }
              const publisher = connection.publisher ?? "";
              const service = connection.source || publisher;
              const own = connection.own_account ?? connection.hosting === "own";
              return (
                <span
                  data-posting-service={publisher}
                  data-own-account={own ? "" : undefined}
                  title={own ? t("viaOwnTitle", { service }) : t("viaOursTitle", { service })}
                  className={`text-9px font-medium px-1.5 py-0.5 rounded-full whitespace-nowrap ${
                    own ? "bg-emerald-9/15 text-emerald-11" : "bg-gray-9/15 text-text-muted"
                  }`}
                >
                  {own ? t("viaOwn", { service }) : t("viaOurs", { service })}
                </span>
              );
            })()}
          </div>
          {profileHref ? (
            <a
              href={profileHref}
              target="_blank"
              rel="noopener noreferrer"
              className="text-10px text-primary/90 truncate hover:underline inline-flex items-center gap-1"
            >
              {connection.profile_url!.replace(/^https?:\/\/(www\.)?/, "")}
              <ExternalLink size={9} />
            </a>
          ) : (
            <span className="text-10px text-text-muted">
              {t("noProfileLink")}
            </span>
          )}
        </div>

        {/* Date connected */}
        <span className="text-10px text-text-muted whitespace-nowrap shrink-0 hidden sm:block">
          {formatDate(connection.created_at, locale)}
        </span>

        {/* Actions */}
        {isOwner ? (
          <div className="ml-auto flex items-center gap-1.5 shrink-0">
            {typedIn ? null : <button
              type="button"
              onClick={() => setShowManage((v) => !v)}
              className={`text-10px px-2.5 py-1 rounded-md border whitespace-nowrap transition-colors inline-flex items-center gap-1 ${
                showManage
                  ? "bg-primary/15 text-primary border-primary/40"
                  : "border-border text-text-secondary hover:text-text-primary hover:bg-background-elevated"
              }`}
              title={t("manageTitle")}
            >
              <Users size={11} />
              {showManage ? t("close") : t("manage")}
            </button>}
            <button
              type="button"
              onClick={handleDisconnect}
              disabled={pending}
              className="text-10px px-2.5 py-1 rounded-md border border-border text-red-11 hover:bg-red-10/10 disabled:opacity-40 whitespace-nowrap"
            >
              {pending ? "…" : typedIn ? t("remove") : t("disconnect")}
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={handleLeave}
            disabled={pending}
            className="text-10px px-2.5 py-1 rounded-md border border-border text-text-secondary hover:bg-background-elevated disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            {pending ? "…" : t("leave")}
          </button>
        )}
      </div>

      {rowError && (
        <p className="px-3 pb-2 text-10px text-red-11">{rowError}</p>
      )}

      {showManage && isOwner && <ManageUsersPanel connectionId={connection.id} />}
    </li>
  );
}

function ManageUsersPanel({ connectionId }: { connectionId: string }) {
  const [shares, setShares] = useState<ShareEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [identifier, setIdentifier] = useState("");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [addOk, setAddOk] = useState(false);
  const t = useTranslations("socialAccounts.manageUsers");

  const fetchShares = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(
        `/api/social-connections/shares?connection_id=${encodeURIComponent(connectionId)}`,
        { credentials: "include" },
      );
      const data = await res.json().catch(() => ({}));
      setShares((data.shares as ShareEntry[]) ?? []);
    } catch {
      /* ignore */
    } finally {
      setLoading(false);
    }
  }, [connectionId]);

  useEffect(() => {
    fetchShares();
  }, [fetchShares]);

  const handleAdd = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!identifier.trim()) return;
      setAdding(true);
      setAddError(null);
      setAddOk(false);
      try {
        const res = await fetch("/api/social-connections/shares", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ connectionId, userIdentifier: identifier.trim() }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || t("failedStatus", { status: res.status }));
        }
        setIdentifier("");
        setAddOk(true);
        setTimeout(() => setAddOk(false), 2000);
        fetchShares();
      } catch (err) {
        setAddError(err instanceof Error ? err.message : t("addFailed"));
      } finally {
        setAdding(false);
      }
    },
    [connectionId, identifier, fetchShares, t],
  );

  const removal = useUndoableRemoval({
    onCommitted: () => void fetchShares(),
    onError: (message) => {
      setAddError(message);
      void fetchShares();
    },
  });

  const handleRemove = (share: ShareEntry) => {
    setAddError(null);
    removal.schedule(
      `share:${share.id}`,
      share.user_name,
      removalRequest(`/api/social-connections/shares?id=${encodeURIComponent(share.id)}`),
    );
  };

  const shownShares = shares.filter((s) => !removal.isPending(`share:${s.id}`));

  return (
    <div className="border-t border-border px-3 py-3 bg-background-tertiary/30">
      <h4 className="text-10px font-semibold text-text-secondary mb-2 uppercase tracking-wide">
        {t("heading")}
      </h4>

      <form onSubmit={handleAdd} className="flex items-center gap-2 mb-2">
        <input
          type="text"
          value={identifier}
          onChange={(e) => setIdentifier(e.target.value)}
          placeholder={t("emailPlaceholder")}
          className="flex-1 text-11px px-2.5 py-1.5 rounded-md border border-border bg-background text-text-primary placeholder:text-text-muted focus:outline-none focus:border-primary transition-colors"
        />
        <button
          type="submit"
          disabled={adding}
          className="text-11px px-3 py-1.5 rounded-md bg-primary text-primary-foreground hover:bg-primary/80 disabled:opacity-40 whitespace-nowrap inline-flex items-center gap-1"
        >
          {adding ? <Loader2 size={11} className="animate-spin" /> : <Plus size={11} />}
          {t("add")}
        </button>
      </form>

      {addError && <p className="text-10px text-red-11 mb-2">{addError}</p>}
      {addOk && (
        <p className="text-10px text-green-11 mb-2">{t("added")}</p>
      )}

      <div className="mb-2">
        <RemovalUndoBar
          removal={removal}
          className="flex items-center justify-between gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-11px text-text-primary"
        />
      </div>

      {loading ? (
        <p className="text-11px text-text-muted italic">{t("loading")}</p>
      ) : shownShares.length === 0 ? (
        <p className="text-11px text-text-muted italic">
          {t("empty")}
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {shownShares.map((s) => (
            <li
              key={s.id}
              className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md border border-border bg-background"
            >
              <div className="flex flex-col min-w-0">
                <span className="text-11px font-medium text-text-primary truncate">
                  {s.user_name}
                </span>
                {s.user_email && (
                  <span className="text-10px text-text-muted truncate">
                    {s.user_email}
                  </span>
                )}
              </div>
              <ConfirmRemoveButton
                title={t("removeTitle", { name: s.user_name })}
                onConfirm={() => handleRemove(s)}
                className="text-10px px-2 py-1 rounded border border-border text-red-11 hover:bg-red-10/10 disabled:opacity-40 whitespace-nowrap"
                promptClassName="text-10px text-text-muted"
                confirmClassName="text-10px px-2 py-1 rounded bg-red-9 text-white hover:bg-red-10"
                cancelClassName="text-10px px-2 py-1 rounded text-text-muted hover:text-text-primary"
              >
                {t("remove")}
              </ConfirmRemoveButton>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ShareableLink({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  const t = useTranslations("socialAccounts.shareableLink");

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      const input = document.createElement("input");
      input.value = url;
      document.body.appendChild(input);
      input.select();
      document.execCommand("copy");
      document.body.removeChild(input);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [url]);

  return (
    <div data-tour="social-shareable-link" className="flex items-center gap-2 border border-border rounded-lg px-3 py-2 bg-background">
      <span className="text-10px text-text-muted shrink-0">{t("label")}</span>
      <span className="text-10px text-text-secondary font-mono truncate flex-1 select-all">
        {url}
      </span>
      <button
        type="button"
        onClick={handleCopy}
        className="text-10px px-2.5 py-1 rounded-md border border-border text-text-secondary hover:text-text-primary hover:bg-background-elevated shrink-0 whitespace-nowrap inline-flex items-center gap-1"
      >
        {copied ? <Check size={11} /> : <Copy size={11} />}
        {copied ? t("copied") : t("copy")}
      </button>
    </div>
  );
}

export default SocialAccountsPanel;
