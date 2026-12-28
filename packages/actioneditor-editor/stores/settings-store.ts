import { create } from "zustand";
import { subscribeWithSelector, persist } from "zustand/middleware";
import { DEFAULT_SVG_MODEL_ID } from "@/lib/llm/backends/model-catalog";
import { getEditorHost } from "@/packages/editor-host";
import { setMachineFallback } from "@/lib/desktop/machine-fallback";
import type { LLMBackendId } from "@/lib/llm/backends/types";
import {
  type TaskCategory,
  type TaskModelPreferences,
  buildDefaultTaskPreferences,
} from "@/lib/llm/backends/task-model-registry";
import {
  type BrowserAiPreference,
  normalizeBrowserAiPreference,
  toTaskModelPreferences,
  withChoice,
} from "@/lib/browser-ai/browser-ai-preference";
import type { AccountRoutes } from "@/lib/browser-ai/account-route-fields";

export type { BrowserAiPreference } from "@/lib/browser-ai/browser-ai-preference";

/**
 * The account fields the user changed here and not yet saved: where work runs
 * and the cloud nudity level go to every device row (the server keeps a row's
 * stored values on any other save, so a fresh profile's defaults never reset
 * the account; lib/browser-ai/account-route-fields.ts).
 */
let pendingRoutes: AccountRoutes = {};

export type SettingsTab = "general" | "storage" | "connections" | "plan" | "api-keys" | "ai-apps" | "ai-models" | "gpu-machine" | "local-ai" | "preset-packs" | "plugins" | "earnings" | "my-page" | "experience";

export interface SettingsState {
  // General preferences
  autoSave: boolean;
  autoSaveInterval: number;
  language: string;

  // AI/Service preferences
  /** In-browser model id used by the AI SVG Graphics feature (persisted choice). */
  svgModelId: string;
  /** Per-task in-browser LLM model preferences (per-device, synced to backend). */
  taskModelPreferences: TaskModelPreferences;
  /**
   * The one browser AI preference (lib/browser-ai/browser-ai-preference.ts):
   * primary model, per-task overrides, Director mode, device policy, budgets.
   * Null until BrowserAiBoot derives it from the device and the legacy keys.
   * `taskModelPreferences` mirrors it for the old pickers and the MCP tool.
   */
  browserAi: BrowserAiPreference | null;

  /**
   * Voice for the next AI Presenter added to the timeline. Once a presenter is
   * on the timeline it carries its own voice, edited from the Inspector.
   * The language is derived from the voice id, so it is not stored.
   */
  presenterVoiceId: string;
  /** Chatterbox clone expressiveness (0–1.5); ignored for Kokoro. */
  presenterVoiceExaggeration: number;

  /** Settings → Plugins: the Developer switch (load a folder, logs). Desktop app only. */
  pluginDeveloperMode: boolean;
  /**
   * Settings → Plugins: the AI tools switched off, by the name the AI calls
   * (`plugin_<short id>_<tool>`). A tool not listed is on. Followed by
   * services/plugins/handlers-ai.ts, which keeps them out of the catalogue.
   */
  pluginToolsOff: string[];

  // Settings dialog state
  settingsOpen: boolean;
  settingsTab: SettingsTab;

  // Actions
  setAutoSave: (enabled: boolean) => void;
  setAutoSaveInterval: (minutes: number) => void;
  setLanguage: (lang: string) => void;
  setSvgModelId: (modelId: string) => void;
  setTaskModelPreference: (category: TaskCategory, modelId: string, backendId: LLMBackendId) => void;
  resetTaskModelPreferences: () => void;
  /** Hydrate task preferences from a backend response (called once on app load). */
  hydrateTaskPreferences: (prefs: Partial<TaskModelPreferences>) => void;
  /** Replace the browser AI preference (also refreshes the per-task mirror). */
  setBrowserAi: (pref: BrowserAiPreference) => void;
  /** Change part of it; no-op until the preference exists. */
  patchBrowserAi: (patch: Partial<BrowserAiPreference>) => void;
  /** Change where work runs or the cloud nudity level: the account's, saved to every device. */
  setBrowserAiRoutes: (routes: AccountRoutes) => void;
  setPresenterVoiceId: (voiceId: string) => void;
  setPresenterVoiceExaggeration: (value: number) => void;
  setPluginDeveloperMode: (on: boolean) => void;
  setPluginToolOn: (name: string, on: boolean) => void;
  openSettings: (tab?: SettingsTab) => void;
  closeSettings: () => void;
}

