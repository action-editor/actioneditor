"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  MonitorSmartphone,
  Laptop,
  Smartphone,
  Tablet,
  Monitor,
  RefreshCw,
  Loader2,
  AlertTriangle,
} from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import { useLocale, useTranslations } from "use-intl";
import { getEditorHost } from "@/packages/editor-host";
import { getPersistentDeviceId } from "@/lib/device/persistent-id";
import { useWorkLabels } from "@/lib/i18n/use-work-labels";
import { GuestSignupCard, useGuestSession } from "./GuestSignupCard";

interface DeviceEntry {
  deviceId: string;
  userAgent: string | null;
  topic: string | null;
  isGenerating: boolean;
  activity: string | null;
  connectedAt: string;
  lastSeenAt: string;
  disconnectedAt: string | null;
  active: boolean;
}

type Translate = ReturnType<typeof useTranslations<"apiKeys">>;

interface ParsedDevice {
  label: string;
  kind: "mobile" | "tablet" | "laptop" | "desktop";
}

// Best-effort user-agent parsing into a friendly "Browser on OS" label plus a
// coarse device kind used to pick an icon. Intentionally lightweight — this is
// display-only.
function parseUserAgent(ua: string | null, t: Translate): ParsedDevice {
  if (!ua) return { label: t("devices.unknownDevice"), kind: "desktop" };

  const isTablet = /iPad|Tablet/i.test(ua);
  const isMobile = !isTablet && /Mobi|Android|iPhone|iPod/i.test(ua);

  let os = t("devices.unknownOs");
  if (/iPhone|iPod/i.test(ua)) os = "iPhone";
  else if (/iPad/i.test(ua)) os = "iPad";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/Windows/i.test(ua)) os = "Windows";
  else if (/Mac OS X|Macintosh/i.test(ua)) os = "macOS";
  else if (/CrOS/i.test(ua)) os = "ChromeOS";
  else if (/Linux/i.test(ua)) os = "Linux";

  let browser = t("devices.browser");
  if (/Edg\//i.test(ua)) browser = "Edge";
  else if (/OPR\/|Opera/i.test(ua)) browser = "Opera";
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = "Chrome";
  else if (/Firefox\//i.test(ua)) browser = "Firefox";
  else if (/Safari\//i.test(ua) && /Version\//i.test(ua)) browser = "Safari";

  const kind: ParsedDevice["kind"] = isTablet
    ? "tablet"
    : isMobile
      ? "mobile"
      : os === "macOS" || os === "Windows" || os === "Linux" || os === "ChromeOS"
        ? "laptop"
        : "desktop";

  return { label: t("devices.deviceLabel", { browser, os }), kind };
}

function DeviceIcon({ kind }: { kind: ParsedDevice["kind"] }) {
  const cls = "w-5 h-5 text-text-secondary shrink-0";
  if (kind === "mobile") return <Smartphone className={cls} />;
  if (kind === "tablet") return <Tablet className={cls} />;
  if (kind === "laptop") return <Laptop className={cls} />;
  return <Monitor className={cls} />;
}

function formatRelative(iso: string, t: Translate, locale: string): string {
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

interface DevicesPanelProps {
  isOpen: boolean;
  onClose: () => void;
  /** Render inside another dialog. Skip this panel's own Dialog. */
  embedded?: boolean;
}

export const DevicesPanel: React.FC<DevicesPanelProps> = ({ isOpen, onClose, embedded = false }) => {
  // A guest is signed in nowhere: the sign-up card stands in for the list.
  const guest = useGuestSession();
  const t = useTranslations("apiKeys");
  const { message } = useWorkLabels();
  const locale = useLocale();
  const [devices, setDevices] = useState<DeviceEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [thisDeviceId, setThisDeviceId] = useState<string>("");

  useEffect(() => {
    if (typeof window !== "undefined") setThisDeviceId(getPersistentDeviceId());
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/presence", { credentials: "include" });
      if (!res.ok) throw new Error(t("devices.errors.requestFailed", { status: res.status }));
      const data = (await res.json()) as { devices?: DeviceEntry[] };
      setDevices(data.devices ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("devices.errors.load"));
      setDevices(null);
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (isOpen && getEditorHost().libraries.account) load();
  }, [isOpen, load]);

  if (!embedded && !isOpen) return null;

  const count = devices?.length ?? 0;

  const panel = (
    <>
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-border">
          <div className="flex items-center gap-2">
            <MonitorSmartphone size={16} className="text-primary" />
            {embedded ? (
              <h2 className="text-2 font-bold text-text-primary tracking-tight">
                {t("devices.title")}
              </h2>
            ) : (
              <DialogTitle className="text-2 font-bold text-text-primary tracking-tight">
                {t("devices.title")}
              </DialogTitle>
            )}
            {count > 0 && (
              <span className="text-10px font-semibold bg-primary/15 text-primary px-2 py-0.5 rounded-full">
                {t("devices.deviceCount", { count })}
              </span>
            )}
          </div>
          {guest ? null : (
          <button
            type="button"
            onClick={() => load()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 text-11px font-medium px-2.5 py-1 rounded-lg border border-border text-text-secondary hover:text-text-primary hover:border-primary/50 transition-colors disabled:opacity-50"
            title={t("devices.refresh")}
          >
            <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
            {t("devices.refresh")}
          </button>
          )}
        </div>

        {guest ? (
          <GuestSignupCard
            panel="devices"
            icon={MonitorSmartphone}
            name={t("devices.guest.name")}
            title={t("devices.guest.title")}
            body={t("devices.guest.body")}
            need={t("devices.guest.need")}
          />
        ) : (
        <>
        <p className="px-5 pt-3 text-11px text-text-muted">
          {t("devices.intro")}
        </p>

        {/* Body */}
        <div className="max-h-[55vh] overflow-y-auto px-5 py-3 custom-scrollbar flex flex-col gap-2">
          {loading && !devices && (
            <div className="flex items-center justify-center gap-2 py-10 text-text-muted text-2">
              <Loader2 size={16} className="animate-spin" />
              {t("devices.loading")}
            </div>
          )}

          {error && (
            <div className="flex items-center gap-2 py-6 px-3 text-2 text-amber-11">
              <AlertTriangle size={16} className="shrink-0" />
              {error}
            </div>
          )}

          {devices && devices.length === 0 && !loading && (
            <div className="py-10 text-center text-2 text-text-muted">
              {t("devices.empty")}
            </div>
          )}

          {devices?.map((device) => {
            const parsed = parseUserAgent(device.userAgent, t);
            const isThis = device.deviceId === thisDeviceId;
            return (
              <div
                key={device.deviceId}
                className="flex items-center gap-3 rounded-xl border border-border bg-background/40 px-3 py-2.5"
              >
                <DeviceIcon kind={parsed.kind} />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-2 font-medium text-text-primary truncate">
                      {parsed.label}
                    </span>
                    {isThis && (
                      <span className="text-10px font-semibold bg-primary/15 text-primary px-1.5 py-0.5 rounded-full shrink-0">
                        {t("devices.thisDevice")}
                      </span>
                    )}
                  </div>
                  <div className="text-11px truncate">
                    {device.active && device.activity ? (
                      <span className="text-emerald-11 font-medium">{message(device.activity)}</span>
                    ) : (
                      <span className="text-text-muted">
                        {device.active ? t("devices.active") : t("devices.lastSeen", { time: formatRelative(device.lastSeenAt, t, locale) })}
                      </span>
                    )}
                    <span className="text-text-muted">
                      {" · "}
                      {t("devices.connected", { time: formatRelative(device.connectedAt, t, locale) })}
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <span
                    className={`size-2 rounded-full ${
                      device.activity || device.isGenerating
                        ? "bg-emerald-9 animate-pulse"
                        : device.active
                          ? "bg-emerald-9"
                          : "bg-text-muted/50"
                    }`}
                    title={device.active ? t("devices.active") : t("devices.offline")}
                  />
                </div>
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
      <div data-tour="devices-panel" className="bg-background-secondary">
        {panel}
      </div>
    );
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        data-tour="devices-panel"
        className="max-w-lg p-0 gap-0 top-[10vh] translate-y-0 bg-background-secondary border-border rounded-2xl overflow-hidden"
        hideCloseButton
      >
        {panel}
      </DialogContent>
    </Dialog>
  );
};

export default DevicesPanel;
