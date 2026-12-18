/**
 * CaptionStyleSection – Rich caption styling Inspector panel
 *
 * Surfaces the full ShotStack rich-caption styling when a subtitle
 * with `captionStyle` is selected. Covers: font, active word, stroke,
 * shadow, background, padding, animation, display, alignment, border.
 *
 * Changes are written back to both the subtitle (for live preview) and
 * to the captionStyle blob (for round-trip ShotStack export).
 */

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Type,
  Palette,
  Layers,
  AlignVerticalJustifyCenter,
  Sparkles,
  BoxSelect,
  Eye,
  PenTool,
  GitMerge,
  Check,
  Save,
  Trash2,
} from "lucide-react";
import {
  DEFAULT_CAPTION_LOOK,
  captionStylePreview,
  captionAnimationIdFor,
  captionAnimationStyleName,
  listCaptionAnimations,
  listCaptionStyles,
  onCaptionAnimationsChanged,
  onCaptionStylesChanged,
  type Subtitle,
  type CaptionStyle,
} from "@actioneditor/core";
import { useTranslations } from "use-intl";
import { listRegisteredFonts, onFontPacksChanged } from "@/lib/fonts/font-packs";
import { useProjectStore } from "../../stores/project-store";
import { useShotstackMetadataStore } from "../../stores/shotstack-metadata-store";
import {
  Input,
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
  SelectGroup,
  SelectLabel,
} from "@actioneditor/ui";

/* ── Google Fonts ────── */
// Not on the seam yet: this menu's own short list of built-in families; it
// does not read the font catalogue (useFontCategories). The families of
// registered font packs (lib/fonts/font-packs.ts: a plugin's
// `contributes.fonts`) are listed after it, one group per pack, read from the
// registry in the component below.
const GOOGLE_FONT_GROUPS = {
  Popular: ["Inter", "Poppins", "Montserrat", "Roboto", "Open Sans", "Lato", "DM Sans"],
  Display: ["Bebas Neue", "Anton", "Oswald", "Teko", "Staatliches", "Alfa Slab One"],
  Elegant: ["Playfair Display", "Cinzel", "Lora", "Merriweather", "DM Serif Display"],
  Handwritten: ["Pacifico", "Lobster", "Dancing Script", "Caveat", "Permanent Marker"],
};

/**
 * Animation style ids; labels come from captionStyleSection.animStyles.
 *
 * These are ShotStack's rich-caption names, written to `captionStyle.animation.style`
 * for the round trip. Each is an animation of core's caption-animation
 * registry: `captionAnimationIdFor` gives the id the renderer looks up (the
 * same name for all but "highlight", which is "word-highlight"), and that id
 * is what goes into the subtitle's `animationStyle`. The registry's other
 * animations ("word-by-word", and any registered with
 * `registerCaptionAnimation`) are listed after these (see the select below).
 *
 * Not on the seam yet: this list of names, keep in step with
 * PIPELINE_ANIMATION_STYLES in lib/caption/subtitle-builder.ts and with
 * BUILTIN_CAPTION_ANIMATIONS in core's text/caption-animation-renderer.ts.
 */
const ANIM_STYLES = [
  "karaoke",
  "highlight",
  "pop",
  "fade",
  "slide",
  "bounce",
  "typewriter",
  "none",
] as const;

/** Font weights; `key` names the label under captionStyleSection.weights. */
const FONT_WEIGHTS = [
  { value: "400", key: "normal" },
  { value: "500", key: "medium" },
  { value: "600", key: "semibold" },
  { value: "700", key: "bold" },
  { value: "800", key: "extrabold" },
  { value: "900", key: "black" },
] as const;

/** GOOGLE_FONT_GROUPS names, for their translated label. */
const FONT_GROUP_KEY: Record<string, string> = {
  Popular: "popular",
  Display: "display",
  Elegant: "elegant",
  Handwritten: "handwritten",
};

/**
 * Built-in caption preset ids, for their translated name.
 * Not on the seam yet: keep in step with the `look` rows of
 * BUILTIN_CAPTION_STYLES in core's text/caption-style-presets.ts. A look with
 * no entry here shows its own label.
 */
const PRESET_NAME_KEY: Record<string, string> = {
  default: "default",
  "bold-impact": "boldImpact",
  "neon-glow": "neonGlow",
  "soft-pastel": "softPastel",
  "cinema-black": "cinema",
  "minimal-outline": "outline",
};

const PRESET_HIGHLIGHT_COLORS = [
  "#efbf04", "#ffff00", "#00ff00", "#ff6b6b", "#4ecdc4", "#ff9f43", "#a55eea", "#ffffff",
];

/* ── Collapsible section ──────────────────────────────── */
const SubSection: React.FC<{
  title: string;
  icon?: React.ReactNode;
  defaultOpen?: boolean;
  children: React.ReactNode;
}> = ({ title, icon, defaultOpen = false, children }) => {
  const [open, setOpen] = React.useState(defaultOpen);
  return (
    <div className="border-b border-border last:border-0">
      <button
        onClick={() => setOpen(!open)}
        className="flex items-center gap-2 w-full py-2 text-left text-text-secondary hover:text-text-primary transition-colors"
      >
        {icon}
        <span className="text-10px font-medium flex-1">{title}</span>
        <span className="text-9px text-text-muted">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="pb-3 space-y-2 animate-in slide-in-from-top-1 duration-150">
          {children}
        </div>
      )}
    </div>
  );
};

/* ── Row helper ───────────────────────────────────────── */
const PropRow: React.FC<{
  label: string;
  children: React.ReactNode;
}> = ({ label, children }) => (
  <div className="flex items-center justify-between gap-2">
    <span className="text-10px text-text-secondary whitespace-nowrap">{label}</span>
    <div className="flex items-center gap-1.5">{children}</div>
  </div>
);

