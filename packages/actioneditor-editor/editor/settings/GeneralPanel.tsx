import React, { useEffect, useState } from "react";
import { Switch, Input, Label } from "@actioneditor/ui";
import { useLocale, useTranslations } from "use-intl";
import { LanguageSelect } from "@/components/language-select";
import { NewsletterToggle } from "@/components/newsletter-toggle";
import { GoalsSetting } from "../GoalsPicker";
import { autoSaveManager } from "../../services/auto-save";
import { useSettingsStore } from "../../stores/settings-store";
import { useProjectStore } from "../../stores/project-store";
import { useUIStore } from "../../stores/ui-store";

const MIN_CANVAS_DIMENSION = 16;
/** Common maximum GPU texture dimension; beyond this the compositor can't allocate. */
const MAX_CANVAS_DIMENSION = 16384;

/** 1 also saves a few seconds after each change (`saveAfterChange`, stores/project-store/history-slice.ts). */
const AUTO_SAVE_MINUTES = [1, 2, 5, 10, 15, 30] as const;

/**
 * A raw numeric input can yield NaN (empty) or a negative, both of which would
 * otherwise reach `updateSettings` and be used as resize divisors.
 */
const clampCanvasDimension = (raw: string, current: number): number => {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < MIN_CANVAS_DIMENSION) return current;
  return Math.min(parsed, MAX_CANVAS_DIMENSION);
};

export const GeneralPanel: React.FC = () => {
  const { autoSave, autoSaveInterval, setAutoSave, setAutoSaveInterval } =
    useSettingsStore();
  const guest = useUIStore((s) => s.sessionMode === "guest");
  const t = useTranslations("editorSettings.general");
  const tAccount = useTranslations("accountSettings");
  const locale = useLocale();
  // When the project was last saved where it lives, by a tick or by hand.
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(() => autoSaveManager.getLastProjectSavedAt());
  useEffect(() => {
    const onSaved = (data?: unknown) => {
      if ((data as { projectSaved?: boolean } | undefined)?.projectSaved) setLastSavedAt(Date.now());
    };
    autoSaveManager.on("saved", onSaved);
    const tick = window.setInterval(() => setLastSavedAt(autoSaveManager.getLastProjectSavedAt()), 15_000);
    return () => {
      autoSaveManager.off("saved", onSaved);
      window.clearInterval(tick);
    };
  }, []);

  const { project, updateSettings } = useProjectStore();

  return (
    <div className="space-y-6 pb-4">
      {/* Language of the app's own text (menus, settings, buttons). */}
      <div className="space-y-4">
        <h3 className="text-2 font-medium text-text-primary">{t("language")}</h3>
        <LanguageSelect hideLabel />
      </div>

      <div className="h-px bg-border" />

      {/* What the person wants from the app: asked once on the first visit, changed here. */}
      {!guest && (
        <>
          <GoalsSetting />
          <div className="h-px bg-border" />
        </>
      )}

      {/* The newsletter choice, as on /app/settings; an account's own, so not for guests. */}
      {!guest && (
        <>
          <div className="space-y-2">
            <h3 className="text-2 font-medium text-text-primary">{tAccount("emailUpdates")}</h3>
            <p className="text-1 text-text-muted">{tAccount("emailUpdatesHint")}</p>
            <NewsletterToggle />
          </div>

          <div className="h-px bg-border" />
        </>
      )}

      {/* Auto-save */}
      <div className="space-y-4">
        <h3 className="text-2 font-medium text-text-primary">{t("autoSave")}</h3>

        <div className="flex items-center justify-between">
          <div>
            <Label className="text-2 text-text-secondary">{t("enableAutoSave")}</Label>
            <p className="text-1 text-text-muted mt-0.5">
              {guest ? t("autoSaveHintGuest") : t("autoSaveHintAccount")}
            </p>
            {lastSavedAt ? (
              <p className="text-1 text-text-muted mt-0.5" data-autosave-last>
                {t("lastSaved", { time: new Date(lastSavedAt).toLocaleTimeString(locale) })}
              </p>
            ) : null}
          </div>
          <Switch checked={autoSave} onCheckedChange={setAutoSave} />
        </div>

        {autoSave && (
          <div className="flex items-center gap-3">
            <Label className="text-2 text-text-secondary whitespace-nowrap">
              {t("saveWhen")}
            </Label>
            <select
              value={autoSaveInterval}
              onChange={(e) => setAutoSaveInterval(Number(e.target.value))}
              className="h-9 rounded-md border border-input bg-background px-3 text-2 text-foreground"
            >
              {AUTO_SAVE_MINUTES.map((count) => (
                <option key={count} value={count}>
                  {count === 1 ? t("afterEachChange") : t("everyMinutes", { count })}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      <div className="h-px bg-border" />

      {/* Canvas Dimensions */}
      <div className="space-y-4">
        <h3 className="text-2 font-medium text-text-primary">{t("canvasSize")}</h3>
        <p className="text-1 text-text-muted">
          {t("aspectRatio", { ratio: (project.settings.width / project.settings.height).toFixed(2) })}
        </p>

        <div className="flex gap-2">
          {["1920x1080", "1080x1920", "1080x1080", "1280x720", "720x1280"].map((preset) => {
            const [w, h] = preset.split("x").map(Number);
            const isSelected = project.settings.width === w && project.settings.height === h;
            return (
              <button
                key={preset}
                onClick={() => updateSettings({ width: w, height: h })}
                className={`px-3 py-1.5 rounded text-10px transition-colors ${
                  isSelected
                    ? "bg-primary text-primary-foreground"
                    : "bg-background-tertiary border border-border text-text-secondary hover:text-text-primary"
                }`}
              >
                {preset}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <Label className="text-10px text-text-secondary">{t("widthShort")}</Label>
            <Input
              type="number"
              min={MIN_CANVAS_DIMENSION}
              max={MAX_CANVAS_DIMENSION}
              value={project.settings.width}
              onChange={(e) =>
                updateSettings({ width: clampCanvasDimension(e.target.value, project.settings.width) })
              }
              className="w-20 h-7 text-10px bg-background-tertiary border-border text-text-primary"
            />
          </div>
          <span className="text-10px text-text-muted">x</span>
          <div className="flex items-center gap-2">
            <Label className="text-10px text-text-secondary">{t("heightShort")}</Label>
            <Input
              type="number"
              min={MIN_CANVAS_DIMENSION}
              max={MAX_CANVAS_DIMENSION}
              value={project.settings.height}
              onChange={(e) =>
                updateSettings({ height: clampCanvasDimension(e.target.value, project.settings.height) })
              }
              className="w-20 h-7 text-10px bg-background-tertiary border-border text-text-primary"
            />
          </div>
        </div>
      </div>
    </div>
  );
};
