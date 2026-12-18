import React, { useCallback, useState, useRef } from "react";
import { Upload, FileImage, AlertCircle, Check, X } from "lucide-react";
import { useTranslations } from "use-intl";
import { getGraphicsBridge } from "../../bridges";

interface SVGImporterProps {
  trackId: string;
  startTime: number;
  duration?: number;
  onImport?: (clipId: string) => void;
  onError?: (error: string) => void;
}

/**
 * Import status type
 */
type ImportStatus = "idle" | "loading" | "success" | "error";

/**
 * SVGImporter Component
 *
 * - 17.3: Import and render SVG content
 */
export const SVGImporter: React.FC<SVGImporterProps> = ({
  trackId,
  startTime,
  duration = 5,
  onImport,
  onError,
}) => {
  const t = useTranslations("inspectorPanels.svgImporter");
  const [status, setStatus] = useState<ImportStatus>("idle");
  const [errorMessage, setErrorMessage] = useState<string>("");
  const [fileName, setFileName] = useState<string>("");
  const fileInputRef = useRef<HTMLInputElement>(null);

  /**
   * Handle file selection
   */
  const handleFileSelect = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      if (!file) return;

      // Validate file type
      if (!file.name.toLowerCase().endsWith(".svg")) {
        setStatus("error");
        setErrorMessage(t("notSvg"));
        onError?.(t("notSvg"));
        return;
      }

      setFileName(file.name);
      setStatus("loading");
      setErrorMessage("");

      try {
        // Read file content
        const svgContent = await readFileAsText(file);

        // Get graphics bridge
        const bridge = getGraphicsBridge();
        if (!bridge.isInitialized()) {
          bridge.initialize();
        }

        // Validate SVG content
        const validation = bridge.validateSVG(svgContent);
        if (!validation.valid) {
          // The bridge's reasons are English parser text: one is worth naming.
          const reason = validation.error?.includes("no svg element")
            ? t("noSvgElement")
            : validation.error?.includes("not initialized")
              ? t("importFailed")
              : t("invalid");
          setStatus("error");
          setErrorMessage(reason);
          onError?.(reason);
          return;
        }

        // Import SVG
        const svgClip = bridge.importSVG({
          trackId,
          startTime,
          svgContent,
          duration,
        });

        if (!svgClip) {
          setStatus("error");
          setErrorMessage(t("importFailed"));
          onError?.(t("importFailed"));
          return;
        }

        setStatus("success");
        onImport?.(svgClip.id);

        // Reset status after a delay
        setTimeout(() => {
          setStatus("idle");
          setFileName("");
        }, 2000);
      } catch (error) {
        const message =
          error instanceof FileReadError || !(error instanceof Error)
            ? t("readFailed")
            : t("importFailed");
        setStatus("error");
        setErrorMessage(message);
        onError?.(message);
      }

      // Reset file input
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    },
    [trackId, startTime, duration, onImport, onError, t],
  );

  /**
   * Handle click on import button
   */
  const handleClick = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  /**
   * Handle drag over
   */
  const handleDragOver = useCallback(
    (event: React.DragEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
    },
    [],
  );

  /**
   * Handle drop
   */
  const handleDrop = useCallback(
    async (event: React.DragEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();

      const file = event.dataTransfer.files?.[0];
      if (!file) return;

      // Create a synthetic event to reuse handleFileSelect logic
      const syntheticEvent = {
        target: { files: [file] },
      } as unknown as React.ChangeEvent<HTMLInputElement>;

      handleFileSelect(syntheticEvent);
    },
    [handleFileSelect],
  );

  /**
   * Clear error state
   */
  const clearError = useCallback(() => {
    setStatus("idle");
    setErrorMessage("");
    setFileName("");
  }, []);

  return (
    <div className="space-y-3">
      {/* Hidden file input */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".svg"
        onChange={handleFileSelect}
        className="hidden"
      />

      {/* Drop zone / Import button */}
      <div className="relative">
      <button
        type="button"
        onClick={handleClick}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        className={`
 relative block w-full p-4 border-2 border-dashed rounded-lg cursor-pointer
 transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring
 ${
   status === "error"
     ? "border-red-8 bg-red-9/10"
     : status === "success"
       ? "border-green-8 bg-green-9/10"
       : "border-border hover:border-primary hover:bg-primary/5"
 }
 `}
      >
        <span className="flex flex-col items-center gap-2">
          {/* Status icon */}
          {status === "loading" ? (
            <span className="block w-8 h-8 border-2 border-primary border-t-transparent rounded-full animate-spin" />
          ) : status === "success" ? (
            <Check size={24} className="text-green-11" />
          ) : status === "error" ? (
            <AlertCircle size={24} className="text-red-11" />
          ) : (
            <Upload size={24} className="text-text-muted" />
          )}

          {/* Status text */}
          <span className="block text-center">
            {status === "loading" ? (
              <span className="block text-10px text-text-secondary">{t("importing")}</span>
            ) : status === "success" ? (
              <span className="block text-10px text-green-11">
                {t("success")}
              </span>
            ) : status === "error" ? (
              <span className="block text-10px text-red-11">{errorMessage}</span>
            ) : (
              <>
                <span className="block text-10px text-text-primary font-medium">
                  {t("title")}
                </span>
                <span className="block text-9px text-text-muted">
                  {t("dropHint")}
                </span>
              </>
            )}
          </span>

          {/* File name */}
          {fileName && status !== "idle" && (
            <span className="flex items-center gap-1 px-2 py-1 bg-background-tertiary rounded">
              <FileImage size={12} className="text-text-muted" />
              <span className="text-9px text-text-secondary truncate max-w-ui-150">
                {fileName}
              </span>
            </span>
          )}
        </span>
      </button>

        {/* Clear error button: beside the drop zone, not inside it, so the
            drop zone can be a real button of its own. */}
        {status === "error" && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              clearError();
            }}
            className="absolute top-2 right-2 p-1 rounded hover:bg-background-tertiary"
          >
            <X size={14} className="text-text-muted" />
          </button>
        )}
      </div>

      {/* Supported formats info */}
      <div className="flex items-center gap-2 text-9px text-text-muted">
        <FileImage size={12} />
        <span>{t("supported")}</span>
      </div>
    </div>
  );
};

/** The file could not be read (shown as svgImporter.readFailed). */
class FileReadError extends Error {}

/**
 * Read file as text
 */
function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new FileReadError("Failed to read file"));
    reader.readAsText(file);
  });
}

export default SVGImporter;
