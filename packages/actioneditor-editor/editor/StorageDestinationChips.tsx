/**
 * StorageDestinationChips — Shared component for toggling upload destinations.
 *
 * Renders the list of available storage destinations (GHL locations,
 * App Storage / My Files, this computer) from the project-media-store, grouped
 * by type. Each destination is a toggleable chip.
 *
 * Used in: the Inspector (project assets and Media Source) and the Toolbar
 * export dropdown.
 */

import React from "react";
import { HardDrive, Check } from "lucide-react";
import { useTranslations } from "use-intl";
import { useProjectMediaStore, type StorageDestination } from "../stores/project-media-store";

/** Color + icon config per destination type */
const TYPE_STYLES: Record<StorageDestination["type"], { color: string; group: "highLevel" | "appStorage" | "thisComputer" }> = {
  ghl: { color: "text-orange-11", group: "highLevel" },
  "app-storage": { color: "text-green-11", group: "appStorage" },
  local: { color: "text-sky-11", group: "thisComputer" },
};

interface StorageDestinationChipsProps {
  /** Section heading text (defaults to "Save imports to") */
  heading?: string;
  /** Compact mode uses smaller padding — for export dropdown */
  compact?: boolean;
}

export const StorageDestinationChips: React.FC<StorageDestinationChipsProps> = ({
  heading,
  compact = false,
}) => {
  const t = useTranslations("pipelineSources.storageChips");
  // Built-in destinations carry an English label in the store; name them in the UI language.
  const destLabel = (dest: StorageDestination) =>
    dest.type === "local"
      ? t("labels.thisComputer")
      : dest.type === "app-storage" && dest.label === "My Files"
        ? t("labels.myFiles")
        : dest.label;
  const { storageDestinations, toggleStorageDestination, ensureStorageDestinations } =
    useProjectMediaStore();

  // Connected GHL locations only appear once they are fetched,
  // and the host publishes the URLs they need a tick after mount.
  React.useEffect(() => {
    ensureStorageDestinations();
    const t = setTimeout(() => ensureStorageDestinations(), 400);
    return () => clearTimeout(t);
  }, [ensureStorageDestinations]);

  // Group destinations by type for section headers
  const grouped = React.useMemo(() => {
    const groups: Array<{ type: StorageDestination["type"]; label: string; items: StorageDestination[] }> = [];
    const typeOrder: StorageDestination["type"][] = ["ghl", "app-storage", "local"];

    for (const type of typeOrder) {
      const items = storageDestinations.filter((d) => d.type === type);
      if (items.length > 0) {
        groups.push({ type, label: t(`groups.${TYPE_STYLES[type].group}`), items });
      }
    }
    return groups;
  }, [storageDestinations, t]);

  if (storageDestinations.length === 0) return null;

  return (
    <div className={compact ? "" : "mt-3 pt-3 border-t border-border"}>
      <div className="flex items-center gap-1.5 mb-2">
        <HardDrive size={11} className="text-text-muted" />
        <span className="text-10px font-medium text-text-muted uppercase tracking-wider">
          {heading ?? t("saveImportsTo")}
        </span>
      </div>

      <div className="space-y-2">
        {grouped.map(({ type, label, items }) => (
          <div key={type}>
            {/* Show group header only if there are multiple groups or multiple items */}
            {(grouped.length > 1 || items.length > 1) && (
              <p className={`text-9px font-medium mb-1 ${TYPE_STYLES[type].color} opacity-70 uppercase tracking-wider`}>
                {label}
              </p>
            )}
            <div className="flex flex-wrap gap-1.5">
              {items.map((dest) => (
                <button
                  key={dest.id}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    toggleStorageDestination(dest.id);
                  }}
                  className={`flex items-center gap-1 px-2 py-1 rounded-md text-10px font-medium transition-all border ${
                    dest.enabled
                      ? "bg-primary/15 border-primary/40 text-primary"
                      : "bg-background-tertiary border-border text-text-muted hover:border-text-secondary"
                  }`}
                  title={dest.enabled ? t("dontSaveTo", { label: destLabel(dest) }) : t("saveTo", { label: destLabel(dest) })}
                >
                  <div
                    className={`w-2 h-2 rounded-full ${
                      dest.enabled ? "bg-primary" : "bg-text-muted/30"
                    }`}
                  />
                  {destLabel(dest)}
                  {dest.enabled && <Check size={9} className="text-primary" />}
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};

export default StorageDestinationChips;
