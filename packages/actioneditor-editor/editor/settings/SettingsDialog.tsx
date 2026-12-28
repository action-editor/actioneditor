import React, { useCallback, useEffect, useMemo } from "react";
import { Settings, Bot, Key, Brain, CreditCard, Cpu, HardDrive, Puzzle, Cloud, Link2, HandCoins, FileText, Package } from "lucide-react";
import { useTranslations } from "use-intl";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@actioneditor/ui";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { useSettingsStore, type SettingsTab } from "../../stores/settings-store";
import { GeneralPanel } from "./GeneralPanel";
import { OwnAiKeysPanel } from "./OwnAiKeysPanel";
import { AiAppsPanel } from "./AiAppsPanel";
import { AiAccountKeys } from "./AiAccountKeys";
import { KeysPanel } from "./KeysPanel";
import { useUIStore } from "../../stores/ui-store";
import { AiModelsSettings } from "../AiModelsPanel";
import { PlanPanel } from "./PlanPanel";
import { EarningsPanel } from "./EarningsPanel";
import { MyPagePanel } from "./MyPagePanel";
import { GpuMachinePanel } from "./GpuMachinePanel";
import { OwnCloudPanel } from "./OwnCloudPanel";
import { OwnSpacePanel } from "./OwnSpacePanel";
import { ComputeConnectionsPanel } from "./ComputeConnectionsPanel";
import { LocalAiPanel } from "./LocalAiPanel";
import { PluginsPanel } from "./PluginsPanel";
import { PresetPacksPanel } from "./PresetPacksPanel";
import { StoragePanel } from "./StoragePanel";
import { ConnectionsPanel } from "./ConnectionsPanel";
import { noteSettingsDialog, settingsTabFromAddress } from "./settings-address";
import { builtinPart, isPartHidden, resolveSettingsTab, SETTINGS_TAB_IDS, type SettingsTabId } from "../builtin-parts";
import { useHiddenParts } from "../use-builtin-parts";

/** What a tab's body is handed. */
interface SettingsTabContext {
  /** A guest's editor: no account to keep keys on. */
  guest: boolean;
}

interface SettingsTabDescriptor {
  id: SettingsTabId;
  /** Its name's key under `editorSettings.tabs`. */
  label: string;
  icon: typeof Settings;
  /** The tab's body. */
  render: (ctx: SettingsTabContext) => React.ReactNode;
}

/**
 * The Settings tabs: each is one descriptor, with its body as `render`. The
 * dialog lists and draws them from here. Their ids and their order are
 * SETTINGS_TAB_IDS (../builtin-parts.ts), which is also where a plugin's
 * `settings.<id>` part ids come from; the check under the list fails the
 * build when the two disagree.
 * A new tab is an id there and one descriptor here, at the same place in
 * both; the dialog's JSX names no tab. test/panel-registry.test.ts reads this
 * list from the source, so keep each descriptor's id and label together.
 */
const TABS = [
  { id: "general", label: "general", icon: Settings, render: () => <GeneralPanel /> },
  // The person's own Drive, Dropbox, S3 and Hugging Face, and where uploads and exports are saved.
  { id: "storage", label: "storage", icon: Cloud, render: () => <StoragePanel /> },
  // The person's own posting service (HighLevel, Upload-Post) and link account.
  { id: "connections", label: "connections", icon: Link2, render: () => <ConnectionsPanel /> },
  { id: "plan", label: "plan", icon: CreditCard, render: () => <PlanPanel /> },
  // The person's referral link, what it earned and where they are paid.
  { id: "earnings", label: "earnings", icon: HandCoins, render: () => <EarningsPanel /> },
  // The person's own page at /u/<handle>.
  { id: "my-page", label: "myPage", icon: FileText, render: () => <MyPagePanel /> },
  { id: "ai-models", label: "aiModels", icon: Brain, render: () => <AiModelsSettings /> },
  { id: "api-keys", label: "apiKeys", icon: Key,
    render: ({ guest }) => (
      <div className="space-y-6">
        {/* Every key, grouped by where it is kept; then HeyGen and the like; then this browser's vault and which key does which work. */}
        <KeysPanel guest={guest} />
        <div className="h-px bg-border" />
        <AiAccountKeys />
        <div className="h-px bg-border" />
        <OwnAiKeysPanel />
      </div>
    ),
  },
  // API keys, tool servers and devices: how an AI app gets into this account.
  { id: "ai-apps", label: "aiApps", icon: Bot, render: () => <AiAppsPanel /> },
  { id: "gpu-machine", label: "gpuMachine", icon: Cpu,
    render: () => (
      <>
        <ComputeConnectionsPanel />
        <GpuMachinePanel />
        <OwnCloudPanel />
        <OwnSpacePanel />
      </>
    ),
  },
  // The person's own ComfyUI, run by the desktop app; in a browser, one line saying so.
  { id: "local-ai", label: "localAi", icon: HardDrive, render: () => <LocalAiPanel /> },
  // Preset packs kept in this browser or app (lib/presets/installed-packs.ts): no account needed, so a guest has it too.
  { id: "preset-packs", label: "presetPacks", icon: Package, render: () => <PresetPacksPanel /> },
  // Always listed. The panel is the plugin list only in the desktop app's
  // bundled editor; in its online window and in a browser it is one line
  // saying where plugins live (PluginsPanel). No plugin can hide this tab:
  // it is where a plugin is switched off (UNHIDEABLE_PARTS, ../builtin-parts.ts).
  { id: "plugins", label: "plugins", icon: Puzzle, render: () => <PluginsPanel /> },
] as const satisfies readonly SettingsTabDescriptor[];

