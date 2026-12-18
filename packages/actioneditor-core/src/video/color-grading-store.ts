/**
 * color-grading-store.ts — per-clip colour grading settings, shared by both
 * render paths.
 *
 * Grading used to live only in `EffectsBridge.clipColorGrading`, a Map inside the
 * UI package. That had two consequences:
 *
 *   - **Export ignored it.** `video-engine` is in core and can't reach a UI
 *     bridge, so colour wheels, curves, LUTs and HSL showed up in the preview and
 *     then silently vanished from the rendered video.
 *   - **It didn't survive a reload.** Nothing collected the Map into the saved
 *     project, so a grade was lost the moment the tab closed. The bridge has had
 *     `serializeEffects`/`deserializeEffects` for this the whole time, but nothing
 *     ever called them.
 *
 * Keeping the settings in core, alongside the other engine singletons that
 * `engine-project-state.ts` persists, gives preview, export and save one source of
 * truth. {@link applyColorGrading} is the single chaining implementation, so the
 * two paths can't apply the same grade in a different order.
 */

import type {
  ColorGradingEngine,
  ColorWheelValues,
  CurvesValues,
  HSLValues,
  LUTData,
} from "./color-grading-engine";

/** A clip's full grade. Every stage is optional and skipped when absent. */
export interface ColorGradingSettings {
  colorWheels?: ColorWheelValues;
  curves?: CurvesValues;
  lut?: LUTData;
  hsl?: HSLValues;
}

/**
 * JSON-safe form for the saved project.
 *
 * The LUT is base64 rather than a number array: a 33³ cube is ~108KB of bytes,
 * which serializes to well over 400KB as `[12,34,...]` and would eat a tenth of
 * the 4.5MB template save body on its own. Base64 costs ~33% instead of ~300%.
 */
export interface SerializedColorGradingSettings {
  colorWheels?: ColorWheelValues;
  curves?: CurvesValues;
  lut?: { data: string; size: number; intensity: number };
  hsl?: HSLValues;
}

const settingsByClip = new Map<string, ColorGradingSettings>();

/** A clip's grade, or an empty object when it has none. */
export function getColorGradingSettings(clipId: string): ColorGradingSettings {
  return settingsByClip.get(clipId) ?? {};
}

/** Merge `patch` into a clip's grade. */
export function setColorGradingSettings(
  clipId: string,
  patch: Partial<ColorGradingSettings>,
): ColorGradingSettings {
  const merged = { ...getColorGradingSettings(clipId), ...patch };
  settingsByClip.set(clipId, merged);
  return merged;
}

/** Drop a clip's grade entirely. */
export function clearColorGradingSettings(clipId: string): boolean {
  return settingsByClip.delete(clipId);
}

/** Every clip's grade, for a save. Clips with an empty grade are omitted. */
export function getAllColorGradingSettings(): Record<
  string,
  ColorGradingSettings
> {
  const out: Record<string, ColorGradingSettings> = {};
  for (const [clipId, settings] of settingsByClip) {
    if (hasAnyGrade(settings)) out[clipId] = settings;
  }
  return out;
}

/**
 * Replace all grades with the ones from a project being opened.
 *
 * Replaces rather than merges, so a previous project's grade can't leak into the
 * next one.
 */
export function loadColorGradingSettings(
  settings: Record<string, ColorGradingSettings>,
): void {
  settingsByClip.clear();
  for (const [clipId, value] of Object.entries(settings ?? {})) {
    if (hasAnyGrade(value)) settingsByClip.set(clipId, value);
  }
}

/** Whether a grade would change any pixels. */
export function hasAnyGrade(settings: ColorGradingSettings): boolean {
  return Boolean(
    settings.colorWheels || settings.curves || settings.lut || settings.hsl,
  );
}

/**
 * Run a grade over one frame.
 *
 * Stage order is wheels → curves → LUT → HSL, matching a conventional grading
 * pipeline: primary correction first, then the creative look, then targeted
 * adjustments. Order matters, which is why both render paths call this rather
 * than chaining the engine themselves.
 */
