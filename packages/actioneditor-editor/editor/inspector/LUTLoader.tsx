import React, { useCallback, useRef, useState } from "react";
import { Upload, X, AlertCircle } from "lucide-react";
import { Slider } from "@actioneditor/ui";
import {
  lutPresetRegistry,
  parse3dlLut,
  parseCubeLut,
  parseLutPreset,
  type LUTData,
  type LutPreset,
} from "@actioneditor/core";
import { usePresetList } from "./usePresetList";
import { useTranslations } from "use-intl";

interface LUTLoaderProps {
  lutData: LUTData | null;
  onChange: (lutData: LUTData | null) => void;
  onError?: (error: string) => void;
}

const IntensitySlider: React.FC<{
  value: number;
  onChange: (value: number) => void;
}> = ({ value, onChange }) => {
  const t = useTranslations("inspectorSections.lutLoader");
  const percentage = Math.round(value * 100);

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <span className="text-10px text-text-secondary">{t("intensity")}</span>
        <span className="text-10px font-mono text-text-primary">
          {percentage}%
        </span>
      </div>
      <Slider
        min={0}
        max={100}
        step={1}
        value={[percentage]}
        onValueChange={(v) => onChange(v[0] / 100)}
      />
    </div>
  );
};

/**
 * LUTLoader Component
 *
 * - 6.1: Open file picker for .cube or .3dl LUT files
 * - 6.2: Parse 3D LUT data and apply to clip
 * - 6.3: Adjust LUT intensity with slider (0-100%)
 * - 6.4: Display error message for invalid files
 */
export const LUTLoader: React.FC<LUTLoaderProps> = ({
  lutData,
  onChange,
  onError,
}) => {
  const t = useTranslations("inspectorSections.lutLoader");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  /**
   * Handle file selection
   *
   * Open file picker for .cube or .3dl files
   */
  const handleFileSelect = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      if (!file) return;

      setIsLoading(true);
      setError(null);

      try {
        const content = await file.text();
        const extension = file.name.toLowerCase().split(".").pop();

        // Shared with the `editor_set_effects` MCP tool, so a look an agent can
        // apply is one this picker accepts too.
        let parsedLUT: LUTData;

        if (extension === "cube") {
          parsedLUT = { ...parseCubeLut(content), intensity: 1 };
        } else if (extension === "3dl") {
          parsedLUT = { ...parse3dlLut(content), intensity: 1 };
        } else {
          throw new Error(t("unsupportedFormat"));
        }

        setFileName(file.name);
        onChange(parsedLUT);
      } catch (err) {
        const errorMessage =
          err instanceof Error ? err.message : t("parseFailed");
        setError(errorMessage);
        onError?.(errorMessage);
      } finally {
        setIsLoading(false);
        // Reset input so same file can be selected again
        if (fileInputRef.current) {
          fileInputRef.current.value = "";
        }
      }
    },
    [onChange, onError, t],
  );

  // LUTs installed preset packs carry. Empty unless a pack was installed, and
  // then listed under the file button.
  const packLuts = usePresetList(lutPresetRegistry);

  /**
   * Apply a pack's LUT: parsed with the same parsers as a file, and the table
   * is copied into the clip, so the project does not need the pack afterwards.
   */
  const handlePackLutSelect = useCallback(
    (preset: LutPreset) => {
      setError(null);
      try {
        onChange({ ...parseLutPreset(preset), intensity: 1 });
        setFileName(preset.name);
      } catch (err) {
        const errorMessage =
          err instanceof Error ? err.message : t("parseFailed");
        setError(errorMessage);
        onError?.(errorMessage);
      }
    },
    [onChange, onError, t],
  );

  /**
   * Handle intensity change
   *
   * Blend between original and LUT-graded image
   */
  const handleIntensityChange = useCallback(
    (intensity: number) => {
      if (lutData) {
        onChange({
          ...lutData,
          intensity,
        });
      }
    },
    [lutData, onChange],
  );

  /**
   * Remove loaded LUT
   */
  const handleRemoveLUT = useCallback(() => {
    onChange(null);
    setFileName(null);
    setError(null);
  }, [onChange]);

  /**
   * Trigger file picker
   */
  const handleLoadClick = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  return (
    <div className="space-y-3">
      {/* Hidden file input */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".cube,.3dl"
        onChange={handleFileSelect}
        className="hidden"
      />

      {/* Load button or loaded LUT info */}
      {!lutData ? (
        <button
          onClick={handleLoadClick}
          disabled={isLoading}
          className="w-full py-2 bg-background-tertiary border border-border rounded-lg text-10px text-text-secondary hover:text-text-primary hover:border-text-secondary transition-colors flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {isLoading ? (
            <>
              <div className="w-3 h-3 border border-text-muted border-t-transparent rounded-full animate-spin" />
              {t("loading")}
            </>
          ) : (
            <>
              <Upload size={12} />
              {t("loadLut")}
            </>
          )}
        </button>
      ) : (
        <div className="space-y-2">
          {/* Loaded LUT info */}
          <div className="flex items-center justify-between p-2 bg-background-tertiary rounded-lg">
            <div className="flex-1 min-w-0">
              <p className="text-10px text-text-primary truncate">
                {fileName || t("lutLoaded")}
              </p>
              <p className="text-9px text-text-muted">
                {t("lutSize", { size: lutData.size })}
              </p>
            </div>
            <button
              onClick={handleRemoveLUT}
              className="p-1 text-text-muted hover:text-text-primary transition-colors"
              title={t("removeLut")}
            >
              <X size={14} />
            </button>
          </div>

          {/* Intensity slider */}
          <IntensitySlider
            value={lutData.intensity}
            onChange={handleIntensityChange}
          />

          {/* Load different LUT button */}
          <button
            onClick={handleLoadClick}
            disabled={isLoading}
            className="w-full py-1.5 text-10px text-text-muted hover:text-text-secondary transition-colors"
          >
            {t("loadDifferent")}
          </button>
        </div>
      )}

      {packLuts.length > 0 && (
        <div className="space-y-1">
          <span className="text-9px text-text-muted">
            {t.has("fromPacks" as never)
              ? t("fromPacks" as never)
              : "From preset packs"}
          </span>
          <div className="flex flex-wrap gap-1">
            {packLuts.map((preset) => (
              <button
                key={preset.id}
                onClick={() => handlePackLutSelect(preset)}
                title={preset.id}
                className={`px-2 py-1 rounded border text-10px truncate max-w-full transition-colors ${
                  lutData && fileName === preset.name
                    ? "bg-primary/20 border-primary text-primary"
                    : "bg-background-tertiary border-border text-text-secondary hover:text-text-primary hover:border-text-secondary"
                }`}
              >
                {preset.name}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Error message */}
      {error && (
        <div className="flex items-start gap-2 p-2 bg-red-9/10 border border-red-8/20 rounded-lg">
          <AlertCircle
            size={14}
            className="text-red-11 flex-shrink-0 mt-0.5"
          />
          <p className="text-10px text-red-11">{error}</p>
        </div>
      )}
    </div>
  );
};

export default LUTLoader;
