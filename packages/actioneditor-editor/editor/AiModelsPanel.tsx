import React, { useCallback, useEffect, useRef, useState } from "react";
import { RotateCcw, Check } from "lucide-react";
import { useTranslations } from "use-intl";
import { hydrateTaskPreferences, useSettingsStore } from "../stores/settings-store";
import { TASK_CATEGORIES } from "@/lib/llm/engine";
import { BrowserAiModelPicker } from "../components/browser-ai/BrowserAiModelPicker";
import { BrowserAiStatus } from "../components/browser-ai/BrowserAiStatus";
import { OwnModels } from "../components/browser-ai/OwnModels";
import { useUIStore } from "../stores/ui-store";
import {
  type BrowserAiPreference,
  INDEX_STILL_SEC_CHOICES,
} from "@/lib/browser-ai/browser-ai-preference";
import { NUDENET_CLOUD_LEVELS, type NudenetLevel } from "@/lib/vision/nudenet-policy";
import type { AccountRoutes } from "@/lib/browser-ai/account-route-fields";
import { getEditorHost } from "@/packages/editor-host";
import { plansOnSale } from "@/lib/plan/tiers";
import { requestSignup } from "@/lib/plan/upgrade-offers";
import { useMachineState, useRunOnContext } from "../components/RunOnChoice";
import { DeviceRoutes } from "./settings/DeviceRoutes";
import { GenerationRoutes } from "./settings/GenerationRoutes";
import { MachineRoutes } from "./settings/MachineRoutes";

// ─── Where work runs ─────────────────────────────────────────────────────────

const selectClass =
  "text-11px rounded-md border border-border bg-background px-2 py-1 text-text-primary focus:outline-none focus:border-primary/60";

/** Keys under `aiModels.whereWorkRuns.nudenetLevels`. */
const NUDENET_LEVEL_KEY: Record<NudenetLevel, "off" | "standard" | "strict"> = {
  off: "off",
  default: "standard",
  strict: "strict",
};

/**
 * Where each kind of work runs: this device, our cloud, or the default rule.
 * Cloud choices show only on a plan with cloud processing; a plan without it
 * runs these on this device, and the rows say so instead of offering a lock,
 * with the ways out: a plan (or a free account, for a guest) and the person's
 * own GPU machine on AWS (Settings → My GPU).
 * The routes and the cloud nudity level are the account's (`setRoutes`): a
 * change here reaches every browser the user signs in from.
 */
