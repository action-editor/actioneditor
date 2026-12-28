import React, { useState, useEffect, useCallback, useRef } from "react";
import { askConfirm } from "@/lib/editor/web-confirm";
import {
  ChevronDown,
  Plus,
  FolderOpen,
  Clock,
  Check,
  Pencil,
  FileVideo,
  Copy,
  ExternalLink,
  Loader2,
  Trash2,
  Presentation,
} from "lucide-react";
import { useTranslations } from "use-intl";
import { requestPptxImport } from "@/lib/template/pptx-import";
import { Input } from "@actioneditor/ui";
import { BLANK_TEMPLATE_EDIT, isLocalTemplateId } from "@/lib/editor/session";
import { getEditorHost } from "@/packages/editor-host";
import { useProjectStore } from "../stores/project-store";
import { autoSaveManager, type AutoSaveMetadata } from "../services/auto-save";
import { openEditorTab } from "../services/editor-tabs";
import { readLocalTemplate } from "../services/local-projects";
import { TemplateSourcesSection } from "./TemplateSourcesSection";

/** Minimal shape for a server-side template returned by the host. */
interface HostTemplate {
  id: string;
  name: string;
  is_builtin?: boolean;
  user_id?: string | null;
  kind?: string;
  /** Saved in this browser only ("On this device"). */
  local?: boolean;
  /** A project saved on the WordPress site the editor was opened from (integrations/wordpress/host/project-sync.ts). */
  site?: { access: string; owner: string; modified: number };
}

type TemplateFilter = "all" | "mine" | "starters";

function formatTimeAgo(
  timestamp: number,
  t: ReturnType<typeof useTranslations<"editorPanelsB.projectSwitcher">>,
): string {
  const seconds = Math.floor((Date.now() - timestamp) / 1000);
  if (seconds < 60) return t("justNow");
  if (seconds < 3600) {
    return t("minutesAgo", { count: Math.floor(seconds / 60) });
  }
  if (seconds < 86400) {
    return t("hoursAgo", { count: Math.floor(seconds / 3600) });
  }
  return t("daysAgo", { count: Math.floor(seconds / 86400) });
}

// ─── Host hook helpers ────────────────────────────────────────────────
function getHostListTemplates() {
  return (window as unknown as Record<string, unknown>)
    .__mediaEditorListTemplates as
    | (() => Promise<HostTemplate[]>)
    | undefined;
}

function getHostOpenTemplate() {
  return (window as unknown as Record<string, unknown>)
    .__mediaEditorOpenTemplate as
    | ((id: string) => Promise<void>)
    | undefined;
}

function getHostCloneTemplate() {
  return (window as unknown as Record<string, unknown>)
    .__mediaEditorCloneTemplate as
    | ((name?: string) => Promise<void>)
    | undefined;
}

function getHostDeleteTemplate() {
  return (window as unknown as Record<string, unknown>)
    .__mediaEditorDeleteTemplate as
    | ((id?: string) => Promise<void>)
    | undefined;
}

function getHostCanDeleteCurrent(): boolean {
  return !!(window as unknown as Record<string, unknown>)
    .__mediaEditorCanDeleteCurrent;
}

function getHostImportAsNewTemplate() {
  return (window as unknown as Record<string, unknown>)
    .__mediaEditorImportAsNewTemplate as
    | ((edit: Record<string, unknown>, name?: string) => Promise<void>)
    | undefined;
}

function getHostCreateBlankTemplate() {
  return (window as unknown as Record<string, unknown>)
    .__mediaEditorCreateBlankTemplate as
    | (() => Promise<void>)
    | undefined;
}

function getHostCurrentUserId(): string | null {
  const share = (window as unknown as Record<string, unknown>)
    .__mediaEditorShareContext as { userId?: string | null } | undefined;
  return typeof share?.userId === "string" && share.userId ? share.userId : null;
}

function hostTemplateOwned(tpl: HostTemplate): boolean {
  if (tpl.is_builtin) return false;
  if (tpl.site) return tpl.site.access === "owner";
  if (tpl.local) return true;
  const userId = getHostCurrentUserId();
  return !!userId && !!tpl.user_id && tpl.user_id === userId;
}

