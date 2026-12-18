import { getClipKind, upgradeClipData, type ClipKindField, type PluginClipKind } from "@actioneditor/core";
import { useTranslations } from "use-intl";
import React, { useId, useMemo } from "react";
import { joinColor, splitColor } from "../../plugins/clip-color";
import { useClipKindText } from "../../plugins/clip-kind-text";
import { useEngineStore } from "../../stores/engine-store";
import { useProjectStore } from "../../stores/project-store";

interface PluginClipSectionProps {
  clipId: string;
}

/** `#rrggbb00` and `#rgb0` are "none". */
const isNone = (value: unknown) =>
  typeof value === "string" && /^#(?:[0-9a-f]{3}0|[0-9a-f]{6}00)$/i.test(value);

const NONE = "#00000000";

const inputClass =
  "px-2 py-1 text-10px text-text-primary bg-background-tertiary border border-border rounded outline-none focus:border-primary";

/**
 * The settings of a clip drawn by a clip kind,
 * built from the kind's field list. Placement, timing and opacity are the
 * ordinary graphics controls above. A clip whose kind is not installed is
 * locked: it can be moved, trimmed and deleted, and its settings are kept as
 * they are for whoever has the kind.
 */
export const PluginClipSection: React.FC<PluginClipSectionProps> = ({ clipId }) => {
  const t = useTranslations("inspector.pluginClip");
  const text = useClipKindText();
  const getGraphicsEngine = useEngineStore((state) => state.getGraphicsEngine);
  const updatePluginClip = useProjectStore((state) => state.updatePluginClip);
  const modifiedAt = useProjectStore((state) => state.project.modifiedAt);
  const uid = useId();

  const clip = useMemo(
    // biome-ignore lint/correctness/useExhaustiveDependencies: the engine is a
    // singleton; modifiedAt is the signal that its contents changed.
    () => getGraphicsEngine()?.getPluginClip(clipId),
    [clipId, getGraphicsEngine, modifiedAt],
  );
  if (!clip) return null;

  const kind = getClipKind(clip.kind);
  if (!kind) {
    return (
      <div className="space-y-2" role="status">
        <p className="text-10px font-medium text-text-primary">{t("missingTitle")}</p>
        <p className="text-9px text-text-muted">{t("missingBody", { kind: clip.kind })}</p>
      </div>
    );
  }

  const data = upgradeClipData(kind, clip).data as Record<string, unknown>;
  const set = (key: string, value: unknown) => updatePluginClip(clipId, { data: { [key]: value } });

  return (
    <div className="space-y-3">
      <p className="text-9px text-text-muted">{text.label(kind.kind)}</p>
      {kind.fields.map((field) => (
        <FieldRow
          key={field.key}
          id={`${uid}-${field.key}`}
          kind={kind}
          field={field}
          value={data[field.key]}
          label={text.field(kind, field)}
          optionLabel={(value, fallback) => text.option(kind, field, value, fallback)}
          noneLabel={t("none")}
          opacityLabel={t("opacity")}
          opacityName={t("opacityOf", { label: text.field(kind, field) })}
          onChange={(value) => set(field.key, value)}
        />
      ))}
    </div>
  );
};

const FieldRow: React.FC<{
  id: string;
  kind: PluginClipKind<any>;
  field: ClipKindField;
  value: unknown;
  label: string;
  optionLabel: (value: string, fallback: string) => string;
  noneLabel: string;
  opacityLabel: string;
  opacityName: string;
  onChange: (value: unknown) => void;
}> = ({ id, field, value, label, optionLabel, noneLabel, opacityLabel, opacityName, onChange }) => {
  const labelEl = (
    <label htmlFor={id} className="text-10px text-text-secondary shrink-0">
      {label}
    </label>
  );
  switch (field.type) {
    case "number":
      return (
        <div className="flex items-center justify-between gap-2">
          {labelEl}
          <div className="flex items-center gap-1">
            <input
              id={id}
              type="number"
              min={field.min}
              max={field.max}
              step={field.step ?? 1}
              value={typeof value === "number" ? value : ""}
              onChange={(event) => {
                const n = Number.parseFloat(event.target.value);
                if (Number.isFinite(n)) onChange(n);
              }}
              className={`w-20 font-mono text-right ${inputClass}`}
            />
            {field.unit && <span className="text-10px text-text-muted w-4">{field.unit}</span>}
          </div>
        </div>
      );
    case "text":
      return (
        <div className="space-y-1">
          {labelEl}
          <input
            id={id}
            type="text"
            maxLength={field.maxLength}
            value={typeof value === "string" ? value : ""}
            onChange={(event) => onChange(event.target.value)}
            className={`w-full ${inputClass}`}
          />
        </div>
      );
    case "boolean":
      return (
        <div className="flex items-center justify-between gap-2">
          {labelEl}
          <input
            id={id}
            type="checkbox"
            checked={value === true}
            onChange={(event) => onChange(event.target.checked)}
            className="accent-primary"
          />
        </div>
      );
    case "color": {
      const none = isNone(value);
      const { hex, alpha } = splitColor(value);
      // Turning "none" off brings the colour back opaque; the slider sets it from there.
      const percent = none ? 100 : Math.round(alpha * 100);
      return (
        <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          {labelEl}
          <div className="flex items-center gap-2">
            {field.allowNone && (
              <label className="flex items-center gap-1 text-9px text-text-muted">
                <input
                  type="checkbox"
                  checked={none}
                  onChange={(event) => onChange(event.target.checked ? NONE : joinColor(hex, 1))}
                  className="accent-primary"
                />
                {noneLabel}
              </label>
            )}
            <input
              id={id}
              type="color"
              value={hex}
              disabled={none}
              onChange={(event) => onChange(joinColor(event.target.value, alpha))}
              className="w-6 h-6 rounded border border-border cursor-pointer bg-transparent disabled:opacity-40"
            />
          </div>
        </div>
        {!none && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-9px text-text-muted shrink-0" aria-hidden="true">
              {opacityLabel}
            </span>
            <input
              type="range"
              min={field.allowNone ? 0 : 5}
              max={100}
              step={5}
              value={percent}
              aria-label={opacityName}
              aria-valuetext={`${percent}%`}
              onChange={(event) => onChange(joinColor(hex, Number(event.target.value) / 100))}
              className="min-w-0 flex-1 accent-primary"
            />
            <span className="text-9px text-text-muted font-mono w-8 text-right" aria-hidden="true">
              {percent}%
            </span>
          </div>
        )}
        </div>
      );
    }
    case "choice":
      return (
        <div className="flex items-center justify-between gap-2">
          {labelEl}
          <select
            id={id}
            value={typeof value === "string" ? value : ""}
            onChange={(event) => onChange(event.target.value)}
            className={`min-w-0 w-32 truncate ${inputClass}`}
          >
            {field.options.map((option) => (
              <option key={option.value} value={option.value}>
                {optionLabel(option.value, option.label)}
              </option>
            ))}
          </select>
        </div>
      );
  }
};