const WhereWorkRuns: React.FC<{
  pref: BrowserAiPreference;
  setPref: (pref: BrowserAiPreference) => void;
  setRoutes: (routes: AccountRoutes) => void;
}> = ({ pref, setPref, setRoutes }) => {
  const features = useUIStore((s) => s.capabilities.features);
  const enforced = useUIStore((s) => s.capabilities.enforced);
  const cloud = !enforced || features === null || features.includes("cloud_compute");
  const comfyPlan = features?.includes("comfy") === true;
  const openSettings = useSettingsStore((s) => s.openSettings);
  const signUp = getEditorHost().identity.promptForAccount;
  // The person's own GPU machine, connected in this browser for AI images and video.
  const machine = useMachineState();
  // Inside the desktop app or the AWS editor: captions and the language model run on the machine.
  const { onMachine } = useRunOnContext();
  const t = useTranslations("aiModels.whereWorkRuns");
  return (
    <div className="rounded-xl border border-border bg-background-secondary/60 p-4" data-testid="where-work-runs">
      <h3 className="text-2 font-semibold text-text-primary mb-1">{t("title")}</h3>
      <p className="text-11px text-text-muted mb-3">
        {cloud
          ? t("introCloud")
          : signUp
            ? t("introGuest")
            : plansOnSale()
              ? t("introNoCloud")
              : t("introNoCloudNoPlans")}
      </p>
      {/* No upgrade button while no plan is on sale (lib/plan/tiers.ts UPGRADE_TIERS); a guest still gets Sign up. */}
      {!cloud && (signUp || plansOnSale()) && (
        <div className="flex flex-wrap items-center gap-2 mb-3">
          <button
            type="button"
            className="text-11px rounded-md bg-primary px-2.5 py-1 font-medium text-primary-foreground hover:bg-primary/90"
            onClick={() => (signUp ? requestSignup("cloud_compute", "cloud") : openSettings("plan"))}
          >
            {signUp ? t("signUpFree") : t("upgradeForCloud")}
          </button>
        </div>
      )}
      {machine.connected ? null : (
      <p className="text-11px text-text-muted mb-3">
        {t.rich("rentGpu", {
          link: (chunks) => (
            <button type="button" className="text-primary hover:underline" onClick={() => openSettings("gpu-machine")}>
              {chunks}
            </button>
          ),
        })}
      </p>
      )}
      <div className="flex flex-col gap-2.5">
        {/* Transcription, vision, describe, writing, translation and voice: this device or the cloud, in order. */}
        <DeviceRoutes pref={pref} setRoutes={setRoutes} cloud={cloud} onMachine={onMachine} />
        {onMachine && (
          <div className="flex items-start justify-between gap-3" data-testid="machine-fallback-row">
            <div className="min-w-0">
              <div className="text-1 text-text-primary">{t("machineFallback.label")}</div>
              <div className="text-10px text-text-muted">{t("machineFallback.help")}</div>
            </div>
            <select
              aria-label={t("machineFallback.label")}
              className={selectClass}
              value={pref.machineFallback}
              onChange={(e) => setPref({ ...pref, machineFallback: e.target.value as BrowserAiPreference["machineFallback"] })}
            >
              <option value="stop">{t("machineFallback.stop")}</option>
              <option value="browser">{t("machineFallback.browser")}</option>
            </select>
          </div>
        )}
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-1 text-text-primary">{t("stillInterval.label")}</div>
            <div className="text-10px text-text-muted">{t("stillInterval.help")}</div>
          </div>
          <select
            aria-label={t("stillInterval.label")}
            className={selectClass}
            value={String(pref.indexStillSec)}
            onChange={(e) => setPref({ ...pref, indexStillSec: Number(e.target.value) })}
          >
            {(INDEX_STILL_SEC_CHOICES.includes(pref.indexStillSec)
              ? INDEX_STILL_SEC_CHOICES
              : [...INDEX_STILL_SEC_CHOICES, pref.indexStillSec].sort((a, b) => a - b)
            ).map((s) => (
              <option key={s} value={String(s)}>
                {t("stillInterval.every", { seconds: s })}
              </option>
            ))}
          </select>
        </div>
      </div>
      {/* Images, edits and video: an ordered list of runners per row (lib/compute/work-routes.ts). */}
      <h4 className="text-1 font-semibold text-text-primary mt-4 mb-1">{t("generation.title")}</h4>
      <GenerationRoutes pref={pref} setRoutes={setRoutes} />
      {/* Exports and captions: an ordered list of this device, linked Spaces and the cloud (lib/node-link/router.ts). */}
      <h4 className="text-1 font-semibold text-text-primary mt-4 mb-1">{t("machines.title")}</h4>
      <MachineRoutes />
      {(cloud || comfyPlan) && (
        <>
      <h4 className="text-1 font-semibold text-text-primary mt-4 mb-1">{t("nudity.title")}</h4>
      <p className="text-10px text-text-muted mb-2">{t("nudity.help")}</p>
      <div className="flex flex-col gap-2.5">
        {(cloud || comfyPlan) && (
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="text-1 text-text-primary">{t("nudity.cloudLabel")}</div>
              <div className="text-10px text-text-muted">{t("nudity.cloudHelp")}</div>
            </div>
            <select
              aria-label={t("nudity.cloudAria")}
              className={selectClass}
              value={pref.nudenetCloud}
              onChange={(e) => setRoutes({ nudenetCloud: e.target.value as BrowserAiPreference["nudenetCloud"] })}
            >
              {NUDENET_CLOUD_LEVELS.map((v) => (
                <option key={v} value={v}>
                  {t(`nudenetLevels.${NUDENET_LEVEL_KEY[v]}`)}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
        </>
      )}
    </div>
  );
};

// ─── Panel ───────────────────────────────────────────────────────────────────

/**
 * The category cards for Settings → AI Models.
 */
export const AiModelsSettings: React.FC = () => {
  const resetTaskModelPreferences = useSettingsStore((s) => s.resetTaskModelPreferences);
  const browserAi = useSettingsStore((s) => s.browserAi);
  const setBrowserAi = useSettingsStore((s) => s.setBrowserAi);
  const setBrowserAiRoutes = useSettingsStore((s) => s.setBrowserAiRoutes);
  const [showSaved, setShowSaved] = useState(false);
  const t = useTranslations("aiModels.panel");
  const tOwnKeys = useTranslations("ownAiKeys.modelsLink");
  const openSettings = useSettingsStore((s) => s.openSettings);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // An agent may have set a model through MCP since this tab last rendered, and
  // that write lands in the backend rather than this store.
  useEffect(() => {
    void hydrateTaskPreferences({ force: true });
  }, []);

  const flashSaved = useCallback(() => {
    setShowSaved(true);
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => setShowSaved(false), 2000);
  }, []);

  // Every picker writes the store; the "Saved" flash follows the store.
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    flashSaved();
  }, [browserAi, flashSaved]);

  const handleResetAll = useCallback(() => {
    resetTaskModelPreferences();
    flashSaved();
  }, [resetTaskModelPreferences, flashSaved]);

  const overrideCount = browserAi ? Object.keys(browserAi.overrides).length : 0;

  return (
    <>
      <p className="px-5 pt-3 text-11px text-text-muted">
        {t("intro")}
      </p>
      {/* Cloud models come only through the account's own key (Settings → Keys). */}
      <p className="px-5 pt-2 text-11px text-text-muted" data-testid="own-ai-keys-link">
        {tOwnKeys("text")}{" "}
        <button type="button" className="text-primary hover:underline" onClick={() => openSettings("api-keys")}>
          {tOwnKeys("button")}
        </button>
      </p>

      {/* Body */}
      <div className="max-h-[55vh] overflow-y-auto px-5 py-3 custom-scrollbar flex flex-col gap-3">
        <div className="rounded-xl border border-border bg-background-secondary/60 p-4">
          <h3 className="text-2 font-semibold text-text-primary mb-2">{t("memoryTitle")}</h3>
          <BrowserAiStatus variant="full" />
        </div>
        <BrowserAiModelPicker scope="primary" variant="full" />
        <BrowserAiModelPicker scope="director" variant="full" />
        <OwnModels />
        {browserAi && <WhereWorkRuns pref={browserAi} setPref={setBrowserAi} setRoutes={setBrowserAiRoutes} />}
        {browserAi && (
          <div className="flex items-center justify-between gap-3 text-11px text-text-muted px-1">
            <span>
              {overrideCount > 0 ? t("perTaskDiffer", { count: overrideCount }) : t("perTaskAllPrimary")}
            </span>
            <label className="flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={browserAi.preload === "idle"}
                onChange={(e) => setBrowserAi({ ...browserAi, preload: e.target.checked ? "idle" : "off" })}
              />
              {t("preloadIdle")}
            </label>
          </div>
        )}
        {browserAi && (
          <div className="rounded-xl border border-border bg-background-secondary/60 p-4" data-testid="local-ai-media">
            <h3 className="text-2 font-semibold text-text-primary mb-1">{t("localVideos.title")}</h3>
            <p className="text-11px text-text-muted mb-2">{t("localVideos.help")}</p>
            <div className="flex flex-col gap-1.5 text-11px text-text-primary">
              <label className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={browserAi.localVideos !== "off"}
                  onChange={(e) => setBrowserAi({ ...browserAi, localVideos: e.target.checked ? "on" : "off" })}
                />
                {t("localVideos.toggle")}
              </label>
            </div>
          </div>
        )}
        {TASK_CATEGORIES.map((cat) => (
          <BrowserAiModelPicker key={cat.id} scope={cat.id} variant="full" />
        ))}
      </div>

      {/* Footer */}
      <div className="px-5 py-4 border-t border-border bg-background-tertiary/40 flex items-center justify-between">
        <button
          type="button"
          data-tour="ai-models-reset"
          onClick={handleResetAll}
          className="inline-flex items-center gap-1.5 text-11px font-medium px-3 py-1.5 rounded-lg border border-border text-text-secondary hover:text-text-primary hover:border-primary/50 transition-colors"
        >
          <RotateCcw size={12} />
          {t("resetTasks")}
        </button>
        <p className="text-10px text-text-muted flex items-center gap-1.5 transition-all">
          {showSaved ? (
            <>
              <Check size={10} className="text-emerald-11" />
              <span className="text-emerald-11 font-medium">{t("saved")}</span>
            </>
          ) : (
            t("autoSaved")
          )}
        </p>
      </div>
    </>
  );
};
