import type { SettingsTab } from "../../stores/settings-store";

/**
 * Settings by address. `/app/media?settings=<tab>` opens the editor with
 * Settings at that tab (/app/media passes the query on to the editor). The
 * old account settings page, /app/settings, forwards here.
 */
const BY_ADDRESS: Record<string, SettingsTab> = {
  general: "general",
  storage: "storage",
  connections: "connections",
  plan: "plan",
  "ai-models": "ai-models",
  "api-keys": "api-keys",
  "ai-apps": "ai-apps",
  "gpu-machine": "gpu-machine",
  "local-ai": "local-ai",
  "preset-packs": "preset-packs",
  plugins: "plugins",
  earnings: "earnings",
  "my-page": "my-page",
};

/** The editor address that opens Settings at a tab. */
export function settingsAddress(tab: keyof typeof BY_ADDRESS): string {
  return `/app/media?settings=${tab}`;
}

/**
 * Pure: the Settings tab an address asks for, or null. `settings=<tab>` names
 * one; otherwise a sign-in's result flag opens the tab whose panel reads it
 * (storage: `storage`; posting service: `posting=returned`; links: `fredirect`).
 */
export function settingsTabFromAddress(query: URLSearchParams): SettingsTab | null {
  const named = query.get("settings");
  if (named !== null) return BY_ADDRESS[named] ?? "general";
  if (query.has("storage")) return "storage";
  if (query.get("posting") === "returned" || query.has("fredirect")) return "connections";
  return null;
}

/**
 * Whether the editor's Settings dialog is on this page. Menus shown on other
 * pages too (the account menu) open Settings in place when it is, and go to
 * {@link settingsAddress} when it is not.
 */
let dialogs = 0;
export function settingsDialogMounted(): boolean {
  return dialogs > 0;
}
/** Called by the dialog when it mounts; returns what to call when it unmounts. */
export function noteSettingsDialog(): () => void {
  dialogs += 1;
  return () => {
    dialogs -= 1;
  };
}