export const useSettingsStore = create<SettingsState>()(
  subscribeWithSelector(
    persist(
      (set, get) => ({
        autoSave: true,
        // Minutes. One: a guest's only copy is this device, and a minute of
        // edits is what anyone can stand to redo.
        autoSaveInterval: 1,
        language: "en",

        svgModelId: DEFAULT_SVG_MODEL_ID,
        taskModelPreferences: buildDefaultTaskPreferences(),
        browserAi: null,

        presenterVoiceId: "af_heart",
        presenterVoiceExaggeration: 0.5,

        pluginDeveloperMode: false,
        pluginToolsOff: [],

        settingsOpen: false,
        settingsTab: "general" as SettingsTab,

        setAutoSave: (enabled: boolean) => set({ autoSave: enabled }),

        setAutoSaveInterval: (minutes: number) =>
          set({ autoSaveInterval: Math.max(1, Math.min(30, minutes)) }),

        setLanguage: (lang: string) => set({ language: lang }),

        setSvgModelId: (modelId: string) => set({ svgModelId: modelId }),

        setTaskModelPreference: (category: TaskCategory, modelId: string, backendId: LLMBackendId) => {
          const { taskModelPreferences, browserAi } = get();
          set({
            taskModelPreferences: {
              ...taskModelPreferences,
              [category]: { modelId, backendId },
            },
            // The per-task picker writes an override on the one preference, so the
            // Director and the task surfaces keep agreeing on what is loaded.
            ...(browserAi
              ? { browserAi: withChoice(browserAi, category, { modelId, backendId }) }
              : {}),
            // Keep svgModelId in sync for backward compat
            ...(category === "svgGraphics" ? { svgModelId: modelId } : {}),
          });
          // Debounced backend sync is handled by the subscriber below.
        },

        resetTaskModelPreferences: () => {
          const { browserAi } = get();
          set({
            taskModelPreferences: buildDefaultTaskPreferences(),
            ...(browserAi ? { browserAi: { ...browserAi, overrides: {} } } : {}),
          });
        },

        hydrateTaskPreferences: (prefs: Partial<TaskModelPreferences>) => {
          const defaults = buildDefaultTaskPreferences();
          set({ taskModelPreferences: { ...defaults, ...prefs } });
        },

        setBrowserAi: (pref: BrowserAiPreference) =>
          set({
            browserAi: pref,
            taskModelPreferences: toTaskModelPreferences(pref),
            svgModelId: toTaskModelPreferences(pref).svgGraphics.modelId,
          }),

        patchBrowserAi: (patch: Partial<BrowserAiPreference>) => {
          const { browserAi } = get();
          if (!browserAi) return;
          const next = { ...browserAi, ...patch };
          set({ browserAi: next, taskModelPreferences: toTaskModelPreferences(next) });
        },

        setBrowserAiRoutes: (routes: AccountRoutes) => {
          const { browserAi } = get();
          if (!browserAi) return;
          pendingRoutes = { ...pendingRoutes, ...routes };
          set({ browserAi: { ...browserAi, ...(routes as Partial<BrowserAiPreference>) } });
        },

        setPresenterVoiceId: (voiceId: string) => set({ presenterVoiceId: voiceId }),

        setPresenterVoiceExaggeration: (value: number) =>
          set({
            presenterVoiceExaggeration: Math.max(0, Math.min(1.5, value)),
          }),

        setPluginDeveloperMode: (on: boolean) => set({ pluginDeveloperMode: on }),

        setPluginToolOn: (name: string, on: boolean) =>
          set((state) => {
            const off = (state.pluginToolsOff ?? []).filter((n) => n !== name);
            // Kept short: a tool of a plugin that was removed long ago is forgotten first.
            return { pluginToolsOff: on ? off : [...off, name].slice(-256) };
          }),

        openSettings: (tab?: SettingsTab) =>
          set({
            settingsOpen: true,
            settingsTab: tab ?? get().settingsTab,
          }),

        closeSettings: () => set({ settingsOpen: false }),
      }),
      {
        name: "openreel-settings",
        version: 1,
        partialize: (state) => ({
          autoSave: state.autoSave,
          autoSaveInterval: state.autoSaveInterval,
          language: state.language,
          svgModelId: state.svgModelId,
          taskModelPreferences: state.taskModelPreferences,
          browserAi: state.browserAi,
          presenterVoiceId: state.presenterVoiceId,
          presenterVoiceExaggeration: state.presenterVoiceExaggeration,
          pluginDeveloperMode: state.pluginDeveloperMode,
          pluginToolsOff: state.pluginToolsOff,
        }),
      },
    ),
  ),
);

// ─── Backend sync for per-device task model preferences ──────────────────────

let syncTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Set while hydrating from the backend. Without it the subscriber below would
 * immediately PATCH the values we just read, and that write would land on top of
 * a preference an agent set through `ai_set_model_for_task` a moment earlier.
 */
let hydrating = false;

/** Debounced sync of task model preferences to the backend (1.5s). */
function schedulePrefSync() {
  if (hydrating) return;
  // A guest's preferences stay in this browser's localStorage.
  if (!getEditorHost().storage.account) return;
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(async () => {
    syncTimer = null;
    const routes = pendingRoutes;
    pendingRoutes = {};
    try {
      const { getPersistentDeviceId } = await import("@/lib/device/persistent-id");
      const { taskModelPreferences: prefs, browserAi } = useSettingsStore.getState();
      const res = await fetch("/api/user/device-ai-preferences", {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: getPersistentDeviceId(),
          taskModelPreferences: prefs,
          ...(browserAi ? { browserAi } : {}),
          ...(Object.keys(routes).length > 0 ? { routes } : {}),
        }),
      });
      if (!res.ok) {
        pendingRoutes = { ...routes, ...pendingRoutes };
        return;
      }
      // The server answers with the preference as stored: this device's
      // copy with the account's route fields. Adopt it unless the user has
      // changed something since, which the next sync carries anyway.
      const body = (await res.json().catch(() => null)) as { browserAi?: unknown } | null;
      if (syncTimer !== null || !body?.browserAi || typeof body.browserAi !== "object") return;
      const local = useSettingsStore.getState().browserAi;
      const remote = normalizeBrowserAiPreference(body.browserAi, { isMobile: false, ramBudgetBytes: null });
      if (!remote || !local || JSON.stringify(remote) === JSON.stringify(local)) return;
      hydrating = true;
      try {
        useSettingsStore.getState().setBrowserAi(remote);
      } finally {
        hydrating = false;
      }
    } catch {
      pendingRoutes = { ...routes, ...pendingRoutes };
      /* non-critical — localStorage is the source of truth */
    }
  }, 1500);
}

// What captions and the language model do when the desktop app or AWS editor
// cannot run them (lib/desktop/machine-fallback.ts reads it outside React).
setMachineFallback(useSettingsStore.getState().browserAi?.machineFallback);
useSettingsStore.subscribe(
  (state) => state.browserAi?.machineFallback,
  (value) => setMachineFallback(value),
);

// Subscribe to taskModelPreferences changes and sync to backend.
useSettingsStore.subscribe(
  (state) => state.taskModelPreferences,
  () => schedulePrefSync(),
);
useSettingsStore.subscribe(
  (state) => state.browserAi,
  () => schedulePrefSync(),
);

let afterAccountRead: ((accountHasOrder: boolean) => void) | null = null;

/** The desktop app's node calls this page uses (desktop/src/preload.ts `node`). */
interface DesktopNodeApi {
  address?: () => Promise<unknown>;
  onAddress?: (listener: (address: unknown) => void) => () => void;
}

