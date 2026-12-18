import React from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { useTranslations } from "use-intl";
import type { AccountRoutes } from "@/lib/browser-ai/account-route-fields";
import type { BrowserAiPreference } from "@/lib/browser-ai/browser-ai-preference";
import { desktopBridge } from "@/lib/desktop/bridge";
import {
  formatRunOrder,
  type GenerationKind,
  IMAGE_EDIT_MODELS,
  parseRowModel,
  ROW_RUNNERS,
  RUN_ORDER_FIELD,
  RUNNABLE_RUNNERS,
  runOrderFor,
  VIDEO_MODELS,
  parseWhenDown,
  WHEN_DOWN_FIELD,
  WHEN_DOWN_VALUES,
  type WorkRunner,
} from "@/lib/compute/work-routes";
import { useMachineState } from "../../components/RunOnChoice";
import { cloudFromCapabilities } from "@/lib/browser-ai/run-on";
import { siteGpuShown } from "@/lib/site/site-gpu";
import { useSiteGpuOffer } from "../../services/site-gpu-offer";
import { useUIStore } from "../../stores/ui-store";

const ROWS: ReadonlyArray<{ kind: GenerationKind; model?: "imageEditModel" | "videoModel" }> = [
  { kind: "imageGen" },
  { kind: "imageEdit", model: "imageEditModel" },
  { kind: "video", model: "videoModel" },
  { kind: "talking" },
  { kind: "interview" },
  { kind: "mesh" },
  { kind: "room3d" },
];

const selectClass =
  "text-11px rounded-md border border-border bg-background px-2 py-1 text-text-primary focus:outline-none focus:border-primary/60";

/** The row's runners as shown: those in use in their order, then the rest; the site only when it is offered. */
function shownRunners(order: readonly WorkRunner[], kind: GenerationKind, siteGpu = true): WorkRunner[] {
  return [...order, ...ROW_RUNNERS[kind].filter((r) => !order.includes(r))].filter((r) => siteGpu || r !== "site");
}

/**
 * The generation rows of "Where work runs": for image
 * generation, image edits, video, talking scenes, street interviews, product 3D and set rooms, which of this computer, the person's GPU machine, their
 * Hugging Face and this site run the work, in order, and the model each row uses. Stored as account
 * routes, so a change reaches every device and the server's routing (lib/compute/work-routes.ts).
 */