export const ProjectSwitcher: React.FC = () => {
  const t = useTranslations("editorPanelsB.projectSwitcher");
  const tPptx = useTranslations("pptxImport");
  const { project, createNewProject, recoverFromAutoSave, renameProject } = useProjectStore();
  const [isOpen, setIsOpen] = useState(false);
  const [savedProjects, setSavedProjects] = useState<AutoSaveMetadata[]>([]);
  const [isEditing, setIsEditing] = useState(false);
  const [editName, setEditName] = useState(project.name);
  const [isLoading, setIsLoading] = useState(false);
  const [isCloning, setIsCloning] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [menuError, setMenuError] = useState<string | null>(null);
  const [showBrowse, setShowBrowse] = useState(false);
  const [browseTemplates, setBrowseTemplates] = useState<HostTemplate[]>([]);
  const [isBrowseLoading, setIsBrowseLoading] = useState(false);
  const [search, setSearch] = useState("");
  const [templateFilter, setTemplateFilter] = useState<TemplateFilter>("all");
  const dropdownRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  // Check if host hooks are available (only in app/GHL contexts)
  const hasHostHooks = typeof getHostListTemplates() === "function";

  useEffect(() => {
    const loadSavedProjects = async () => {
      try {
        await autoSaveManager.initialize();
        const saves = await autoSaveManager.checkForRecovery();
        const uniqueProjects = saves.reduce((acc, save) => {
          const existing = acc.find((s) => s.projectId === save.projectId);
          if (!existing || save.timestamp > existing.timestamp) {
            return [...acc.filter((s) => s.projectId !== save.projectId), save];
          }
          return acc;
        }, [] as AutoSaveMetadata[]);
        setSavedProjects(uniqueProjects.sort((a, b) => b.timestamp - a.timestamp));
      } catch (err) {
        console.warn("[ProjectSwitcher] Failed to load saved templates:", err);
      }
    };

    if (isOpen) {
      loadSavedProjects();
    }
  }, [isOpen]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setIsOpen(false);
        setIsEditing(false);
        setShowBrowse(false);
        setSearch("");
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  useEffect(() => {
    if (isEditing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [isEditing]);

  useEffect(() => {
    setEditName(project.name);
  }, [project.name]);

  useEffect(() => {
    if (isOpen && searchRef.current) searchRef.current.focus();
  }, [isOpen, showBrowse]);

  const handleSaveName = useCallback(async () => {
    const trimmedName = editName.trim();
    if (trimmedName && trimmedName !== project.name) {
      await renameProject(trimmedName);
    }
    setIsEditing(false);
  }, [editName, project.name, renameProject]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Enter") {
        handleSaveName();
      } else if (e.key === "Escape") {
        setEditName(project.name);
        setIsEditing(false);
      }
    },
    [handleSaveName, project.name]
  );

  const handleNewProject = useCallback(async () => {
    const createBlank = getHostCreateBlankTemplate();
    const importAsNew = getHostImportAsNewTemplate();
    if (createBlank || importAsNew) {
      setIsLoading(true);
      try {
        if (createBlank) {
          await createBlank();
        } else {
          await importAsNew!(BLANK_TEMPLATE_EDIT, "Untitled template");
        }
      } catch (err) {
        console.error("[ProjectSwitcher] Failed to create template:", err);
        setIsLoading(false);
      }
      return;
    }
    createNewProject();
    setIsOpen(false);
  }, [createNewProject]);

  // An account's template opens in this same page: the menu closes, and is ready for the next one.
  const openFromMenu = useCallback(
    async (open: () => Promise<void>) => {
      setIsLoading(true);
      setMenuError(null);
      try {
        await open();
        setIsOpen(false);
        setSearch("");
      } catch (err) {
        console.error("[ProjectSwitcher] Failed to open template:", err);
        setMenuError(t("openFailed"));
      } finally {
        setIsLoading(false);
      }
    },
    [t],
  );

  const handleSwitchProject = useCallback(
    (save: AutoSaveMetadata) =>
      openFromMenu(async () => {
        // Opened as from the list above: the host saves what is open first, and
        // this one's saves go to itself. The auto-save's copy is for a project
        // on this device that was never saved.
        const onlyCopy =
          !getEditorHost().storage.account && !(await readLocalTemplate(save.projectId));
        if (getHostOpenTemplate() && !onlyCopy) {
          await openEditorTab({ templateId: save.projectId, title: save.projectName });
        } else {
          await autoSaveManager.saveProjectNow();
          if (!(await recoverFromAutoSave(save.id))) throw new Error("The copy is gone");
        }
      }),
    [openFromMenu, recoverFromAutoSave],
  );

  // ─── Host-powered template operations ──────────────────────────────

  const handleOpenBrowse = useCallback(async () => {
    const listFn = getHostListTemplates();
    if (!listFn) return;

    setShowBrowse(true);
    setIsBrowseLoading(true);
    try {
      const templates = await listFn();
      // Filter out the current template
      setBrowseTemplates(
        templates.filter((t) => t.id !== project.id && t.kind !== "instance"),
      );
    } catch (err) {
      console.error("[ProjectSwitcher] Failed to list templates:", err);
      setBrowseTemplates([]);
    } finally {
      setIsBrowseLoading(false);
    }
  }, [project.id]);

  const handleOpenTemplate = useCallback(
    async (templateId: string, name?: string) => {
      if (!getHostOpenTemplate()) return;
      // Opens as a tab: the template being left behind stays an open session,
      // so an agent working in it keeps working.
      await openFromMenu(() => openEditorTab({ templateId, title: name }));
    },
    [openFromMenu],
  );

  const handleCloneTemplate = useCallback(async () => {
    const cloneFn = getHostCloneTemplate();
    if (!cloneFn) return;

    setIsCloning(true);
    try {
      await cloneFn();
      // Navigation happens inside the host
    } catch (err) {
      console.error("[ProjectSwitcher] Failed to clone template:", err);
      setIsCloning(false);
    }
  }, []);

  const confirmDelete = useCallback((name: string) => {
    return askConfirm(t("confirmDelete", { name }), "delete");
  }, [t]);

  const handleDeleteCurrent = useCallback(async () => {
    const deleteFn = getHostDeleteTemplate();
    if (!deleteFn || !getHostCanDeleteCurrent()) return;
    if (!(await confirmDelete(project.name))) return;

    setIsDeleting(true);
    setMenuError(null);
    try {
      await deleteFn();
      // Host navigates away when the open file is deleted
    } catch (err) {
      console.error("[ProjectSwitcher] Failed to delete template:", err);
      setMenuError(err instanceof Error ? err.message : t("deleteFailed"));
      setIsDeleting(false);
    }
  }, [confirmDelete, project.name, t]);

  const handleDeleteBrowse = useCallback(
    async (tpl: HostTemplate, e: React.MouseEvent) => {
      e.stopPropagation();
      const deleteFn = getHostDeleteTemplate();
      if (!deleteFn || !hostTemplateOwned(tpl)) return;
      if (!(await confirmDelete(tpl.name))) return;

      setIsDeleting(true);
      setMenuError(null);
      try {
        await deleteFn(tpl.id);
        setBrowseTemplates((prev) => prev.filter((t) => t.id !== tpl.id));
      } catch (err) {
        console.error("[ProjectSwitcher] Failed to delete template:", err);
        setMenuError(err instanceof Error ? err.message : t("deleteFailed"));
      } finally {
        setIsDeleting(false);
      }
    },
    [confirmDelete, t],
  );

  // A guest opens what is on this device, not the templates of an account that
  // was signed in here.
  const otherProjects = savedProjects.filter(
    (s) =>
      s.projectId !== project.id &&
      (getEditorHost().storage.account || isLocalTemplateId(s.projectId)),
  );

  const matchesSearch = (name: string) =>
    !search.trim() || name.toLowerCase().includes(search.trim().toLowerCase());

  const filteredBrowse = browseTemplates.filter((tpl) => {
    if (!matchesSearch(tpl.name)) return false;
    if (templateFilter === "starters") return !!tpl.is_builtin;
    if (templateFilter === "mine") return !tpl.is_builtin && !tpl.local && !tpl.site;
    return true;
  });

  const filteredRecent = otherProjects.filter((save) => matchesSearch(save.projectName));

  return (
    <div data-tour="project-switcher" className="relative" ref={dropdownRef}>
      <button
        onClick={() => { setIsOpen(!isOpen); setShowBrowse(false); }}
        className="flex items-center gap-2 px-3 py-2 rounded-lg hover:bg-background-secondary transition-colors group max-w-[min(200px,100%)]"
      >
        <FileVideo className="w-4 h-4 text-primary shrink-0" />
        <span className="text-2 font-medium text-text-primary truncate">
          {project.name}
        </span>
        <ChevronDown
          className={`w-3.5 h-3.5 text-text-muted transition-transform duration-200 shrink-0 ${
            isOpen ? "rotate-180" : ""
          }`}
        />
      </button>

      {isOpen && (
        <div className="absolute top-full left-0 mt-2 w-72 bg-background border border-border rounded-xl shadow-2xl overflow-hidden z-(--layer-float) animate-in fade-in slide-in-from-top-2 duration-150">
          <div className="px-3 pt-3">
            <Input
              ref={searchRef}
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("searchPlaceholder")}
              className="h-8 text-2 bg-background-secondary"
            />
          </div>
          {/* ─── Current Template ─── */}
          <div className="p-3 border-b border-border">
            <div className="text-1 font-medium text-text-muted uppercase tracking-wider mb-2">
              {t("currentTemplate")}
            </div>
            {isEditing ? (
              <div className="flex items-center gap-2">
                <Input
                  ref={inputRef}
                  type="text"
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  onBlur={handleSaveName}
                  onKeyDown={handleKeyDown}
                  className="flex-1 bg-background-secondary border-primary text-text-primary"
                />
                <button
                  onClick={handleSaveName}
                  className="p-2 bg-primary text-primary-foreground rounded-lg hover:bg-primary-hover transition-colors"
                >
                  <Check className="w-4 h-4" />
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-2 p-2 bg-background-secondary rounded-lg group">
                <FileVideo className="w-4 h-4 text-primary shrink-0" />
                <span className="flex-1 text-2 font-medium text-text-primary truncate">
                  {project.name}
                </span>
                <button
                  onClick={() => setIsEditing(true)}
                  className="p-1.5 rounded-md text-text-muted hover:text-text-primary hover:bg-background-tertiary transition-colors opacity-0 group-hover:opacity-100"
                  title={t("rename")}
                >
                  <Pencil className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>

          {/* ─── Template Actions ─── */}
          <div className="p-2 space-y-0.5">
            {/* + New Template */}
            <button
              onClick={() => void handleNewProject()}
              disabled={isLoading}
              className="w-full flex items-center gap-3 px-3 py-2.5 rounded-lg hover:bg-background-secondary transition-colors text-left group disabled:opacity-50"
            >
              <div className="p-1.5 bg-primary/10 rounded-md text-primary group-hover:bg-primary/20 transition-colors">
                <Plus className="w-4 h-4" />
              </div>
              <div className="flex-1">
                <div className="text-2 font-medium text-text-primary">{t("newTemplate")}</div>
                <div className="text-1 text-text-muted">{t("newTemplateHint")}</div>
              </div>
            </button>

            {/* Import PowerPoint: a new template from a deck (PptxImportDialog, mounted by the host) */}
            {getHostImportAsNewTemplate() && (
              <button
                type="button"
                onClick={() => {
                  setIsOpen(false);
                  requestPptxImport();
                }}
                disabled={isLoading}
                className="w-full flex items-center gap-3 px-3 py-2.5 rounded-lg hover:bg-background-secondary transition-colors text-left group disabled:opacity-50"
              >
                <div className="p-1.5 bg-primary/10 rounded-md text-primary group-hover:bg-primary/20 transition-colors">
                  <Presentation className="w-4 h-4" />
                </div>
                <div className="flex-1">
                  <div className="text-2 font-medium text-text-primary">{tPptx("menuItem")}</div>
                  <div className="text-1 text-text-muted">{tPptx("menuHint")}</div>
                </div>
              </button>
            )}

            {/* Open Another Template (only when host hooks available) */}
            {hasHostHooks && (
              <button
                onClick={handleOpenBrowse}
                disabled={isLoading}
                className="w-full flex items-center gap-3 px-3 py-2.5 rounded-lg hover:bg-background-secondary transition-colors text-left group disabled:opacity-50"
              >
                <div className="p-1.5 bg-accent-9/10 rounded-md text-accent-11 group-hover:bg-accent-10/20 transition-colors">
                  <ExternalLink className="w-4 h-4" />
                </div>
                <div className="flex-1">
                  <div className="text-2 font-medium text-text-primary">{t("openAnother")}</div>
                  <div className="text-1 text-text-muted">{t("openAnotherHint")}</div>
                </div>
              </button>
            )}

            {/* Clone Current Template (only when host hooks available) */}
            {hasHostHooks && (
              <button
                onClick={handleCloneTemplate}
                disabled={isCloning || isDeleting}
                className="w-full flex items-center gap-3 px-3 py-2.5 rounded-lg hover:bg-background-secondary transition-colors text-left group disabled:opacity-50"
              >
                <div className="p-1.5 bg-amber-9/10 rounded-md text-amber-11 group-hover:bg-amber-10/20 transition-colors">
                  {isCloning ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Copy className="w-4 h-4" />
                  )}
                </div>
                <div className="flex-1">
                  <div className="text-2 font-medium text-text-primary">
                    {isCloning ? t("cloning") : t("clone")}
                  </div>
                  <div className="text-1 text-text-muted">
                    {t("cloneHint")}
                  </div>
                </div>
              </button>
            )}

            {hasHostHooks && getHostCanDeleteCurrent() && (
              <button
                onClick={() => void handleDeleteCurrent()}
                disabled={isDeleting || isCloning}
                className="w-full flex items-center gap-3 px-3 py-2.5 rounded-lg hover:bg-red-10/10 transition-colors text-left group disabled:opacity-50"
              >
                <div className="p-1.5 bg-red-9/10 rounded-md text-red-11 group-hover:bg-red-10/20 transition-colors">
                  {isDeleting ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Trash2 className="w-4 h-4" />
                  )}
                </div>
                <div className="flex-1">
                  <div className="text-2 font-medium text-red-11">
                    {isDeleting ? t("deleting") : t("deleteCurrent")}
                  </div>
                  <div className="text-1 text-text-muted">
                    {t("deleteCurrentHint")}
                  </div>
                </div>
              </button>
            )}
            {menuError ? (
              <p className="px-3 py-1 text-1 text-red-11">{menuError}</p>
            ) : null}
          </div>

          {/* ─── Browse Templates Panel (slides in) ─── */}
          {showBrowse && (
            <>
              <div className="px-3 py-2 border-t border-border space-y-2">
                <div className="flex flex-wrap gap-1">
                  <button
                    type="button"
                    onClick={() => setTemplateFilter("all")}
                    className={`text-10px px-1.5 py-0.5 rounded-full ${templateFilter === "all" ? "bg-primary/15 text-primary" : "bg-background-tertiary text-text-muted"}`}
                  >
                    {t("filterAll")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setTemplateFilter("mine")}
                    className={`text-10px px-1.5 py-0.5 rounded-full ${templateFilter === "mine" ? "bg-primary/15 text-primary" : "bg-background-tertiary text-text-muted"}`}
                  >
                    {t("filterMine")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setTemplateFilter("starters")}
                    className={`text-10px px-1.5 py-0.5 rounded-full ${templateFilter === "starters" ? "bg-primary/15 text-primary" : "bg-background-tertiary text-text-muted"}`}
                  >
                    {t("filterStarters")}
                  </button>
                </div>
                <div className="text-1 font-medium text-text-muted uppercase tracking-wider flex items-center gap-2">
                  <FolderOpen className="w-3 h-3" />
                  {t("yourTemplates")}
                </div>
              </div>
              <div className="max-h-52 overflow-y-auto px-2 pb-2">
                {isBrowseLoading ? (
                  <div className="flex items-center justify-center gap-2 py-6">
                    <Loader2 className="w-4 h-4 text-text-muted animate-spin" />
                    <span className="text-1 text-text-muted">{t("loading")}</span>
                  </div>
                ) : filteredBrowse.length === 0 ? (
                  <div className="text-center py-6">
                    <p className="text-1 text-text-muted">{t("noneFound")}</p>
                  </div>
                ) : (
                  filteredBrowse.map((tpl) => (
                    <div
                      key={tpl.id}
                      className="flex items-center gap-1 rounded-lg hover:bg-background-secondary group"
                    >
                      <button
                        onClick={() => void handleOpenTemplate(tpl.id, tpl.name)}
                        disabled={isLoading || isDeleting}
                        className="flex-1 min-w-0 flex items-center gap-3 px-3 py-2.5 rounded-lg transition-colors text-left disabled:opacity-50"
                      >
                        <div className="p-1.5 bg-background-tertiary rounded-md text-text-muted group-hover:text-text-secondary transition-colors">
                          <FileVideo className="w-4 h-4" />
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="text-2 font-medium text-text-primary truncate group-hover:text-primary transition-colors">
                            {tpl.name}
                          </div>
                          {tpl.is_builtin ? (
                            <div className="text-10px text-text-muted">{t("starter")}</div>
                          ) : tpl.site ? (
                            <div data-wp-site-project className="text-10px text-text-muted truncate">
                              {tpl.site.access === "owner"
                                ? t("siteYours")
                                : t("siteShared", { owner: tpl.site.owner, access: tpl.site.access })}
                            </div>
                          ) : tpl.local ? (
                            <div className="text-10px text-text-muted">{t("onDevice")}</div>
                          ) : null}
                        </div>
                      </button>
                      {hostTemplateOwned(tpl) ? (
                        <button
                          type="button"
                          onClick={(e) => void handleDeleteBrowse(tpl, e)}
                          disabled={isDeleting || isLoading}
                          title={t("deleteNamed", { name: tpl.name })}
                          aria-label={t("deleteNamed", { name: tpl.name })}
                          className="shrink-0 p-2 mr-1 rounded-md text-text-muted hover:text-red-11 hover:bg-red-10/10 disabled:opacity-50"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      ) : null}
                    </div>
                  ))
                )}
              </div>
              {/* What the site's template sources offer beyond the starters above. Accounts only: a guest's templates live in this browser. */}
              {getHostCurrentUserId() ? (
                <TemplateSourcesSection
                  search={search}
                  disabled={isLoading || isDeleting}
                  onBusyChange={setIsLoading}
                />
              ) : null}
            </>
          )}

          {/* ─── Recent (Auto-saved) Templates ─── */}
          {filteredRecent.length > 0 && (
            <>
              <div className="px-3 py-2 border-t border-border">
                <div className="text-1 font-medium text-text-muted uppercase tracking-wider flex items-center gap-2">
                  <Clock className="w-3 h-3" />
                  {t("recent")}
                </div>
              </div>
              <div className="max-h-64 overflow-y-auto px-2 pb-2">
                {filteredRecent.map((save) => (
                  <button
                    key={save.id}
                    onClick={() => handleSwitchProject(save)}
                    disabled={isLoading}
                    className="w-full flex items-center gap-3 px-3 py-2.5 rounded-lg hover:bg-background-secondary transition-colors text-left group disabled:opacity-50"
                  >
                    <div className="p-1.5 bg-background-tertiary rounded-md text-text-muted group-hover:text-text-secondary transition-colors">
                      <FolderOpen className="w-4 h-4" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="text-2 font-medium text-text-primary truncate group-hover:text-primary transition-colors">
                        {save.projectName}
                      </div>
                      <div className="text-1 text-text-muted">
                        {formatTimeAgo(save.timestamp, t)}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};
