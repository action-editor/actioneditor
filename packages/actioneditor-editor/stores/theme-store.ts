import { create } from "zustand";
import { persist } from "zustand/middleware";
import { getEditorHost } from "@/packages/editor-host";

export type ThemeMode = "light" | "dark";

/**
 * Where this browser keeps the light/dark choice. "account" (the default)
 * reads and writes `users.theme_mode` through /api/account/theme, so every
 * browser the person signs in to follows it; "browser" keeps it here only.
 * Guests have no account, so their choice always stays in the browser.
 */
export type ThemeScope = "account" | "browser";

/** Text size setting: every text size is multiplied by its scale (app/theme/tokens.css). */
export type TextSize = "normal" | "large" | "larger";
export const TEXT_SIZE_SCALE: Record<TextSize, number> = { normal: 1, large: 1.125, larger: 1.25 };
export const TEXT_SIZES: TextSize[] = ["normal", "large", "larger"];
export function isTextSize(value: unknown): value is TextSize {
  return value === "normal" || value === "large" || value === "larger";
}

interface ThemeState {
  mode: ThemeMode;
  isDark: boolean;
  /** True until the person picks light or dark: the theme follows the device's setting, and changes with it. */
  followDevice: boolean;
  scope: ThemeScope;
  textSize: TextSize;
  /** null until /api/account/theme has answered on this page. */
  signedIn: boolean | null;
  setMode: (mode: ThemeMode) => void;
  toggleTheme: () => void;
  setScope: (scope: ThemeScope) => void;
  setTextSize: (size: TextSize) => void;
  /** Read the account's choice and apply it when this browser follows the account. */
  syncWithAccount: () => Promise<void>;
}

/** localStorage key. Was "openreel-theme" until 2026-11-30; moved over once below. */
export const THEME_STORAGE_KEY = "actioneditor-theme";
const OLD_THEME_STORAGE_KEY = "openreel-theme";

const ACCOUNT_THEME_URL = "/api/account/theme";

function moveOldStorageKey(): void {
  try {
    if (typeof window === "undefined") return;
    const ls = window.localStorage;
    const old = ls.getItem(OLD_THEME_STORAGE_KEY);
    if (old === null) return;
    if (ls.getItem(THEME_STORAGE_KEY) === null) ls.setItem(THEME_STORAGE_KEY, old);
    ls.removeItem(OLD_THEME_STORAGE_KEY);
  } catch {
    /* localStorage unavailable */
  }
}
moveOldStorageKey();

/**
 * Apply the resolved theme to the DOM.
 *
 * The app theme (app/theme/colors.css) uses `.light` / `.dark` classes on
 * `<html>` plus `style.colorScheme`.  We also set a cookie so the anti-FOUC
 * script (`ThemeScript`, app/theme-script.tsx) can restore the right class
 * before first paint.
 */
/** The device's light/dark setting (light where it cannot be read). */
export function deviceMode(): ThemeMode {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/**
 * remember: write the cookie that ThemeScript reads before first paint. Without
 * it (following the device), the cookie is cleared so ThemeScript asks the device.
 */
const applyThemeToDom = (mode: ThemeMode, remember = true): void => {
  if (typeof document === "undefined") return;

  const root = document.documentElement;
  const isDark = mode === "dark";

  // Theme class convention: .light / .dark on <html>
  root.classList.remove("light", "dark");
  root.classList.add(isDark ? "dark" : "light");
  root.style.colorScheme = isDark ? "dark" : "light";

  // Write (or clear) the cookie ThemeScript reads on reload.
  document.cookie = remember
    ? `app-theme=${mode};path=/;max-age=31536000;SameSite=Lax`
    : "app-theme=;path=/;max-age=0;SameSite=Lax";
};

/** Sets --text-scale on <html>, and the cookie ThemeScript reads before first paint. */
export const applyTextSizeToDom = (size: TextSize): void => {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (size === "normal") root.style.removeProperty("--text-scale");
  else root.style.setProperty("--text-scale", String(TEXT_SIZE_SCALE[size]));
  document.cookie = `app-text-size=${size};path=/;max-age=31536000;SameSite=Lax`;
};

function saveToAccount(fields: { mode?: ThemeMode; textSize?: TextSize }): void {
  if (typeof fetch === "undefined") return;
  // No site behind the page (the desktop app's own copy): the choice stays in this browser.
  if (!getEditorHost().site.api) return;
  void fetch(ACCOUNT_THEME_URL, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(fields),
  }).catch(() => {
    /* offline: the browser keeps the choice; the next change saves again */
  });
}