export async function applyColorGrading(
  engine: ColorGradingEngine,
  image: ImageBitmap,
  settings: ColorGradingSettings,
): Promise<{ image: ImageBitmap; processingTime: number }> {
  let current = image;
  let processingTime = 0;

  if (settings.colorWheels) {
    const result = await engine.applyColorWheels(current, settings.colorWheels);
    current = result.image;
    processingTime += result.processingTime;
  }

  if (settings.curves) {
    const result = await engine.applyCurves(current, settings.curves);
    current = result.image;
    processingTime += result.processingTime;
  }

  if (settings.lut) {
    const result = await engine.applyLUT(current, settings.lut);
    current = result.image;
    processingTime += result.processingTime;
  }

  if (settings.hsl) {
    const result = await engine.applyHSL(current, settings.hsl);
    current = result.image;
    processingTime += result.processingTime;
  }

  return { image: current, processingTime };
}

// ── serialization ────────────────────────────────────────────────────────────

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  // Chunked to stay well under the argument-count limit on String.fromCharCode;
  // a 64³ LUT is ~786KB of bytes and would blow the stack in one call.
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Base64 length past which one clip's LUT is worth complaining about.
 *
 * A 33³ cube — the common export size from Resolve and Lightroom — is ~144KB
 * encoded. A 64³ cube is over 1MB, and several of those would exhaust the 4.5MB
 * body the template save rides on. Flagged rather than dropped: silently
 * discarding a look the user loaded is worse than a large save.
 */
const LUT_WARN_BASE64_BYTES = 200_000;

/** Convert every clip's grade to its JSON-safe form. */
export function serializeColorGradingMap(
  settings: Record<string, ColorGradingSettings>,
): Record<string, SerializedColorGradingSettings> {
  const out: Record<string, SerializedColorGradingSettings> = {};
  for (const [clipId, value] of Object.entries(settings ?? {})) {
    if (!hasAnyGrade(value)) continue;
    const serialized = serializeColorGrading(value);
    if (
      serialized.lut &&
      serialized.lut.data.length > LUT_WARN_BASE64_BYTES
    ) {
      console.warn(
        `[color-grading] Clip ${clipId} carries a ${serialized.lut.size}³ LUT that ` +
          `serializes to ${Math.round(serialized.lut.data.length / 1024)}KB. Several ` +
          `of these will exceed the template save limit; prefer a 33³ cube.`,
      );
    }
    out[clipId] = serialized;
  }
  return out;
}

/**
 * Rebuild every clip's grade from the saved blob.
 *
 * Tolerates a missing or malformed blob by returning an empty map, so a bad grade
 * can't stop a template from loading.
 */
export function deserializeColorGradingMap(
  serialized: Record<string, SerializedColorGradingSettings> | undefined | null,
): Record<string, ColorGradingSettings> {
  const out: Record<string, ColorGradingSettings> = {};
  if (!serialized || typeof serialized !== "object") return out;
  for (const [clipId, value] of Object.entries(serialized)) {
    if (!value || typeof value !== "object") continue;
    const grade = deserializeColorGrading(value);
    if (hasAnyGrade(grade)) out[clipId] = grade;
  }
  return out;
}

/** Convert a grade to its JSON-safe form. */
export function serializeColorGrading(
  settings: ColorGradingSettings,
): SerializedColorGradingSettings {
  const out: SerializedColorGradingSettings = {};
  if (settings.colorWheels) out.colorWheels = settings.colorWheels;
  if (settings.curves) out.curves = settings.curves;
  if (settings.hsl) out.hsl = settings.hsl;
  if (settings.lut) {
    out.lut = {
      data: bytesToBase64(settings.lut.data),
      size: settings.lut.size,
      intensity: settings.lut.intensity,
    };
  }
  return out;
}

/**
 * Rebuild a grade from its JSON-safe form.
 *
 * A malformed LUT is dropped rather than thrown, so one bad cube can't stop a
 * whole project from opening.
 */
export function deserializeColorGrading(
  serialized: SerializedColorGradingSettings,
): ColorGradingSettings {
  const out: ColorGradingSettings = {};
  if (serialized.colorWheels) out.colorWheels = serialized.colorWheels;
  if (serialized.curves) out.curves = serialized.curves;
  if (serialized.hsl) out.hsl = serialized.hsl;
  if (serialized.lut) {
    try {
      const data = base64ToBytes(serialized.lut.data);
      const size = serialized.lut.size;
      if (size > 1 && data.length >= size * size * size * 3) {
        out.lut = { data, size, intensity: serialized.lut.intensity };
      } else {
        console.warn(
          `[color-grading] Dropping a LUT whose data is too short for size ${size}`,
        );
      }
    } catch (err) {
      console.warn("[color-grading] Dropping an undecodable LUT", err);
    }
  }
  return out;
}
