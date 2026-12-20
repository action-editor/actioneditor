"use client";

import { DropdownMenuItem, Switch } from "@actioneditor/ui";
import { Cloud, Moon, Type } from "lucide-react";
import { useTranslations } from "use-intl";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { getEditorHost } from "@/packages/editor-host";
import { TEXT_SIZES, useThemeStore } from "../stores/theme-store";

/**
 * The theme controls: Dark mode, Text size (Normal / Large / Larger), and
 * Save to my account (on by default; off keeps both choices in this browser
 * only). Guests have no account, so that switch is off and disabled with a note.
 */
function useThemeSwitches() {
  const mode = useThemeStore((s) => s.mode);
  const scope = useThemeStore((s) => s.scope);
  const signedIn = useThemeStore((s) => s.signedIn);
  const toggleTheme = useThemeStore((s) => s.toggleTheme);
  const setScope = useThemeStore((s) => s.setScope);
  const t = useTranslations("themeMenu");
  // Until the server answers (and where it never does: the desktop app's
  // offline copy), the editor's host says whether there is an account.
  const guest =
    signedIn === false || (signedIn === null && !getEditorHost().storage.account);
  return {
    dark: mode === "dark",
    toggleDark: toggleTheme,
    onAccount: scope === "account" && !guest,
    accountDisabled: guest,
    accountNote: guest
      ? t("signInToSave")
      : scope === "account"
        ? t("everyBrowser")
        : t("thisBrowserOnly"),
    toggleAccount: () => setScope(scope === "account" ? "browser" : "account"),
  };
}

const ROW = "flex w-full items-center gap-2";

/** Three buttons, one per size; the chosen one is highlighted. */
function TextSizeChoice({ iconSize }: { iconSize: number }) {
  const textSize = useThemeStore((s) => s.textSize);
  const setTextSize = useThemeStore((s) => s.setTextSize);
  const t = useTranslations("themeMenu");
  return (
    <div className="flex w-full flex-col gap-1.5 px-2 py-1.5">
      <span className={`${ROW} text-text-primary`}>
        <Type size={iconSize} className="text-text-secondary" />
        <span>{t("textSize")}</span>
      </span>
      <div role="radiogroup" aria-label={t("textSize")} className="flex gap-1 rounded-md bg-background-tertiary p-0.5">
        {TEXT_SIZES.map((size) => (
          <button
            key={size}
            type="button"
            role="radio"
            aria-checked={textSize === size}
            onClick={() => setTextSize(size)}
            className={`flex-1 rounded px-2 py-1 text-1 transition-colors ${
              textSize === size
                ? "bg-primary text-primary-foreground font-medium"
                : "text-text-secondary hover:bg-background-elevated hover:text-text-primary"
            }`}
          >
            {t(`textSizes.${size}`)}
          </button>
        ))}
      </div>
    </div>
  );
}

/** For a DropdownMenuContent. The menu stays open while switching. */
export function ThemeMenuItems() {
  const s = useThemeSwitches();
  const t = useTranslations("themeMenu");
  return (
    <>
      <DropdownMenuItem
        className="gap-2"
        onSelect={(e) => {
          e.preventDefault();
          s.toggleDark();
        }}
      >
        <span className={ROW}>
          <Moon size={14} />
          <span className="flex-1">{t("darkMode")}</span>
          <Switch checked={s.dark} tabIndex={-1} aria-hidden className="pointer-events-none scale-75" />
        </span>
      </DropdownMenuItem>
      <TextSizeChoice iconSize={14} />
      {/* The Claude artifact has no account to save to. */}
      {isClaudeArtifact() ? null : (
      <DropdownMenuItem
        className="gap-2"
        disabled={s.accountDisabled}
        onSelect={(e) => {
          e.preventDefault();
          s.toggleAccount();
        }}
      >
        <span className={ROW}>
          <Cloud size={14} />
          <span className="flex flex-1 flex-col">
            <span>{t("saveToAccount")}</span>
            <span className="text-11px text-text-muted">{s.accountNote}</span>
          </span>
          <Switch
            checked={s.onAccount}
            disabled={s.accountDisabled}
            tabIndex={-1}
            aria-hidden
            className="pointer-events-none scale-75"
          />
        </span>
      </DropdownMenuItem>
      )}
    </>
  );
}

/**
 * A switch drawn without a <button> of its own, for a row that is already a button: Switch is a
 * <button>, and one inside another is invalid HTML (React warns, and hydration can break).
 * Same look as Switch at scale-75; the row button carries role="switch" and aria-checked.
 */
function SwitchLook({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      data-state={checked ? "checked" : "unchecked"}
      className="inline-flex h-6 w-11 shrink-0 scale-75 items-center rounded-full border-2 border-transparent transition-colors data-[state=checked]:bg-primary data-[state=unchecked]:bg-input"
    >
      <span
        data-state={checked ? "checked" : "unchecked"}
        className="block h-5 w-5 rounded-full bg-background shadow-lg transition-transform data-[state=checked]:translate-x-5 data-[state=unchecked]:translate-x-0"
      />
    </span>
  );
}

/** For the phone menu, which is a list of plain buttons. */
export function ThemeMenuButtons({ buttonClassName }: { buttonClassName: string }) {
  const s = useThemeSwitches();
  const t = useTranslations("themeMenu");
  return (
    <>
      <button type="button" role="switch" aria-checked={s.dark} onClick={s.toggleDark} className={buttonClassName}>
        <Moon size={16} className="text-text-secondary" />
        <span className="flex-1 text-left">{t("darkMode")}</span>
        <SwitchLook checked={s.dark} />
      </button>
      <TextSizeChoice iconSize={16} />
      {isClaudeArtifact() ? null : (
      <button
        type="button"
        role="switch"
        aria-checked={s.onAccount}
        onClick={s.toggleAccount}
        disabled={s.accountDisabled}
        className={`${buttonClassName} disabled:opacity-50`}
      >
        <Cloud size={16} className="text-text-secondary" />
        <span className="flex flex-1 flex-col text-left">
          <span>{t("saveToAccount")}</span>
          <span className="text-11px text-text-muted">{s.accountNote}</span>
        </span>
        <SwitchLook checked={s.onAccount} />
      </button>
      )}
    </>
  );
}
