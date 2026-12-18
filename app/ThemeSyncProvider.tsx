"use client";

import { useEffect } from "react";
import { isDesktopBuild } from "@/lib/editor/session";
import {
  applyTextSizeToDom,
  isTextSize,
  THEME_STORAGE_KEY,
  useThemeStore,
} from "@/packages/actioneditor-editor/stores/theme-store";

/**
 * Client component mounted once in the root layout.
 *
 * On hydration the Zustand `persist` middleware rehydrates the store from
 * localStorage and calls `applyThemeToDom` (via `onRehydrateStorage`),
 * which sets `.light`/`.dark` on `<html>`, `colorScheme`, and the
 * `app-theme` cookie that `ThemeScript` (app/theme-script.tsx) reads.
 *
 * This component subscribes to the store so React re-renders if the theme
 * changes at runtime, and it also listens for `storage` events so that
 * switching theme, text size (or where they are saved) in one tab propagates to other open
 * tabs. Once per page it asks /api/account/theme for the account's choice,
 * which wins when this browser is set to "Save to my account".
 */
export function ThemeSyncProvider() {
  const mode = useThemeStore((s) => s.mode);

  // The account's choice, when this browser follows the account.
  // Not in the desktop app's own copy: it has no account and no /api to ask. This runs before a
  // page has installed its editor host, so the store's own check (site.api) cannot be relied on here.
  useEffect(() => {
    if (isDesktopBuild()) return;
    void useThemeStore.getState().syncWithAccount();
  }, []);

  // Cross-tab sync: listen for localStorage changes from other tabs.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== THEME_STORAGE_KEY || !e.newValue) return;
      try {
        const parsed = JSON.parse(e.newValue);
        const store = useThemeStore.getState();
        const newScope = parsed?.state?.scope;
        if ((newScope === "account" || newScope === "browser") && newScope !== store.scope) {
          useThemeStore.setState({ scope: newScope });
        }
        const newTextSize = parsed?.state?.textSize;
        if (isTextSize(newTextSize) && newTextSize !== store.textSize) {
          useThemeStore.setState({ textSize: newTextSize });
          applyTextSizeToDom(newTextSize);
        }
        const newMode = parsed?.state?.mode;
        const newFollow = parsed?.state?.followDevice;
        if (typeof newFollow === "boolean" && newFollow !== store.followDevice) {
          useThemeStore.setState({ followDevice: newFollow });
        }
        if ((newMode === "light" || newMode === "dark") && newMode !== store.mode) {
          // The other tab already saved it to the account; only repaint here.
          useThemeStore.setState({ mode: newMode, isDark: newMode === "dark" });
        }
      } catch {
        // Ignore malformed values
      }
    };

    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // Safety net: re-apply DOM classes after hydration in case SSR and
  // client disagree (e.g. the inline script set "dark" but React hydrated
  // the <html> with no class).
  useEffect(() => {
    const root = document.documentElement;
    const isDark = mode === "dark";
    const expected = isDark ? "dark" : "light";
    if (!root.classList.contains(expected)) {
      root.classList.remove("light", "dark");
      root.classList.add(expected);
      root.style.colorScheme = expected;
    }
  }, [mode]);

  return null;
}