// Exports and captions (lib/node-link/router.ts): the order of this device, the person's Spaces and
// the cloud is kept in this browser (lib/node-link/browser-spaces.ts) and, for an account, as the
// account field `peerOrder`, so every device has it. The person's change goes to the account; the
// account's copy, when it arrives or differs, replaces this browser's. A guest's stays here.
if (typeof window !== "undefined") {
  void import("@/lib/node-link/browser-spaces")
    .then(({ adoptMachineAddresses, adoptWorkRows, setMachineAddressLookup, setWorkRowsSaver, workRowsText }) => {
      setWorkRowsSaver((text) => {
        if (getEditorHost().storage.account) useSettingsStore.getState().setBrowserAiRoutes({ peerOrder: text });
      });
      const adopt = (text: string | undefined) => {
        if (text && getEditorHost().storage.account) adoptWorkRows(text);
      };
      useSettingsStore.subscribe(
        (state) => state.browserAi?.peerOrder,
        (text) => adopt(text),
      );
      adopt(useSettingsStore.getState().browserAi?.peerOrder);
      // Where the person's desktop apps are now (their tunnels' addresses change each start): adopted from
      // the account when it arrives, and read again when one stops answering, at most once an hour.
      const adoptAddresses = (text: string | undefined) => {
        if (text && getEditorHost().storage.account) adoptMachineAddresses(text);
      };
      useSettingsStore.subscribe(
        (state) => state.browserAi?.peerAddresses,
        (text) => adoptAddresses(text),
      );
      adoptAddresses(useSettingsStore.getState().browserAi?.peerAddresses);
      setMachineAddressLookup(async () => {
        // A guest never asks the account; they link the app again.
        const signedIn = getEditorHost().storage.account;
        if (!signedIn) return null;
        await hydrateTaskPreferences({ force: true });
        return useSettingsStore.getState().browserAi?.peerAddresses ?? null;
      });
      // In the desktop app: its tunnel's address, saved to the account while signed in.
      const node = (window as unknown as { desktop?: { node?: DesktopNodeApi } }).desktop?.node;
      if (node) {
        const keep = (address: unknown) => {
          const a = address as { nodeId?: unknown; url?: unknown } | null;
          if (!a || typeof a.nodeId !== "string" || !getEditorHost().storage.account || !useSettingsStore.getState().browserAi) return;
          void import("@/lib/node-link/router").then(({ withMachineAddress, parseMachineAddressesText }) => {
            const current = useSettingsStore.getState().browserAi?.peerAddresses;
            const url = typeof a.url === "string" ? a.url : null;
            if ((parseMachineAddressesText(current)[a.nodeId as string]?.u ?? null) === url) return;
            useSettingsStore.getState().setBrowserAiRoutes({ peerAddresses: withMachineAddress(current, a.nodeId as string, url) });
          });
        };
        node.onAddress?.(keep);
        void node.address?.().then(keep).catch(() => {});
      }
      // Once the account's copy has been read and it has none, this browser's choice (made before
      // signing in, or before this field existed) becomes the account's.
      afterAccountRead = (accountHasOrder) => {
        if (accountHasOrder || !getEditorHost().storage.account) return;
        const here = workRowsText();
        if (here && here !== "{}" && useSettingsStore.getState().browserAi) useSettingsStore.getState().setBrowserAiRoutes({ peerOrder: here });
      };
    })
    .catch(() => {
      /* the order stays in this browser */
    });
}

let hydratePromise: Promise<void> | null = null;

/**
 * Pull this device's task model preferences from the backend into the store.
 *
 * localStorage is the fast path, but it is not the only writer: the MCP
 * `ai_set_model_for_task` tool writes straight to `device_ai_preferences`, and
 * without this read an agent's choice would be invisible in the UI and ignored by
 * the engine until the user happened to change a model by hand. Also carries
 * preferences to a second browser on the same device id.
 *
 * Safe to call repeatedly: concurrent callers share one request, and it resolves
 * quietly when the user isn't signed in.
 */
export function hydrateTaskPreferences(options?: { force?: boolean }): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  // A guest has no row on the server; localStorage is the whole story.
  if (!getEditorHost().storage.account) return Promise.resolve();
  if (hydratePromise && !options?.force) return hydratePromise;

  hydratePromise = (async () => {
    try {
      const { getPersistentDeviceId } = await import("@/lib/device/persistent-id");
      const res = await fetch(
        `/api/user/device-ai-preferences?deviceId=${encodeURIComponent(getPersistentDeviceId())}`,
        { credentials: "same-origin" },
      );
      if (!res.ok) return;
      const body = (await res.json()) as {
        taskModelPreferences?: Partial<TaskModelPreferences>;
        browserAi?: unknown;
      };
      const prefs = body.taskModelPreferences;
      hydrating = true;
      try {
        // The server's copy of the one preference wins over this tab's cached
        // one when it is newer in substance (an agent or another tab changed it);
        // a device with no row yet returns null and keeps the local value.
        const { browserAi: local } = useSettingsStore.getState();
        // This device's row carries the account's fields (an explicit change is written to every row);
        // with no row yet, its first save adopts the account's instead, so nothing is pushed from here.
        if (body.browserAi && typeof body.browserAi === "object") {
          const accountHasOrder = !!(body.browserAi as { peerOrder?: unknown }).peerOrder;
          queueMicrotask(() => afterAccountRead?.(accountHasOrder));
        }
        if (body.browserAi && typeof body.browserAi === "object") {
          const device = { isMobile: false, ramBudgetBytes: null };
          const remote = normalizeBrowserAiPreference(body.browserAi, device);
          if (remote && (!local || JSON.stringify(remote) !== JSON.stringify(local))) {
            useSettingsStore.getState().setBrowserAi(remote);
          }
        }
        // A device with no row yet returns {} — writing that would reset every
        // category to defaults and discard a local choice made while offline.
        if (!prefs || Object.keys(prefs).length === 0) return;
        if (!body.browserAi) {
          useSettingsStore.getState().hydrateTaskPreferences(prefs);
        }
      } finally {
        hydrating = false;
      }
    } catch {
      /* non-critical — localStorage remains the working value */
    }
  })();

  return hydratePromise;
}
