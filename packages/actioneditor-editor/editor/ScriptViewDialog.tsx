import { useState, useCallback, useMemo, useRef } from "react";
import {
  Copy,
  Download,
  Upload,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  FileJson2,
  ArrowLeftRight,
  Loader2,
  Plus,
  Replace,
} from "lucide-react";
import { useTranslations } from "use-intl";
import { Light as SyntaxHighlighter } from "react-syntax-highlighter";
import json from "react-syntax-highlighter/dist/esm/languages/hljs/json";
import { vs2015 } from "react-syntax-highlighter/dist/esm/styles/hljs";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  Button,
} from "@actioneditor/ui";
import { useProjectStore } from "../stores/project-store";
import { useShotstackMetadataStore } from "../stores/shotstack-metadata-store";
import { EDIT_HISTORY_MERGE_KEY, restoreEditHistory, savedHistoryJson } from "../stores/history-persistence";
import { toast } from "../stores/notification-store";
import { boundTemplateFor } from "../services/project-template-binding";
import { leaveRowPreview } from "./generate/row-preview";
import { adoptTemplateMetadata } from "@/lib/ai-director/load-template-into-store";
import { OPENREEL_EXT_MERGE_KEY } from "@/lib/editor/extensions";
import { noteHistoryBase } from "@/lib/template/sync";
import {
  openReelToShotstack,
  shotstackToOpenReel,
  type ShotstackEdit,
  type ORProject,
} from "@/lib/template/converter";
import { toPortableShotstack } from "@/lib/template/portable";

SyntaxHighlighter.registerLanguage("json", json);

type TabId = "export" | "import";

interface ScriptViewDialogProps {
  isOpen: boolean;
  onClose: () => void;
}