// The list above and SETTINGS_TAB_IDS name the same tabs in the same order.
type TabIds<T extends readonly { id: string }[]> = { readonly [K in keyof T]: T[K] extends { id: infer Id } ? Id : never };
const _tabsMatchIds: typeof SETTINGS_TAB_IDS = null as unknown as TabIds<typeof TABS>;
const _idsMatchTabs: TabIds<typeof TABS> = null as unknown as typeof SETTINGS_TAB_IDS;
void _tabsMatchIds;
void _idsMatchTabs;

const ARTIFACT_TABS = new Set<SettingsTabId>(["general", "preset-packs", "plugins"]);

export const SettingsDialog: React.FC = () => {
  const { settingsOpen, settingsTab: storedTab, closeSettings, openSettings } = useSettingsStore();
  const t = useTranslations("editorSettings");
  const guest = useUIStore((s) => s.sessionMode === "guest");

  // A plugin may hide tabs (`settings.<id>`, services/plugins/builtins.ts).
  // The gate is isPartHidden, which never hides the Plugins tab: a person
  // must always be able to reach the switch that turns a plugin off. So the
  // list is never empty, and when the stored tab is hidden (or is not a tab
  // at all) the dialog draws the first one listed instead of nothing. The
  // stored choice is left alone: it comes back with the tab.
  const hiddenParts = useHiddenParts();
  const tabs = useMemo(
    () =>
      TABS.filter(
        (tab) =>
          !isPartHidden(builtinPart("settings", tab.id), hiddenParts) &&
          // The Claude artifact has no account, no internet and Claude as its AI: only the tabs that work in it.
          (!isClaudeArtifact() || ARTIFACT_TABS.has(tab.id)),
      ),
    [hiddenParts],
  );
  const settingsTab = resolveSettingsTab(storedTab, hiddenParts);
  const activeTab = tabs.find((tab) => tab.id === settingsTab) ?? tabs[0];

  const setTab = useCallback((tab: SettingsTab) => {
    openSettings(tab);
  }, [openSettings]);

  // The Experience tab (per-install mode and campaign allowlist) is retired;
  // a caller that still opens it lands on General. The AI Keys tab ("api-keys")
  // holds a person's own Claude, OpenAI and Gemini keys (OwnAiKeysPanel): the
  // ones kept on the account, and the ones kept only in this browser behind a
  // master password. Keys that let an AI app into this account are on the
  // Connect AI apps tab (AiAppsPanel).
  useEffect(() => {
    if (storedTab === "experience") {
      openSettings("general");
    }
  }, [storedTab, openSettings]);

  useEffect(() => noteSettingsDialog(), []);

  // An address can open Settings at a tab (`?settings=storage`, lib links and
  // tool answers use it), and a sign-in that left the page comes back with
  // its own result flag: the tab that reads it opens. `settings` is taken off
  // the address; a result flag is left for its panel, which reads and removes it.
  useEffect(() => {
    const url = new URL(window.location.href);
    const tab = settingsTabFromAddress(url.searchParams);
    if (!tab) return;
    if (url.searchParams.has("settings")) {
      url.searchParams.delete("settings");
      window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
    }
    openSettings(tab);
  }, [openSettings]);

  return (
    <Dialog open={settingsOpen} onOpenChange={(open) => !open && closeSettings()}>
      <DialogContent className="sm:max-w-2xl max-h-[85vh] bg-background flex flex-col overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Settings size={18} className="text-primary" />
            {t("title")}
          </DialogTitle>
          <DialogDescription>{t(isClaudeArtifact() ? "descriptionArtifact" : "description")}</DialogDescription>
        </DialogHeader>

        <div role="tablist" aria-label={t("title")} className="flex flex-wrap gap-1 p-1 bg-muted rounded-md">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              role="tab"
              aria-selected={settingsTab === tab.id}
              aria-controls={`settings-tabpanel-${tab.id}`}
              id={`settings-tab-${tab.id}`}
              onClick={() => setTab(tab.id)}
              className={`flex items-center gap-1.5 px-3 py-1.5 text-2 font-medium rounded-sm transition-colors ${
                settingsTab === tab.id
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <tab.icon size={14} />
              {t(`tabs.${tab.label}`)}
            </button>
          ))}
        </div>

        <div
          role="tabpanel"
          id={`settings-tabpanel-${settingsTab}`}
          aria-labelledby={`settings-tab-${settingsTab}`}
          {...(settingsTab === "ai-models" ? { "data-tour": "ai-models-panel" } : {})}
          className="relative flex-1 overflow-y-auto pr-1 mt-2"
        >
          {activeTab?.render({ guest })}
        </div>
      </DialogContent>
    </Dialog>
  );
};