export const useThemeStore = create<ThemeState>()(
  persist(
    (set, get) => ({
      mode: deviceMode(),
      isDark: deviceMode() === "dark",
      followDevice: true,
      scope: "account",
      textSize: "normal",
      signedIn: null,

      setMode: (mode: ThemeMode) => {
        const isDark = mode === "dark";
        set({ mode, isDark, followDevice: false });
        applyThemeToDom(mode);
        const { scope, signedIn } = get();
        if (scope === "account" && signedIn) saveToAccount({ mode });
      },

      toggleTheme: () => {
        const nextMode: ThemeMode = get().mode === "light" ? "dark" : "light";
        get().setMode(nextMode);
      },

      setScope: (scope: ThemeScope) => {
        set({ scope });
        // Turning the account on makes the theme on screen the account's.
        if (scope === "account" && get().signedIn) {
          saveToAccount({ mode: get().mode, textSize: get().textSize });
        }
      },

      setTextSize: (textSize: TextSize) => {
        set({ textSize });
        applyTextSizeToDom(textSize);
        const { scope, signedIn } = get();
        if (scope === "account" && signedIn) saveToAccount({ textSize });
      },

      syncWithAccount: async () => {
        if (typeof fetch === "undefined") return;
        if (!getEditorHost().site.api) {
          set({ signedIn: false });
          return;
        }
        let answer: { signedIn?: unknown; mode?: unknown; textSize?: unknown };
        try {
          const res = await fetch(ACCOUNT_THEME_URL, { cache: "no-store" });
          if (!res.ok) return;
          answer = await res.json();
        } catch {
          return;
        }
        const signedIn = answer.signedIn === true;
        set({ signedIn });
        if (!signedIn || get().scope !== "account") return;
        // The account's choices win; one it has not made yet takes this browser's.
        const missing: { mode?: ThemeMode; textSize?: TextSize } = {};
        const mode = answer.mode;
        if (mode === "light" || mode === "dark") {
          if (mode !== get().mode || get().followDevice) {
            set({ mode, isDark: mode === "dark", followDevice: false });
            applyThemeToDom(mode);
          }
        } else if (!get().followDevice) {
          missing.mode = get().mode;
        }
        const textSize = answer.textSize;
        if (isTextSize(textSize)) {
          if (textSize !== get().textSize) {
            set({ textSize });
            applyTextSizeToDom(textSize);
          }
        } else {
          missing.textSize = get().textSize;
        }
        if (missing.mode || missing.textSize) saveToAccount(missing);
      },
    }),
    {
      name: THEME_STORAGE_KEY,
      // Version 1 (2026-12-07) adds followDevice. Before it every browser saved "light" without
      // being asked, so only a saved "dark" was surely someone's choice.
      version: 1,
      migrate: (persisted, version) => {
        const state = (persisted ?? {}) as Partial<ThemeState>;
        if (version < 1 || typeof state.followDevice !== "boolean") {
          state.followDevice = state.mode !== "dark";
        }
        return state as ThemeState;
      },
      partialize: (state) => ({
        mode: state.mode,
        followDevice: state.followDevice,
        scope: state.scope,
        textSize: state.textSize,
      }),
      onRehydrateStorage: () => (state) => {
        if (state) {
          if (state.followDevice) state.mode = deviceMode();
          const isDark = state.mode === "dark";
          state.isDark = isDark;
          if (state.scope !== "browser") state.scope = "account";
          if (!isTextSize(state.textSize)) state.textSize = "normal";
          applyThemeToDom(state.mode, !state.followDevice);
          applyTextSizeToDom(state.textSize);
        }
      },
    },
  ),
);

// Follow the device when its setting changes, until the person picks light or dark.
if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => {
    const { followDevice, mode } = useThemeStore.getState();
    if (!followDevice) return;
    const next = deviceMode();
    if (next === mode) return;
    useThemeStore.setState({ mode: next, isDark: next === "dark" });
    applyThemeToDom(next, false);
  });
}