/* ── Color picker + hex ───────────────────────────────── */
const ColorInput: React.FC<{
  value: string;
  onChange: (v: string) => void;
}> = ({ value, onChange }) => (
  <div className="flex items-center gap-1.5">
    <input
      type="color"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="w-5 h-5 rounded border border-border cursor-pointer bg-transparent"
    />
    <span className="text-9px font-mono text-text-muted uppercase w-14 text-right">
      {value}
    </span>
  </div>
);

/* ── Default captionStyle for subtitles that don't have one ── */
// The "Default" look of core's one table of caption looks.
const DEFAULT_CAPTION_STYLE: CaptionStyle = DEFAULT_CAPTION_LOOK.style;

/* ── Presets and animations: core's registries ────────── */

/**
 * The `animationStyle` for a `captionStyle.animation.style` name: the id of
 * the animation that draws it. No name is karaoke, as a preset without one
 * always was; a name nothing here draws (a plugin that is not loaded) is kept.
 */
function engineAnimationId(styleName: string | undefined): string {
  if (!styleName) return "karaoke";
  return captionAnimationIdFor(styleName) ?? styleName;
}

/** Re-render when something is added to or taken from a core registry. */
function useRegistryVersion(subscribe: (fn: () => void) => () => void): number {
  const [version, setVersion] = useState(0);
  useEffect(() => subscribe(() => setVersion((v) => v + 1)), [subscribe]);
  return version;
}

/* ── Main Component ───────────────────────────────────── */

interface CaptionStyleSectionProps {
  subtitle: Subtitle;
}

