/**
 * Where the browser AI tracks B/C look for their ONNX weights.
 *
 * Weights are never vendored in git, so the app's own `/models/browser-*` holds a
 * README and a manifest and nothing else. That used to be the only default, which
 * meant `resolvePackKind` probed, missed, and reported no pack installed for every
 * user who was not the Salad worker — talking portraits never ran
 * in a real browser for that reason. The model mirror bucket fixes it, since
 * scripts/mirror-models.mjs publishes the flat pack layout the loader asks for.
 *
 * Resolution probes candidates in order rather than picking one, because both bases
 * are legitimate and which one holds weights is a deployment fact, not a build-time
 * one: a self-hoster who does drop weights into `public/models` must keep working,
 * and the hosted app has to reach the bucket without anyone setting a variable. The
 * bucket URL is derived from PUBLIC_SUPABASE_URL, which every deployment already
 * has, so this needs no new configuration.
 */

const MIRROR_BUCKET = "models";

export type BrowserAiPack = "browser-talking-portrait";

function trimSlash(value: string): string {
  return value.replace(/\/$/, "");
}

function envValue(raw: string | undefined): string | undefined {
  return raw && raw.trim() ? trimSlash(raw.trim()) : undefined;
}

/**
 * Bases to try, best-known first.
 *
 * An explicit PUBLIC_*_MODEL_BASE wins outright and suppresses the rest: it is
 * the escape hatch for a private CDN, and quietly falling back off it would hide a
 * misconfigured one.
 *
 * Otherwise same-origin comes first — it is the faster hop when weights really are
 * vendored there, and it 404s immediately when they are not — then the mirror.
 */
export function modelBaseCandidates(pack: BrowserAiPack): string[] {
  // Literal process.env.PUBLIC_* identifiers only. The build inlines those
  // in the client bundle; a computed key is always undefined in the browser,
  // which is what left every tab probing /models/browser-* and never the mirror.
  const explicit = envValue(process.env.PUBLIC_TALKING_PORTRAIT_MODEL_BASE);
  if (explicit) return [explicit];

  const out: string[] = [];
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  out.push(origin ? `${origin}/models/${pack}` : `/models/${pack}`);

  const supabase = envValue(process.env.PUBLIC_SUPABASE_URL);
  if (supabase) {
    // Matches the keys scripts/mirror-models.mjs writes for the flattened packs.
    out.push(
      `${supabase}/storage/v1/object/public/${MIRROR_BUCKET}/_packs/${pack}`,
    );
  }
  return out;
}

/** Successful resolutions only, so a pack mirrored later is still picked up. */
const resolved = new Map<BrowserAiPack, string>();

/**
 * First candidate base that actually holds a usable pack.
 *
 * `usable` is supplied by the caller rather than probed here because each track
 * already knows what "usable" means for it — one of two possible pack
 * shapes for talking portraits — and a sentinel file guessed at
 * in this module could disagree with the real requirement and select a base the
 * loader then fails on.
 *
 * Falls back to the last candidate when nothing resolves, so the caller's own
 * "missing files" reporting names the mirror rather than an origin that was never
 * going to have them.
 */
export async function resolveModelBase(
  pack: BrowserAiPack,
  usable: (base: string) => Promise<boolean>,
): Promise<string> {
  const cached = resolved.get(pack);
  if (cached) return cached;

  const candidates = modelBaseCandidates(pack);
  for (const base of candidates) {
    let ok = false;
    try {
      ok = await usable(base);
    } catch {
      // A probe that throws is a base that cannot serve the pack.
      ok = false;
    }
    if (ok) {
      resolved.set(pack, base);
      return base;
    }
  }
  return candidates[candidates.length - 1];
}

/** Test seam: resolution is memoised for the page's lifetime otherwise. */
export function resetResolvedModelBases(): void {
  resolved.clear();
}

/** Track B required ONNX filenames (Timeline Studio / WebGPU SPADE lineage) */
export const TALKING_PORTRAIT_MODEL_FILES = {
  joyvasaHubert: "joyvasa_hubert.onnx",
  joyvasaMotion: "joyvasa_motion.onnx",
  lpAppearance: "lp_appearance.onnx",
  lpMotion: "lp_motion.onnx",
  lpWarping: "lp_warping.onnx",
  lpSpade: "lp_spade_generator.onnx",
  manifest: "manifest.json",
} as const;