export const GenerationRoutes: React.FC<{
  pref: BrowserAiPreference;
  setRoutes: (routes: AccountRoutes) => void;
}> = ({ pref, setRoutes }) => {
  const t = useTranslations("aiModels.whereWorkRuns.generation");
  const machine = useMachineState();
  // This site's cloud GPU, only where the site offers it (lib/site/site-gpu.ts).
  const guest = useUIStore((s) => s.sessionMode === "guest");
  const capabilities = useUIStore((s) => s.capabilities);
  const siteGpu = siteGpuShown(useSiteGpuOffer(), cloudFromCapabilities(guest, capabilities));
  const inDesktopApp = Boolean(desktopBridge()?.localAi);
  const [hfConnected, setHfConnected] = React.useState<boolean | null>(null);
  React.useEffect(() => {
    let live = true;
    import("../../services/hf-studio-runner").then(({ hfStudioReady }) => hfStudioReady()).then((ok) => {
      if (live) setHfConnected(ok);
    });
    return () => {
      live = false;
    };
  }, []);

  const note = (runner: WorkRunner): string | null => {
    if (runner === "huggingface") return hfConnected === false ? t("notes.huggingface") : hfConnected ? t("notes.huggingfaceOn") : null;
    if (runner === "desktop" && !inDesktopApp) return t("notes.desktop");
    if (runner === "gpu" && !machine.connected) return t("notes.gpu");
    return null;
  };

  return (
    <div className="flex flex-col gap-3" data-testid="generation-routes">
      <p className="text-10px text-text-muted">{t("intro")}</p>
      {ROWS.map(({ kind, model }) => {
        const order = runOrderFor(kind, pref, { gpuRunsJobs: machine.runsJobs || !machine.connected }).filter((r) => siteGpu || r !== "site");
        const shown = shownRunners(order, kind, siteGpu);
        const save = (next: WorkRunner[]) => {
          // Without the site, the last place of the row's own stays ticked.
          if (next.length === 0 && !siteGpu) return;
          setRoutes({ [RUN_ORDER_FIELD[kind]]: formatRunOrder(next.length > 0 ? next : ["site"]) });
        };
        const toggle = (runner: WorkRunner) =>
          save(order.includes(runner) ? order.filter((r) => r !== runner) : shown.filter((r) => r === runner || order.includes(r)));
        const move = (runner: WorkRunner, by: -1 | 1) => {
          const i = order.indexOf(runner);
          const j = i + by;
          if (i < 0 || j < 0 || j >= order.length) return;
          const next = [...order];
          [next[i], next[j]] = [next[j] as WorkRunner, next[i] as WorkRunner];
          save(next);
        };
        const label = t(`rows.${kind}.label`);
        return (
          <fieldset key={kind} className="rounded-lg border border-border/70 p-2.5" data-testid={`generation-row-${kind}`}>
            <legend className="px-1 text-1 text-text-primary">{label}</legend>
            <div className="text-10px text-text-muted mb-2">{t(`rows.${kind}.help`)}</div>
            <ol className="flex flex-col gap-1">
              {shown.map((runner) => {
                const used = order.includes(runner);
                const runnable = RUNNABLE_RUNNERS.has(runner);
                const i = order.indexOf(runner);
                const why = note(runner);
                return (
                  <li key={runner} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={used}
                      disabled={!runnable}
                      onChange={() => toggle(runner)}
                      aria-label={t("useRunner", { runner: t(`runners.${runner}`), task: label })}
                    />
                    <span className={`text-11px ${runnable ? "text-text-primary" : "text-text-muted"}`}>
                      {used ? `${i + 1}. ` : ""}
                      {t(`runners.${runner}`)}
                    </span>
                    {why && <span className="text-10px text-text-muted">{why}</span>}
                    {used && (
                      <span className="ml-auto flex gap-0.5">
                        <button
                          type="button"
                          className="rounded p-0.5 text-text-muted hover:text-text-primary disabled:opacity-30"
                          disabled={i === 0}
                          onClick={() => move(runner, -1)}
                          aria-label={t("moveUp", { runner: t(`runners.${runner}`), task: label })}
                        >
                          <ArrowUp size={12} />
                        </button>
                        <button
                          type="button"
                          className="rounded p-0.5 text-text-muted hover:text-text-primary disabled:opacity-30"
                          disabled={i === order.length - 1}
                          onClick={() => move(runner, 1)}
                          aria-label={t("moveDown", { runner: t(`runners.${runner}`), task: label })}
                        >
                          <ArrowDown size={12} />
                        </button>
                      </span>
                    )}
                  </li>
                );
              })}
            </ol>
            {siteGpu && order.indexOf("site") !== 0 &&
              (order.includes("site") ? (
                <label className="mt-2 flex items-center justify-between gap-3">
                  <span className="text-11px text-text-secondary">{t("whenDown.label")}</span>
                  <select
                    className={selectClass}
                    value={parseWhenDown(pref[WHEN_DOWN_FIELD[kind]]) ?? "ask"}
                    onChange={(e) => setRoutes({ [WHEN_DOWN_FIELD[kind]]: e.target.value })}
                    aria-label={t("whenDown.aria", { task: label })}
                    data-testid={`generation-when-down-${kind}`}
                  >
                    {WHEN_DOWN_VALUES.map((v) => (
                      <option key={v} value={v}>
                        {t(`whenDown.choices.${v}`)}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <div className="mt-2 text-10px text-text-muted">{t("whenDown.noSite")}</div>
              ))}
            {model && (
              <label className="mt-2 flex items-center justify-between gap-3">
                <span className="text-11px text-text-secondary">{t("model")}</span>
                <select
                  className={selectClass}
                  value={parseRowModel(model, pref[model]) ?? (model === "imageEditModel" ? "klein" : "wan-14b")}
                  onChange={(e) => setRoutes({ [model]: e.target.value })}
                >
                  {(model === "imageEditModel" ? IMAGE_EDIT_MODELS : VIDEO_MODELS).map((m) => (
                    <option key={m} value={m}>
                      {t(`models.${m}`)}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </fieldset>
        );
      })}
      <p className="text-10px text-text-muted">{t("fallback")}</p>
    </div>
  );
};