export const ScriptViewDialog: React.FC<ScriptViewDialogProps> = ({
  isOpen,
  onClose,
}) => {
  const t = useTranslations("editorPanelsB.scriptViewDialog");
  const { project } = useProjectStore();
  const [activeTab, setActiveTab] = useState<TabId>("export");
  const [importJson, setImportJson] = useState("");
  const [validationState, setValidationState] = useState<{
    valid: boolean;
    errors: string[];
    warnings: string[];
  } | null>(null);
  const [copySuccess, setCopySuccess] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [newTemplateName, setNewTemplateName] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);

  // ─── Build ShotStack JSON from current project state ────────────────
  const shotstackJson = useMemo(() => {
    if (!project) return "";
    try {
      const metadata = useShotstackMetadataStore.getState().getMetadata();
      const projectWithMeta: ORProject = {
        ...(project as unknown as ORProject),
        _shotstack: {
          ...((project as unknown as ORProject)._shotstack ?? {}),
          merge: metadata.merge as Array<{ find: string; replace: string }>,
          rawClipData:
            metadata.rawClipData ??
            ((project as unknown as ORProject)._shotstack?.rawClipData),
          captionSourceBySubtitleId:
            (metadata.captionSourceBySubtitleId ??
              ((project as unknown as ORProject)._shotstack
                ?.captionSourceBySubtitleId)) as ORProject["_shotstack"] extends infer T
              ? T extends { captionSourceBySubtitleId?: infer C }
                ? C
                : never
              : never,
          background:
            metadata.background ??
            ((project as unknown as ORProject)._shotstack?.background),
          fonts:
            metadata.fonts ??
            ((project as unknown as ORProject)._shotstack?.fonts),
          soundtrack:
            metadata.soundtrack ??
            ((project as unknown as ORProject)._shotstack?.soundtrack),
          outputOverrides:
            metadata.outputOverrides ??
            ((project as unknown as ORProject)._shotstack?.outputOverrides),
        },
      };
      // Pasted into ShotStack as it is: the editor's own fields ride in one
      // merge entry, and an import of this JSON puts them back.
      const edit = toPortableShotstack(openReelToShotstack(projectWithMeta));
      return JSON.stringify(edit, null, 2);
    } catch (e) {
      console.error("[ScriptViewDialog] Failed to convert to ShotStack JSON:", e);
      return `// ${t("convertError", { message: e instanceof Error ? e.message : t("unknownError") })}`;
    }
  }, [project, t]);

  // ─── Copy / Download ───────────────────────────────────────────────
  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(shotstackJson);
      setCopySuccess(true);
      setTimeout(() => setCopySuccess(false), 2000);
    } catch (error) {
      console.error("Failed to copy:", error);
    }
  }, [shotstackJson]);

  const handleDownload = useCallback(() => {
    const blob = new Blob([shotstackJson], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    const ts = project?.modifiedAt ?? Date.now();
    const d = new Date(ts);
    const dateSuffix = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}_${String(d.getHours()).padStart(2, "0")}-${String(d.getMinutes()).padStart(2, "0")}`;
    a.download = `${project?.name || "template"}_${dateSuffix}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, [shotstackJson, project?.name, project?.modifiedAt]);

  // ─── Import logic ──────────────────────────────────────────────────

  const processImportJson = useCallback((jsonString: string) => {
    setImportJson(jsonString);
    setValidationState(null);
    try {
      const obj = JSON.parse(jsonString);
      if (!obj.timeline?.tracks || !Array.isArray(obj.timeline.tracks)) {
        setValidationState({
          valid: false,
          errors: [t("missingTracks")],
          warnings: [],
        });
        return;
      }
      const trackCount = obj.timeline.tracks.length;
      const clipCount = obj.timeline.tracks.reduce(
        (sum: number, t: { clips?: unknown[] }) => sum + (t.clips?.length ?? 0),
        0,
      );
      const mergeCount = obj.merge?.length ?? 0;
      const warnings: string[] = [];
      if (mergeCount > 0) warnings.push(t("mergeFields", { count: mergeCount }));
      setValidationState({
        valid: true,
        errors: [],
        warnings: [
          t("validSummary", { tracks: trackCount, clips: clipCount }),
          ...warnings,
        ],
      });
    } catch (error) {
      setValidationState({
        valid: false,
        errors: [
          t("invalidJson", { message: error instanceof Error ? error.message : t("parseError") }),
        ],
        warnings: [],
      });
    }
  }, [t]);

  const handleFileUpload = useCallback(
    (file: File) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const content = e.target?.result;
        if (typeof content === "string") {
          processImportJson(content);
        }
      };
      reader.readAsText(file);
    },
    [processImportJson],
  );

  const handleFileInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (file) handleFileUpload(file);
      e.target.value = "";
    },
    [handleFileUpload],
  );

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragging(false);
      const file = e.dataTransfer.files[0];
      if (file && (file.type === "application/json" || file.name.endsWith(".json"))) {
        handleFileUpload(file);
      } else if (file) {
        setValidationState({
          valid: false,
          errors: [t("needJsonFile")],
          warnings: [],
        });
      }
    },
    [handleFileUpload, t],
  );

  const handleOverwriteCurrent = useCallback(async () => {
    if (!validationState?.valid) return;

    try {
      const edit = JSON.parse(importJson) as ShotstackEdit;
      const orProject = shotstackToOpenReel(edit, {
        projectName: project?.name || "Imported Template",
        // It stays the project of the open template: under another id it would be
        // a new one, which the editor saves to a template of its own.
        projectId: useProjectStore.getState().project?.id,
      });
      // Titles, SVGs, shapes, and what the extension blob holds (Lottie,
      // stickers, 3D, masks and the rest), as every other open builds them:
      // the converter makes none of them, and the next save wrote the
      // template without them.
      const { reconstructTemplateGraphics } = await import("@/lib/editor/reconstruct-template-graphics");
      await reconstructTemplateGraphics(orProject as never);
      const replacedTemplateId = boundTemplateFor(useProjectStore.getState().project?.id);
      // A table row goes with the project it is shown on.
      leaveRowPreview();
      useProjectStore.getState().loadProject(orProject as any);
      // The undo steps saved with the template were made on the project replaced
      // here, so none is this page's to undo now: said so, its next save keeps
      // them as superseded records rather than dropping them (lib/template/sync.ts).
      // The steps the imported edit carries come back as any load's do.
      if (replacedTemplateId) noteHistoryBase(replacedTemplateId, null);
      restoreEditHistory(useProjectStore.getState(), savedHistoryJson(orProject._shotstack));

      // With the entries a save updates in place: JSON from elsewhere has none,
      // and what was edited after it was pasted in was then not saved whole.
      adoptTemplateMetadata(useShotstackMetadataStore as never, orProject._shotstack, [
        OPENREEL_EXT_MERGE_KEY,
        EDIT_HISTORY_MERGE_KEY,
      ]);

      onClose();
      toast.success(
        t("replacedTitle"),
        t("replacedBody", {
          tracks: orProject.timeline.tracks.length,
          items: orProject.mediaLibrary.items.length,
        }),
      );

      const missingCount = orProject.mediaLibrary.items.filter(
        (item) => item.isPlaceholder,
      ).length;
      if (missingCount > 0) {
        toast.warning(
          t("remoteTitle", { count: missingCount }),
          t("remoteBody"),
        );
      }
    } catch (error) {
      setValidationState({
        valid: false,
        errors: [
          t("importFailed", { message: error instanceof Error ? error.message : t("unknownError") }),
        ],
        warnings: [],
      });
    }
  }, [importJson, validationState, onClose, project?.name, t]);

  const handleCreateNewTemplate = useCallback(async () => {
    if (!validationState?.valid) return;

    const importAsNew = (window as unknown as Record<string, unknown>)
      .__mediaEditorImportAsNewTemplate as
      | ((edit: Record<string, unknown>, name?: string) => Promise<void>)
      | undefined;

    if (!importAsNew) {
      // Fallback: if the host didn't expose the function, overwrite current
      toast.warning(
        t("createUnavailableTitle"),
        t("createUnavailableBody"),
      );
      handleOverwriteCurrent();
      return;
    }

    setIsImporting(true);
    try {
      const edit = JSON.parse(importJson);
      const name = newTemplateName.trim() || "Imported Template";
      await importAsNew(edit, name);
      // Navigation happens inside the host — no need to close
    } catch (error) {
      setIsImporting(false);
      setValidationState({
        valid: false,
        errors: [
          t("createFailed", { message: error instanceof Error ? error.message : t("unknownError") }),
        ],
        warnings: [],
      });
    }
  }, [importJson, validationState, newTemplateName, handleOverwriteCurrent, t]);

  if (!isOpen) return null;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-4xl p-0 gap-0 bg-background-secondary border-border overflow-hidden flex flex-col" style={{ height: "70vh" }}>
        <DialogHeader className="p-4 border-b border-border space-y-0">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-lg bg-primary/10">
              <ArrowLeftRight size={20} className="text-primary" />
            </div>
            <div>
              <DialogTitle className="text-4 font-semibold text-text-primary">
                {t("title")}
              </DialogTitle>
              <DialogDescription className="text-1 text-text-muted">
                {t("description")}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        {/* Tab buttons */}
        <div className="flex gap-1 p-2 border-b border-border">
          <button
            onClick={() => setActiveTab("export")}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg text-2 font-medium transition-colors ${
              activeTab === "export"
                ? "bg-primary/15 text-primary border border-primary/30"
                : "text-text-secondary hover:text-text-primary hover:bg-background-elevated"
            }`}
          >
            <FileJson2 size={14} />
            {t("tabExport")}
          </button>
          <button
            onClick={() => setActiveTab("import")}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg text-2 font-medium transition-colors ${
              activeTab === "import"
                ? "bg-primary/15 text-primary border border-primary/30"
                : "text-text-secondary hover:text-text-primary hover:bg-background-elevated"
            }`}
          >
            <Upload size={14} />
            {t("tabImport")}
          </button>
        </div>

        {/* Tab content */}
        <div className="flex-1 flex flex-col overflow-hidden">
          {/* ─── Export ─── */}
          {activeTab === "export" && (
            <>
              {shotstackJson ? (
                <>
                  <div className="flex items-center gap-2 p-3 border-b border-border">
                    <Button variant="outline" size="sm" onClick={handleCopy}>
                      {copySuccess ? (
                        <>
                          <CheckCircle2 size={16} className="text-primary" />
                          {t("copied")}
                        </>
                      ) : (
                        <>
                          <Copy size={16} />
                          {t("copy")}
                        </>
                      )}
                    </Button>
                    <Button variant="outline" size="sm" onClick={handleDownload}>
                      <Download size={16} />
                      {t("downloadJson")}
                    </Button>
                    <div className="flex-1" />
                    <span className="text-10px text-text-muted font-mono px-2 py-1 bg-background-tertiary rounded">
                      ShotStack Edit • {(shotstackJson.length / 1024).toFixed(1)} KB
                    </span>
                  </div>

                  <div className="flex-1 overflow-auto custom-scrollbar p-4">
                    <div className="rounded-lg overflow-hidden border border-border">
                      <SyntaxHighlighter
                        language="json"
                        style={vs2015}
                        showLineNumbers
                        customStyle={{
                          margin: 0,
                          padding: "1rem",
                          background: "#1e1e1e",
                          fontSize: "var(--font-size-1)",
                        }}
                      >
                        {shotstackJson}
                      </SyntaxHighlighter>
                    </div>
                  </div>
                </>
              ) : (
                <div className="flex-1 flex flex-col items-center justify-center gap-3 p-8 text-center">
                  <FileJson2 size={40} className="text-text-muted" />
                  <p className="text-2 text-text-secondary">
                    {t("noData")}
                  </p>
                </div>
              )}
            </>
          )}

          {/* ─── Import ─── */}
          {activeTab === "import" && (
            <div className="flex-1 flex flex-col gap-4 p-4 overflow-auto">
              {/* File upload drop zone */}
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                onChange={handleFileInputChange}
                className="hidden"
              />
              <button
                type="button"
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                onClick={() => fileInputRef.current?.click()}
                className={`w-full flex flex-col items-center justify-center gap-3 p-8 border-2 border-dashed rounded-xl cursor-pointer transition-colors ${
                  isDragging
                    ? "border-primary bg-primary/10"
                    : "border-border hover:border-text-muted hover:bg-background-tertiary"
                }`}
              >
                <Upload
                  size={32}
                  className={isDragging ? "text-primary" : "text-text-muted"}
                />
                <span className="block text-center">
                  <span className="block text-2 text-text-primary font-medium">
                    {isDragging
                      ? t("dropHere")
                      : t("dropOrBrowse")}
                  </span>
                  <span className="block text-1 text-text-muted mt-1">
                    {t("accepts")}
                  </span>
                </span>
              </button>

              {/* Loaded file info */}
              {importJson && (
                <div className="flex items-center gap-2 p-3 bg-background-tertiary border border-border rounded-lg">
                  <FileJson2 size={16} className="text-text-secondary" />
                  <span className="text-2 text-text-primary flex-1">
                    {t("charsLoaded", { count: importJson.length })}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setImportJson("");
                      setValidationState(null);
                    }}
                  >
                    {t("clear")}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => processImportJson(importJson)}
                  >
                    {t("revalidate")}
                  </Button>
                </div>
              )}

              {/* Validation results */}
              {validationState && (
                <div className="space-y-2">
                  {validationState.valid && (
                    <div className="flex items-center gap-2 p-3 bg-primary/10 border border-primary/30 rounded-lg">
                      <CheckCircle2 size={16} className="text-primary" />
                      <span className="text-2 text-primary">
                        {t("ready")}
                      </span>
                    </div>
                  )}

                  {validationState.errors.length > 0 && (
                    <div className="p-3 bg-error/10 border border-error/30 rounded-lg space-y-1">
                      <div className="flex items-center gap-2 text-error font-medium text-2">
                        <AlertCircle size={16} />
                        {t("errors")}
                      </div>
                      <ul className="list-disc list-inside text-1 text-error/80 space-y-0.5">
                        {validationState.errors.map((err, i) => (
                          <li key={i}>{err}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {validationState.warnings.length > 0 && (
                    <div className="p-3 bg-background-tertiary border border-border rounded-lg space-y-1">
                      <div className="flex items-center gap-2 text-text-secondary font-medium text-2">
                        <AlertTriangle size={16} />
                        {t("details")}
                      </div>
                      <ul className="list-disc list-inside text-1 text-text-muted space-y-0.5">
                        {validationState.warnings.map((w, i) => (
                          <li key={i}>{w}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {/* Import actions */}
              {importJson && validationState?.valid && (
                <div className="space-y-3 border-t border-border pt-4">
                  <div className="text-1 font-medium text-text-secondary uppercase tracking-wider">
                    {t("importOptions")}
                  </div>

                  {/* Option 1: Replace current */}
                  <button
                    onClick={handleOverwriteCurrent}
                    disabled={isImporting}
                    className="w-full flex items-start gap-3 p-3 rounded-lg border border-border hover:border-warning/50 hover:bg-warning/5 transition-colors text-left disabled:opacity-50"
                  >
                    <div className="p-2 rounded-lg bg-warning/10 shrink-0">
                      <Replace size={18} className="text-warning" />
                    </div>
                    <div>
                      <div className="text-2 font-medium text-text-primary">
                        {t("replaceCurrent")}
                      </div>
                      <div className="text-1 text-text-muted mt-0.5">
                        {t("replaceHint")}
                      </div>
                    </div>
                  </button>

                  {/* Option 2: Create new */}
                  <div className="rounded-lg border border-border hover:border-primary/50 hover:bg-primary/5 transition-colors">
                    <div className="flex items-start gap-3 p-3">
                      <div className="p-2 rounded-lg bg-primary/10 shrink-0">
                        <Plus size={18} className="text-primary" />
                      </div>
                      <div className="flex-1">
                        <div className="text-2 font-medium text-text-primary">
                          {t("createNew")}
                        </div>
                        <div className="text-1 text-text-muted mt-0.5">
                          {t("createNewHint")}
                        </div>
                        <div className="flex items-center gap-2 mt-2">
                          <input
                            type="text"
                            placeholder={t("newNamePlaceholder")}
                            value={newTemplateName}
                            onChange={(e) => setNewTemplateName(e.target.value)}
                            className="flex-1 text-2 px-3 py-1.5 rounded-md border border-border bg-background text-text-primary placeholder:text-text-muted focus:outline-none focus:border-primary/50"
                          />
                          <Button
                            onClick={handleCreateNewTemplate}
                            disabled={isImporting}
                            size="sm"
                          >
                            {isImporting ? (
                              <>
                                <Loader2 size={14} className="animate-spin" />
                                {t("creating")}
                              </>
                            ) : (
                              <>
                                <Plus size={14} />
                                {t("create")}
                              </>
                            )}
                          </Button>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};
