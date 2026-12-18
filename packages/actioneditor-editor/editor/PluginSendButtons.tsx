import React, { useState, useSyncExternalStore } from "react";
import { Check, Loader2, Send } from "lucide-react";
import { useTranslations } from "use-intl";
import { getPluginExportDestinations, type PluginExportDestination, subscribePluginExportDestinations } from "../services/plugins/export-destinations";

const NONE: readonly PluginExportDestination[] = Object.freeze([]);

type RowState = { state: "sending" } | { state: "sent" } | { state: "failed"; error: string | null };

/**
 * In the desktop app's bundled editor only: one "Send to…" row for each
 * export destination a running plugin answers (`exports.onSend`).
 * A click hands the plugin a handle for the
 * exported file, never the file; the plugin passes the handle to `fetch` and
 * the app sends the bytes. What the plugin answers is shown under its row.
 * Renders nothing where no plugin offers a destination.
 */
export const PluginSendButtons: React.FC<{ blob: Blob; filename: string }> = ({ blob, filename }) => {
  const t = useTranslations("plugins.exportSend");
  const destinations = useSyncExternalStore(subscribePluginExportDestinations, getPluginExportDestinations, () => NONE);
  const [rows, setRows] = useState<Record<string, RowState>>({});

  if (!destinations.length) return null;

  const send = async (destination: PluginExportDestination) => {
    if (rows[destination.key]?.state === "sending") return;
    setRows((prev) => ({ ...prev, [destination.key]: { state: "sending" } }));
    const answer = await destination.send(blob, filename);
    setRows((prev) => ({ ...prev, [destination.key]: answer.ok ? { state: "sent" } : { state: "failed", error: answer.error } }));
  };

  return (
    <div data-plugin-send className="space-y-2">
      <p className="text-10px font-medium text-text-muted uppercase tracking-wider">{t("heading")}</p>
      {destinations.map((destination) => {
        const row = rows[destination.key];
        return (
          <div key={destination.key} data-plugin-send-row={destination.key} className="space-y-1">
            <button
              type="button"
              onClick={() => void send(destination)}
              disabled={row?.state === "sending"}
              aria-label={t("sendLabel", { label: destination.label, name: destination.pluginName })}
              className="w-full min-h-10 px-3 py-1.5 rounded-lg border border-border bg-background-tertiary hover:bg-background-elevated disabled:opacity-60 text-2 font-medium text-text-primary flex items-center justify-center gap-2"
            >
              {row?.state === "sending" ? (
                <Loader2 size={14} className="animate-spin" aria-hidden="true" />
              ) : row?.state === "sent" ? (
                <Check size={14} aria-hidden="true" />
              ) : (
                <Send size={14} aria-hidden="true" />
              )}
              <span className="min-w-0 break-words">{destination.label}</span>
            </button>
            <p className="text-11px text-text-muted text-center" role="status" aria-live="polite" data-plugin-send-state={row?.state ?? "idle"}>
              {row?.state === "sending"
                ? t("sending")
                : row?.state === "sent"
                  ? t("sent")
                  : row?.state === "failed"
                    ? row.error
                      ? t("failed", { error: row.error })
                      : t("noAnswer")
                    : t("byPlugin", { name: destination.pluginName })}
            </p>
          </div>
        );
      })}
    </div>
  );
};
