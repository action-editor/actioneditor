import React from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { useTranslations } from "use-intl";
import type { AccountRoutes } from "@/lib/browser-ai/account-route-fields";
import type { BrowserAiPreference } from "@/lib/browser-ai/browser-ai-preference";
import {
  DEVICE_ROW_FIELD,
  DEVICE_ROWS,
  DEVICE_RUNNERS,
  type DeviceRow,
  type DeviceRunner,
  deviceOrderFor,
  moveDeviceRunner,
  threeWayForOrder,
} from "@/lib/compute/device-rows";

/**
 * The "this device or the cloud" rows of "Where work runs" (lib/compute/device-rows.ts), in the same
 * list form as the generation rows: Auto (the site's rule decides each time), or this device and the
 * cloud in the person's order, the first tried first and the other its fallback. Each row is still
 * stored in the account route field it always had, so the server routes it as before. Without cloud
 * processing every row runs on this device, and says so.
 */
export const DeviceRoutes: React.FC<{
  pref: BrowserAiPreference;
  setRoutes: (routes: AccountRoutes) => void;
  /** The plan has cloud processing. */
  cloud: boolean;
  /** Inside the desktop app or the AWS editor: "this machine" rather than "this browser". */
  onMachine: boolean;
}> = ({ pref, setRoutes, cloud, onMachine }) => {
  const t = useTranslations("aiModels.whereWorkRuns");
  const runnerName = (runner: DeviceRunner) =>
    runner === "site" ? t("deviceRows.runners.site") : onMachine ? t("deviceRows.runners.thisMachine") : t("deviceRows.runners.here");
  return (
    <div className="flex flex-col gap-2.5" data-testid="device-routes">
      {DEVICE_ROWS.map((row: DeviceRow) => {
        const field = DEVICE_ROW_FIELD[row];
        const label = t(`routes.${field}.label`);
        const stored = deviceOrderFor(pref[field]);
        const auto = stored === null;
        const order = stored ?? DEVICE_RUNNERS;
        const save = (next: readonly DeviceRunner[] | null) => setRoutes({ [field]: threeWayForOrder(next) });
        return (
          <fieldset key={row} className="rounded-lg border border-border/70 p-2.5" data-testid={`device-row-${row}`}>
            <legend className="px-1 text-1 text-text-primary">{label}</legend>
            <div className="text-10px text-text-muted mb-2">{t(`routes.${field}.help`)}</div>
            {cloud ? (
              <>
                <label className="flex items-center gap-2 mb-1">
                  <input
                    type="checkbox"
                    checked={auto}
                    onChange={() => save(auto ? DEVICE_RUNNERS : null)}
                    aria-label={t("deviceRows.autoAria", { task: label })}
                    data-testid={`device-row-auto-${row}`}
                  />
                  <span className="text-11px text-text-secondary">{t("deviceRows.auto")}</span>
                </label>
                <ol className={`flex flex-col gap-1 ${auto ? "opacity-50" : ""}`}>
                  {order.map((runner, i) => (
                    <li key={runner} className="flex items-center gap-2">
                      <span className="text-11px text-text-primary">
                        {i + 1}. {runnerName(runner)}
                      </span>
                      <span className="ml-auto flex gap-0.5">
                        <button
                          type="button"
                          className="rounded p-0.5 text-text-muted hover:text-text-primary disabled:opacity-30"
                          disabled={auto || i === 0}
                          onClick={() => save(moveDeviceRunner(order, runner, -1))}
                          aria-label={t("deviceRows.moveUp", { runner: runnerName(runner), task: label })}
                        >
                          <ArrowUp size={12} />
                        </button>
                        <button
                          type="button"
                          className="rounded p-0.5 text-text-muted hover:text-text-primary disabled:opacity-30"
                          disabled={auto || i === order.length - 1}
                          onClick={() => save(moveDeviceRunner(order, runner, 1))}
                          aria-label={t("deviceRows.moveDown", { runner: runnerName(runner), task: label })}
                        >
                          <ArrowDown size={12} />
                        </button>
                      </span>
                    </li>
                  ))}
                </ol>
              </>
            ) : (
              <span className="text-11px text-text-secondary">{t("thisDevice")}</span>
            )}
          </fieldset>
        );
      })}
    </div>
  );
};