export const CaptionStyleSection: React.FC<CaptionStyleSectionProps> = ({ subtitle }) => {
  const t = useTranslations("inspectorSections.captionStyleSection");
  const updateSubtitle = useProjectStore((state) => state.updateSubtitle);
  const updateCaptionGroup = useProjectStore((state) => state.updateCaptionGroup);
  const allSubtitles = useProjectStore((state) => state.project.timeline.subtitles);

  // Auto-initialize captionStyle for basic subtitles that don't have one
  React.useEffect(() => {
    if (!subtitle.captionStyle) {
      updateSubtitle(subtitle.id, {
        captionStyle: { ...DEFAULT_CAPTION_STYLE },
        style: {
          ...(subtitle.style || {}),
          fontFamily: DEFAULT_CAPTION_STYLE.font?.family || "Open Sans",
          fontSize: DEFAULT_CAPTION_STYLE.font?.size || 32,
          color: DEFAULT_CAPTION_STYLE.font?.color || "#ffffff",
          highlightColor: DEFAULT_CAPTION_STYLE.active?.font?.color || "#efbf04",
          wordsPerLine: DEFAULT_CAPTION_STYLE.display?.wordsPerLine || 4,
          linesToShow: DEFAULT_CAPTION_STYLE.display?.lines || 2,
        } as typeof subtitle.style,
        animationStyle: engineAnimationId(DEFAULT_CAPTION_STYLE.animation?.style) as typeof subtitle.animationStyle,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subtitle.id]);

  const cs = useMemo(() => subtitle.captionStyle || ({} as CaptionStyle), [subtitle.captionStyle]);

  // Helper to update captionStyle while preserving immutability
  const updateCS = useCallback(
    (patch: Partial<CaptionStyle>) => {
      updateSubtitle(subtitle.id, {
        captionStyle: {
          ...cs,
          ...patch,
        },
      });
    },
    [updateSubtitle, subtitle.id, cs],
  );

  // ── Block-level placement (free-drag) ──
  // Placement is a property of the whole caption block (one ShotStack clip = one
  // position), so writes go through updateCaptionGroup to move every chunk together.
  const positionToOffsetY = useCallback((pos?: string): number => {
    const p = String(pos || "").toLowerCase();
    if (p === "top") return 0.15;
    if (p === "center" || p === "middle") return 0.5;
    return 0.85; // bottom
  }, []);

  // Effective 0..1 offsets: the explicit numeric value if set, else derived from
  // the coarse position enum (X defaults to horizontal center).
  const effOffsetX =
    typeof cs.align?.offsetX === "number" ? cs.align.offsetX : 0.5;
  const effOffsetY =
    typeof cs.align?.offsetY === "number"
      ? cs.align.offsetY
      : positionToOffsetY(subtitle.style?.position ?? cs.align?.vertical);

  // Set an explicit position offset on the whole block. Both axes are written so
  // the export emits an unambiguous clip.offset (a single axis would zero the other).
  const setBlockOffset = useCallback(
    (axis: "x" | "y", frac: number) => {
      const clamped = Math.min(1, Math.max(0, frac));
      const nextX = axis === "x" ? clamped : effOffsetX;
      const nextY = axis === "y" ? clamped : effOffsetY;
      updateCaptionGroup(subtitle.id, {
        captionStyle: { ...cs, align: { ...cs.align, offsetX: nextX, offsetY: nextY } },
      });
    },
    [updateCaptionGroup, subtitle.id, cs, effOffsetX, effOffsetY],
  );

  // Reset to a coarse preset position for the whole block (clears free-drag offsets).
  const setBlockPreset = useCallback(
    (opts: { vertical?: "top" | "middle" | "bottom"; horizontal?: "left" | "center" | "right" }) => {
      const nextAlign = { ...cs.align } as NonNullable<CaptionStyle["align"]>;
      if (opts.vertical) (nextAlign as { vertical?: string }).vertical = opts.vertical;
      if (opts.horizontal) (nextAlign as { horizontal?: string }).horizontal = opts.horizontal;
      // Clearing both offsets makes the position-enum path authoritative on export.
      (nextAlign as { offsetX?: number }).offsetX = undefined;
      (nextAlign as { offsetY?: number }).offsetY = undefined;
      const orPos = opts.vertical
        ? opts.vertical === "middle"
          ? "center"
          : opts.vertical
        : undefined;
      const updates: Partial<Subtitle> = orPos
        ? {
            captionStyle: { ...cs, align: nextAlign },
            style: { ...(subtitle.style || {}), position: orPos } as typeof subtitle.style,
          }
        : { captionStyle: { ...cs, align: nextAlign } };
      updateCaptionGroup(subtitle.id, updates);
    },
    [updateCaptionGroup, subtitle.id, subtitle.style, cs],
  );

  // ── Apply preset ──
  const applyPreset = useCallback(
    (preset: { style: CaptionStyle }) => {
      const style = preset.style;
      updateSubtitle(subtitle.id, {
        captionStyle: { ...style },
        style: {
          ...(subtitle.style || {}),
          fontFamily: style.font?.family,
          fontSize: style.font?.size,
          color: style.font?.color,
          highlightColor: style.active?.font?.color,
          wordsPerLine: style.display?.wordsPerLine,
          linesToShow: style.display?.lines,
          position: style.align?.vertical === "middle" ? "center" : style.align?.vertical || "bottom",
        } as typeof subtitle.style,
        // The id the renderer draws, not the look's ShotStack name: "highlight"
        // and "fade" were written here as they were and drew as static text.
        animationStyle: engineAnimationId(style.animation?.style) as typeof subtitle.animationStyle,
      });
    },
    [updateSubtitle, subtitle.id, subtitle.style],
  );

  // ── Apply to all ──
  const [justAppliedAll, setJustAppliedAll] = useState(false);
  const applyToAll = useCallback(() => {
    const currentStyle = subtitle.captionStyle;
    if (!currentStyle) return;
    for (const sub of allSubtitles) {
      if (sub.id === subtitle.id) continue;
      updateSubtitle(sub.id, {
        captionStyle: { ...currentStyle },
        style: {
          ...(sub.style || {}),
          fontFamily: currentStyle.font?.family,
          fontSize: currentStyle.font?.size,
          color: currentStyle.font?.color,
          highlightColor: currentStyle.active?.font?.color,
          wordsPerLine: currentStyle.display?.wordsPerLine,
          linesToShow: currentStyle.display?.lines,
        } as typeof sub.style,
        animationStyle: subtitle.animationStyle,
      });
    }
    setJustAppliedAll(true);
    setTimeout(() => setJustAppliedAll(false), 2000);
  }, [subtitle, allSubtitles, updateSubtitle]);

  // Shorthand updaters for nested objects
  const updateFont = useCallback(
    (patch: Partial<NonNullable<CaptionStyle["font"]>>) => {
      updateCS({ font: { ...cs.font, ...patch } });
    },
    [updateCS, cs.font],
  );

  const updateActive = useCallback(
    (fontPatch?: Partial<NonNullable<NonNullable<CaptionStyle["active"]>["font"]>>,
     strokePatch?: Partial<NonNullable<NonNullable<CaptionStyle["active"]>["stroke"]>>) => {
      updateCS({
        active: {
          font: { ...cs.active?.font, ...fontPatch },
          stroke: { ...cs.active?.stroke, ...strokePatch },
        },
      });
    },
    [updateCS, cs.active],
  );

  const updateStroke = useCallback(
    (patch: Partial<NonNullable<CaptionStyle["stroke"]>>) => {
      updateCS({ stroke: { ...cs.stroke, ...patch } });
    },
    [updateCS, cs.stroke],
  );

  const updateShadow = useCallback(
    (patch: Partial<NonNullable<CaptionStyle["shadow"]>>) => {
      updateCS({ shadow: { ...cs.shadow, ...patch } });
    },
    [updateCS, cs.shadow],
  );

  const updateBackground = useCallback(
    (patch: Partial<NonNullable<CaptionStyle["background"]>>) => {
      updateCS({ background: { ...cs.background, ...patch } });
    },
    [updateCS, cs.background],
  );

  const updatePadding = useCallback(
    (patch: Partial<NonNullable<CaptionStyle["padding"]>>) => {
      updateCS({ padding: { ...cs.padding, ...patch } });
    },
    [updateCS, cs.padding],
  );

  const updateAnimation = useCallback(
    (patch: Partial<NonNullable<CaptionStyle["animation"]>>) => {
      updateCS({ animation: { ...cs.animation, ...patch } });
    },
    [updateCS, cs.animation],
  );

  const updateDisplay = useCallback(
    (patch: Partial<NonNullable<CaptionStyle["display"]>>) => {
      updateCS({ display: { ...cs.display, ...patch } });
      // Also sync to subtitle.style for preview
      updateSubtitle(subtitle.id, {
        style: {
          ...(subtitle.style || {}),
          wordsPerLine: patch.wordsPerLine ?? subtitle.style?.wordsPerLine,
          linesToShow: patch.lines ?? subtitle.style?.linesToShow,
        } as typeof subtitle.style,
      });
    },
    [updateCS, cs.display, updateSubtitle, subtitle.id, subtitle.style],
  );

  const updateBorder = useCallback(
    (patch: Partial<NonNullable<CaptionStyle["border"]>>) => {
      updateCS({ border: { ...cs.border, ...patch } });
    },
    [updateCS, cs.border],
  );

  // ── Looks and animations from core's registries ──
  // The six built-in looks, then any registered with registerCaptionStyle.
  const looksVersion = useRegistryVersion(onCaptionStylesChanged);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const captionLooks = useMemo(() => listCaptionStyles(), [looksVersion]);
  // Font packs (a plugin's fonts): one group per pack, under the pack's name.
  const fontPacksVersion = useRegistryVersion(onFontPacksChanged);
  const packFontGroups = useMemo(
    () => {
      const groups = new Map<string, string[]>();
      for (const font of listRegisteredFonts()) groups.set(font.packName, [...(groups.get(font.packName) ?? []), font.family]);
      return [...groups];
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fontPacksVersion],
  );
  // The registry's animations that ANIM_STYLES does not already offer under
  // its ShotStack name: "word-by-word", and the registered ones.
  const animationsVersion = useRegistryVersion(onCaptionAnimationsChanged);
  const otherAnimations = useMemo(
    () => {
      const offered = new Set<string | undefined>(ANIM_STYLES.map((name) => captionAnimationIdFor(name)));
      return listCaptionAnimations().filter((a) => !offered.has(a.id));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [animationsVersion],
  );

  // The animation the caption has, by the name the select lists it under.
  // `animationStyle` is what the renderer draws, so it is the one shown; a
  // caption without it shows what its captionStyle says.
  const currentAnimationId = subtitle.animationStyle
    ? engineAnimationId(subtitle.animationStyle)
    : cs.animation?.style
      ? engineAnimationId(cs.animation.style)
      : "none";
  const currentAnimationName = captionAnimationStyleName(currentAnimationId);

  // Choosing an animation writes it in both places: its ShotStack name in
  // captionStyle (what is saved and sent to ShotStack) and its id in the
  // subtitle's `animationStyle` (what the preview and the export draw). Only
  // the first was written for a built-in name, so the choice showed in the
  // select and nothing on screen changed until the project was reopened.
  const chooseAnimationStyle = useCallback(
    (v: string) => {
      const id = engineAnimationId(v);
      updateSubtitle(subtitle.id, {
        captionStyle: { ...cs, animation: { ...cs.animation, style: captionAnimationStyleName(id) } },
        animationStyle: id as typeof subtitle.animationStyle,
      });
    },
    [updateSubtitle, subtitle.id, cs],
  );

  // ── Custom User Presets (localStorage) ──
  const CUSTOM_PRESETS_KEY = "openreel-caption-custom-presets";
  const [customPresets, setCustomPresets] = useState<{ id: string; name: string; style: CaptionStyle }[]>([]);
  const [showSavePreset, setShowSavePreset] = useState(false);
  const [newPresetName, setNewPresetName] = useState("");

  // Load custom presets from localStorage on mount
  useEffect(() => {
    try {
      const stored = localStorage.getItem(CUSTOM_PRESETS_KEY);
      if (stored) setCustomPresets(JSON.parse(stored));
    } catch { /* ignore */ }
  }, []);

  const saveCustomPreset = useCallback(() => {
    const name = newPresetName.trim();
    if (!name) return;
    const preset = {
      id: `custom-${Date.now()}`,
      name,
      style: { ...cs },
    };
    const updated = [...customPresets, preset];
    setCustomPresets(updated);
    try { localStorage.setItem(CUSTOM_PRESETS_KEY, JSON.stringify(updated)); } catch { /* ignore */ }
    setNewPresetName("");
    setShowSavePreset(false);
  }, [newPresetName, cs, customPresets]);

  const deleteCustomPreset = useCallback((id: string) => {
    const updated = customPresets.filter((p) => p.id !== id);
    setCustomPresets(updated);
    try { localStorage.setItem(CUSTOM_PRESETS_KEY, JSON.stringify(updated)); } catch { /* ignore */ }
  }, [customPresets]);

  return (
    <div className="space-y-1">
      {/* ── PRESETS ───────────────────────────── */}
      <SubSection title={t("presets")} icon={<Sparkles size={12} />} defaultOpen={true}>
        <div className="grid grid-cols-3 gap-1.5">
          {captionLooks.map((look) => {
            // A built-in look has a translated name; a registered one brings its own label.
            const nameKey = PRESET_NAME_KEY[look.id];
            const presetName = nameKey ? t(`presetNames.${nameKey}` as never) : look.label;
            const preset = { id: look.id, style: look.style, preview: captionStylePreview(look) };
            return (
            <button
              key={preset.id}
              onClick={() => applyPreset(preset)}
              className="group relative flex flex-col items-center gap-1 p-2 rounded-lg border border-border bg-background-tertiary hover:border-primary/50 hover:bg-primary/10 transition-all"
              title={presetName}
            >
              {/* Mini preview */}
              <div
                className="w-full h-5 rounded flex items-center justify-center text-7px font-bold tracking-wide overflow-hidden"
                style={{
                  backgroundColor: preset.preview.bg,
                  color: preset.preview.text,
                  border: preset.preview.bg === "transparent" ? "1px solid rgba(255,255,255,0.2)" : "none",
                }}
              >
                <span>{t("previewHello")} </span>
                <span style={{ color: preset.preview.accent }}>{t("previewWorld")}</span>
              </div>
              <span className="text-8px text-text-secondary group-hover:text-text-primary transition-colors">{presetName}</span>
            </button>
            );
          })}
          {/* Custom user presets */}
          {customPresets.map((cp) => (
            <div key={cp.id} className="group relative flex flex-col items-center gap-1 p-2 rounded-lg border border-border bg-background-tertiary hover:border-primary/50 hover:bg-primary/10 transition-all">
              <button
                onClick={() => applyPreset(cp)}
                className="w-full flex flex-col items-center gap-1"
                title={cp.name}
              >
                <div
                  className="w-full h-5 rounded flex items-center justify-center text-7px font-bold tracking-wide overflow-hidden"
                  style={{
                    backgroundColor: cp.style.background?.color || "#333",
                    color: cp.style.font?.color || "#fff",
                  }}
                >
                  <span>{t("custom")}</span>
                </div>
                <span className="text-8px text-text-secondary group-hover:text-text-primary transition-colors truncate max-w-full">{cp.name}</span>
              </button>
              <button
                onClick={() => deleteCustomPreset(cp.id)}
                className="absolute -top-1 -right-1 bg-red-9/80 text-white rounded-full p-0.5 opacity-0 group-hover:opacity-100 transition-opacity"
                title={t("deletePreset")}
              >
                <Trash2 size={8} />
              </button>
            </div>
          ))}
        </div>

        {/* Save as custom preset */}
        <div className="mt-2 flex gap-1.5">
          {showSavePreset ? (
            <>
              <Input
                className="flex-1 bg-background-tertiary border-border text-10px h-7 text-text-primary"
                placeholder={t("presetNamePlaceholder")}
                value={newPresetName}
                onChange={(e) => setNewPresetName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && saveCustomPreset()}
                autoFocus
              />
              <button
                onClick={saveCustomPreset}
                disabled={!newPresetName.trim()}
                className="px-2 py-1 rounded text-9px bg-primary text-primary-foreground disabled:opacity-50"
              >
                <Check size={10} />
              </button>
              <button
                onClick={() => { setShowSavePreset(false); setNewPresetName(""); }}
                className="px-2 py-1 rounded text-9px bg-background-tertiary border border-border text-text-secondary"
              >
                ✕
              </button>
            </>
          ) : (
            <button
              onClick={() => setShowSavePreset(true)}
              className="w-full flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg text-9px border border-dashed border-border text-text-muted hover:text-text-primary hover:border-primary/50 transition-all"
            >
              <Save size={10} />
              {t("saveAsPreset")}
            </button>
          )}
        </div>
      </SubSection>

      {/* ── APPLY TO ALL ─────────────────────── */}
      {allSubtitles.length > 1 && (
        <button
          onClick={applyToAll}
          className={`w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg text-10px border transition-all ${
            justAppliedAll
              ? "border-green-8/50 bg-green-9/10 text-green-11"
              : "border-dashed border-border text-text-muted hover:text-text-primary hover:border-primary/50"
          }`}
        >
          {justAppliedAll ? (
            <>
              <Check size={10} />
              {t("appliedToCaptions", { count: allSubtitles.length - 1 })}
            </>
          ) : (
            <>
              <Palette size={10} />
              {t("applyToAll", { count: allSubtitles.length - 1 })}
            </>
          )}
        </button>
      )}

      {/* ── FONT ────────────────────────────── */}
      <SubSection title={t("font")} icon={<Type size={12} />} defaultOpen={true}>
        <PropRow label={t("family")}>
          <Select
            value={cs.font?.family || "Open Sans"}
            onValueChange={(v) => {
              updateFont({ family: v });
              // Also sync to subtitle.style for preview
              updateSubtitle(subtitle.id, {
                style: { ...(subtitle.style || {}), fontFamily: v } as typeof subtitle.style,
              });
            }}
          >
            <SelectTrigger className="max-w-ui-120 bg-background-tertiary border-border text-text-primary text-10px h-7">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="bg-background-secondary border-border max-h-60">
              {Object.entries(GOOGLE_FONT_GROUPS).map(([group, fonts]) => (
                <SelectGroup key={group}>
                  <SelectLabel className="text-text-muted text-10px font-medium">{FONT_GROUP_KEY[group] ? t(`fontGroups.${FONT_GROUP_KEY[group]}` as never) : group}</SelectLabel>
                  {fonts.map((font) => (
                    <SelectItem key={font} value={font} style={{ fontFamily: font }}>
                      {font}
                    </SelectItem>
                  ))}
                </SelectGroup>
              ))}
              {packFontGroups.map(([pack, fonts]) => (
                <SelectGroup key={`pack:${pack}`}>
                  <SelectLabel className="text-text-muted text-10px font-medium">{pack}</SelectLabel>
                  {fonts.map((font) => (
                    <SelectItem key={font} value={font} style={{ fontFamily: font }}>
                      {font}
                    </SelectItem>
                  ))}
                </SelectGroup>
              ))}
            </SelectContent>
          </Select>
        </PropRow>

        <div className="flex items-center gap-2">
          <PropRow label={t("size")}>
            <Input
              type="number"
              min={8}
              max={500}
              value={cs.font?.size || 32}
              onChange={(e) => {
                const v = Math.max(8, parseInt(e.target.value) || 32);
                updateFont({ size: v });
                updateSubtitle(subtitle.id, {
                  style: { ...(subtitle.style || {}), fontSize: v } as typeof subtitle.style,
                });
              }}
              className="w-14 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
            />
          </PropRow>
          <PropRow label={t("weight")}>
            <Select
              value={String(cs.font?.weight || 400)}
              onValueChange={(v) => updateFont({ weight: parseInt(v) || 400 })}
            >
              <SelectTrigger className="w-ui-80 bg-background-tertiary border-border text-text-primary text-10px h-7">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="bg-background-secondary border-border">
                {FONT_WEIGHTS.map((fw) => (
                  <SelectItem key={fw.value} value={fw.value}>{t(`weights.${fw.key}`)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </PropRow>
        </div>

        <PropRow label={t("color")}>
          <ColorInput
            value={cs.font?.color || "#ffffff"}
            onChange={(v) => {
              updateFont({ color: v });
              updateSubtitle(subtitle.id, {
                style: { ...(subtitle.style || {}), color: v } as typeof subtitle.style,
              });
            }}
          />
        </PropRow>

        <PropRow label={t("opacityPercent")}>
          <Input
            type="number"
            min={0}
            max={100}
            step={5}
            value={Math.round((cs.font?.opacity ?? 1) * 100)}
            onChange={(e) => updateFont({ opacity: Math.min(1, Math.max(0, (parseInt(e.target.value) || 100) / 100)) })}
            className="w-14 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
          />
        </PropRow>
      </SubSection>

      {/* ── ACTIVE WORD ─────────────────────── */}
      <SubSection title={t("activeWord")} icon={<Sparkles size={12} />} defaultOpen={true}>
        <PropRow label={t("color")}>
          <ColorInput
            value={cs.active?.font?.color || "#efbf04"}
            onChange={(v) => {
              updateActive({ color: v });
              updateSubtitle(subtitle.id, {
                style: { ...(subtitle.style || {}), highlightColor: v } as typeof subtitle.style,
              });
            }}
          />
        </PropRow>

        <div className="grid grid-cols-8 gap-1">
          {PRESET_HIGHLIGHT_COLORS.map((color) => (
            <button
              key={color}
              onClick={() => {
                updateActive({ color });
                updateSubtitle(subtitle.id, {
                  style: { ...(subtitle.style || {}), highlightColor: color } as typeof subtitle.style,
                });
              }}
              className={`w-5 h-5 rounded border-2 transition-transform hover:scale-110 ${
                (cs.active?.font?.color || "#efbf04") === color
                  ? "border-gray-12"
                  : "border-transparent"
              }`}
              style={{ backgroundColor: color }}
            />
          ))}
        </div>

        <PropRow label={t("background")}>
          <div className="flex items-center gap-1.5">
            <input
              type="color"
              value={cs.active?.font?.background || "#000000"}
              onChange={(e) => updateActive({ background: e.target.value })}
              className="w-5 h-5 rounded border border-border cursor-pointer bg-transparent"
            />
            <Input
              type="number"
              min={0}
              max={100}
              step={5}
              value={Math.round((cs.active?.font?.backgroundOpacity ?? 1) * 100)}
              onChange={(e) => updateActive({ backgroundOpacity: Math.min(1, Math.max(0, (parseInt(e.target.value) || 100) / 100)) })}
              className="w-12 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
            />
            <span className="text-9px text-text-muted">%</span>
          </div>
        </PropRow>

        <PropRow label={t("strokeWidth")}>
          <Input
            type="number"
            min={0}
            max={20}
            value={cs.active?.stroke?.width || 0}
            onChange={(e) => updateActive(undefined, { width: parseInt(e.target.value) || 0 })}
            className="w-12 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
          />
        </PropRow>

        <PropRow label={t("strokeColor")}>
          <ColorInput
            value={cs.active?.stroke?.color || "#000000"}
            onChange={(v) => updateActive(undefined, { color: v })}
          />
        </PropRow>
      </SubSection>

      {/* ── ANIMATION ──────────────────────── */}
      <SubSection title={t("animation")} icon={<Sparkles size={12} />} defaultOpen={true}>
        <PropRow label={t("style")}>
          <Select
            value={currentAnimationName}
            onValueChange={chooseAnimationStyle}
          >
            <SelectTrigger className="w-ui-100 bg-background-tertiary border-border text-text-primary text-10px h-7">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="bg-background-secondary border-border">
              {ANIM_STYLES.map((s) => (
                <SelectItem key={s} value={s}>{t(`animStyles.${s}`)}</SelectItem>
              ))}
              {otherAnimations.map((a) => (
                <SelectItem key={a.id} value={a.id}>{a.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </PropRow>

        {currentAnimationName === "slide" && (
          <PropRow label={t("direction")}>
            <Select
              value={cs.animation?.direction || "up"}
              onValueChange={(v) => updateAnimation({ direction: v })}
            >
              <SelectTrigger className="w-ui-80 bg-background-tertiary border-border text-text-primary text-10px h-7">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="bg-background-secondary border-border">
                {(["up", "down", "left", "right"] as const).map((d) => (
                  <SelectItem key={d} value={d}>{t(`directions.${d}`)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </PropRow>
        )}

        <div className="flex items-center gap-2">
          <PropRow label={t("wordsPerLine")}>
            <Input
              type="number"
              min={1}
              max={12}
              value={cs.display?.wordsPerLine || 4}
              onChange={(e) => updateDisplay({ wordsPerLine: Math.max(1, Math.min(12, parseInt(e.target.value) || 4)) })}
              className="w-10 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
            />
          </PropRow>
          <PropRow label={t("lines")}>
            <Input
              type="number"
              min={1}
              max={4}
              value={cs.display?.lines || 2}
              onChange={(e) => updateDisplay({ lines: Math.max(1, Math.min(4, parseInt(e.target.value) || 2)) })}
              className="w-10 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
            />
          </PropRow>
        </div>
      </SubSection>

      {/* ── BOX BACKGROUND ──────────────────── */}
      <SubSection title={t("boxBackground")} icon={<BoxSelect size={12} />}>
        <PropRow label={t("color")}>
          <ColorInput
            value={cs.background?.color || "#000000"}
            onChange={(v) => updateBackground({ color: v })}
          />
        </PropRow>

        <PropRow label={t("opacityPercent")}>
          <Input
            type="number"
            min={0}
            max={100}
            step={5}
            value={Math.round((cs.background?.opacity ?? 0) * 100)}
            onChange={(e) => updateBackground({ opacity: Math.min(1, Math.max(0, (parseInt(e.target.value) || 0) / 100)) })}
            className="w-14 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
          />
        </PropRow>

        <PropRow label={t("padding")}>
          <Input
            type="number"
            min={0}
            max={100}
            value={cs.background?.padding || 0}
            onChange={(e) => updateBackground({ padding: parseInt(e.target.value) || 0 })}
            className="w-14 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
          />
        </PropRow>

        <PropRow label={t("radius")}>
          <Input
            type="number"
            min={0}
            max={100}
            value={cs.background?.borderRadius || 0}
            onChange={(e) => updateBackground({ borderRadius: parseInt(e.target.value) || 0 })}
            className="w-14 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
          />
        </PropRow>
      </SubSection>

      {/* ── STROKE ──────────────────────────── */}
      <SubSection title={t("stroke")} icon={<PenTool size={12} />}>
        <div className="flex items-center gap-2">
          <PropRow label={t("width")}>
            <Input
              type="number"
              min={0}
              max={20}
              value={cs.stroke?.width || 0}
              onChange={(e) => updateStroke({ width: parseInt(e.target.value) || 0 })}
              className="w-12 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
            />
          </PropRow>
          <PropRow label={t("color")}>
            <ColorInput
              value={cs.stroke?.color || "#000000"}
              onChange={(v) => updateStroke({ color: v })}
            />
          </PropRow>
        </div>
        <PropRow label={t("opacityPercent")}>
          <Input
            type="number"
            min={0}
            max={100}
            step={5}
            value={Math.round((cs.stroke?.opacity ?? 1) * 100)}
            onChange={(e) => updateStroke({ opacity: Math.min(1, Math.max(0, (parseInt(e.target.value) || 100) / 100)) })}
            className="w-14 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
          />
        </PropRow>
      </SubSection>

      {/* ── SHADOW ──────────────────────────── */}
      <SubSection title={t("shadow")} icon={<Layers size={12} />}>
        <PropRow label={t("color")}>
          <ColorInput
            value={cs.shadow?.color || "#000000"}
            onChange={(v) => updateShadow({ color: v })}
          />
        </PropRow>
        <PropRow label={t("blur")}>
          <Input
            type="number"
            min={0}
            max={50}
            value={cs.shadow?.blur || 0}
            onChange={(e) => updateShadow({ blur: parseInt(e.target.value) || 0 })}
            className="w-12 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
          />
        </PropRow>
        <div className="flex items-center gap-2">
          <PropRow label="X">
            <Input
              type="number"
              min={-50}
              max={50}
              value={cs.shadow?.x || 0}
              onChange={(e) => updateShadow({ x: parseInt(e.target.value) || 0 })}
              className="w-12 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
            />
          </PropRow>
          <PropRow label="Y">
            <Input
              type="number"
              min={-50}
              max={50}
              value={cs.shadow?.y || 0}
              onChange={(e) => updateShadow({ y: parseInt(e.target.value) || 0 })}
              className="w-12 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
            />
          </PropRow>
        </div>
      </SubSection>

      {/* ── ALIGNMENT & TRANSFORM ───────────── */}
      <SubSection title={t("alignmentAndStyle")} icon={<AlignVerticalJustifyCenter size={12} />}>
        {(() => {
          const hasFreeOffset =
            typeof cs.align?.offsetX === "number" || typeof cs.align?.offsetY === "number";
          return (
            <>
              <PropRow label={t("vertical")}>
                <div className="grid grid-cols-3 gap-1">
                  {(["top", "middle", "bottom"] as const).map((pos) => (
                    <button
                      key={pos}
                      onClick={() => setBlockPreset({ vertical: pos })}
                      className={`px-2 py-1 rounded text-9px capitalize transition-colors ${
                        !hasFreeOffset && (cs.align?.vertical || "bottom") === pos
                          ? "bg-primary text-primary-foreground"
                          : "bg-background-tertiary border border-border text-text-secondary hover:text-text-primary"
                      }`}
                    >
                      {t(`positions.${pos}`)}
                    </button>
                  ))}
                </div>
              </PropRow>

              <PropRow label={t("horizontal")}>
                <div className="grid grid-cols-3 gap-1">
                  {(["left", "center", "right"] as const).map((align) => (
                    <button
                      key={align}
                      onClick={() => setBlockPreset({ horizontal: align })}
                      className={`px-2 py-1 rounded text-9px capitalize transition-colors ${
                        !hasFreeOffset && (cs.align?.horizontal || "center") === align
                          ? "bg-primary text-primary-foreground"
                          : "bg-background-tertiary border border-border text-text-secondary hover:text-text-primary"
                      }`}
                    >
                      {t(`positions.${align}`)}
                    </button>
                  ))}
                </div>
              </PropRow>

              {/* Free-drag position: exact placement of the whole caption block.
                  0% = left/top edge, 50% = center, 100% = right/bottom edge. */}
              <PropRow label={t("positionX")}>
                <div className="flex items-center gap-1">
                  <Input
                    type="number"
                    min={0}
                    max={100}
                    value={Math.round(effOffsetX * 100)}
                    onChange={(e) =>
                      setBlockOffset("x", (parseFloat(e.target.value) || 0) / 100)
                    }
                    className="w-14 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
                  />
                  <span className="text-9px text-text-secondary">%</span>
                </div>
              </PropRow>

              <PropRow label={t("positionY")}>
                <div className="flex items-center gap-1">
                  <Input
                    type="number"
                    min={0}
                    max={100}
                    value={Math.round(effOffsetY * 100)}
                    onChange={(e) =>
                      setBlockOffset("y", (parseFloat(e.target.value) || 0) / 100)
                    }
                    className="w-14 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
                  />
                  <span className="text-9px text-text-secondary">%</span>
                </div>
              </PropRow>

              {hasFreeOffset && (
                <div className="px-1 pb-1">
                  <button
                    onClick={() =>
                      setBlockPreset({
                        vertical: (cs.align?.vertical as "top" | "middle" | "bottom") || "bottom",
                      })
                    }
                    className="text-9px text-text-secondary hover:text-text-primary underline"
                  >
                    {t("resetPosition")}
                  </button>
                </div>
              )}
            </>
          );
        })()}

        <PropRow label={t("transform")}>
          <Select
            value={cs.textTransform || ""}
            onValueChange={(v) => updateCS({ textTransform: v || undefined })}
          >
            <SelectTrigger className="w-ui-90 bg-background-tertiary border-border text-text-primary text-10px h-7">
              <SelectValue placeholder={t("none")} />
            </SelectTrigger>
            <SelectContent className="bg-background-secondary border-border">
              <SelectItem value="">{t("none")}</SelectItem>
              <SelectItem value="uppercase">{t("uppercase")}</SelectItem>
              <SelectItem value="lowercase">{t("lowercase")}</SelectItem>
            </SelectContent>
          </Select>
        </PropRow>
      </SubSection>

      {/* ── PADDING ─────────────────────────── */}
      <SubSection title={t("padding")} icon={<BoxSelect size={12} />}>
        <div className="grid grid-cols-2 gap-2">
          {(["top", "right", "bottom", "left"] as const).map((side) => (
            <PropRow key={side} label={t(`positions.${side}`)}>
              <Input
                type="number"
                min={0}
                max={200}
                value={cs.padding?.[side] || 0}
                onChange={(e) => updatePadding({ [side]: parseInt(e.target.value) || 0 })}
                className="w-12 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
              />
            </PropRow>
          ))}
        </div>
      </SubSection>

      {/* ── BORDER ──────────────────────────── */}
      <SubSection title={t("border")} icon={<BoxSelect size={12} />}>
        <div className="flex items-center gap-2">
          <PropRow label={t("width")}>
            <Input
              type="number"
              min={0}
              max={20}
              value={cs.border?.width || 0}
              onChange={(e) => updateBorder({ width: parseInt(e.target.value) || 0 })}
              className="w-12 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
            />
          </PropRow>
          <PropRow label={t("radius")}>
            <Input
              type="number"
              min={0}
              max={100}
              value={cs.border?.radius || 0}
              onChange={(e) => updateBorder({ radius: parseInt(e.target.value) || 0 })}
              className="w-12 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
            />
          </PropRow>
        </div>
        <PropRow label={t("color")}>
          <ColorInput
            value={cs.border?.color || "#000000"}
            onChange={(v) => updateBorder({ color: v })}
          />
        </PropRow>
        <PropRow label={t("opacityPercent")}>
          <Input
            type="number"
            min={0}
            max={100}
            step={5}
            value={Math.round((cs.border?.opacity ?? 1) * 100)}
            onChange={(e) => updateBorder({ opacity: Math.min(1, Math.max(0, (parseInt(e.target.value) || 100) / 100)) })}
            className="w-14 h-7 text-10px bg-background-tertiary border-border text-text-primary text-right"
          />
        </PropRow>
      </SubSection>

      {/* ── MERGE FIELD EXPOSURE ──────────── */}
      <MergeFieldExposure subtitle={subtitle} cs={cs} />
    </div>
  );
};

/* ── Merge Field Exposure ─────────────────────────────── */

const EXPOSABLE_FIELDS = [
  { key: "captionFontFamily", path: "font.family" },
  { key: "captionFontSize", path: "font.size" },
  { key: "captionFontColor", path: "font.color" },
  { key: "captionHighlightColor", path: "active.font.color" },
  { key: "captionBgColor", path: "background.color" },
  { key: "captionBgOpacity", path: "background.opacity" },
  { key: "captionAnimation", path: "animation.style" },
] as const;

function getMergeFieldKey(field: typeof EXPOSABLE_FIELDS[number]): string {
  return `CAPTION_${field.key.replace(/([A-Z])/g, "_$1").toUpperCase()}`;
}

function getCaptionStyleValue(cs: CaptionStyle, path: string): string {
  const parts = path.split(".");
  let current: unknown = cs;
  for (const part of parts) {
    if (current == null || typeof current !== "object") return "";
    current = (current as Record<string, unknown>)[part];
  }
  return current != null ? String(current) : "";
}

const MergeFieldExposure: React.FC<{ subtitle: Subtitle; cs: CaptionStyle }> = ({
  subtitle,
  cs,
}) => {
  const t = useTranslations("inspectorSections.captionStyleSection");
  const addMergeEntry = useShotstackMetadataStore((s) => s.addMergeEntry);
  const metadata = useShotstackMetadataStore((s) => s.metadata);
  const [justExposed, setJustExposed] = useState<string | null>(null);

  const existingMergeKeys = useMemo(
    () => new Set((metadata.merge ?? []).map((m) => m.find.toUpperCase())),
    [metadata.merge],
  );

  const handleExpose = useCallback(
    (field: typeof EXPOSABLE_FIELDS[number]) => {
      const mergeKey = getMergeFieldKey(field);
      const value = getCaptionStyleValue(cs, field.path);
      addMergeEntry({
        find: mergeKey,
        replace: value,
        type: "text",
      });
      setJustExposed(mergeKey);
      setTimeout(() => setJustExposed(null), 2000);
    },
    [cs, addMergeEntry],
  );

  const handleExposeAll = useCallback(() => {
    for (const field of EXPOSABLE_FIELDS) {
      const mergeKey = getMergeFieldKey(field);
      if (!existingMergeKeys.has(mergeKey)) {
        const value = getCaptionStyleValue(cs, field.path);
        addMergeEntry({ find: mergeKey, replace: value, type: "text" });
      }
    }
    setJustExposed("__ALL__");
    setTimeout(() => setJustExposed(null), 2000);
  }, [cs, addMergeEntry, existingMergeKeys]);

  return (
    <SubSection title={t("mergeFields")} icon={<GitMerge size={12} />}>
      <p className="text-9px text-text-muted mb-2">
        {t("mergeFieldsHelp")}
      </p>
      <div className="space-y-1">
        {EXPOSABLE_FIELDS.map((field) => {
          const mergeKey = getMergeFieldKey(field);
          const isExposed = existingMergeKeys.has(mergeKey);
          const wasJust = justExposed === mergeKey || justExposed === "__ALL__";
          return (
            <div key={field.key} className="flex items-center justify-between">
              <span className="text-10px text-text-secondary">{t(`exposable.${field.key}`)}</span>
              {isExposed ? (
                <span className={`text-9px flex items-center gap-1 ${
                  wasJust ? "text-green-11" : "text-text-muted"
                }`}>
                  <Check size={10} />
                  <code className="font-mono">{`{{ ${mergeKey} }}`}</code>
                </span>
              ) : (
                <button
                  onClick={() => handleExpose(field)}
                  className="text-9px text-primary hover:text-primary-hover transition-colors"
                >
                  {t("expose")}
                </button>
              )}
            </div>
          );
        })}
      </div>
      {!EXPOSABLE_FIELDS.every((f) => existingMergeKeys.has(getMergeFieldKey(f))) && (
        <button
          onClick={handleExposeAll}
          className="mt-2 w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg text-10px border border-dashed border-border text-text-muted hover:text-text-primary hover:border-primary/50 transition-colors"
        >
          <GitMerge size={10} />
          {t("exposeAll")}
        </button>
      )}
    </SubSection>
  );
};

export default CaptionStyleSection;
