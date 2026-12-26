/**
 * aac-encoder.ts — AAC sound on browsers that cannot encode it.
 *
 * MP4 and MOV files carry their sound as AAC. Chrome on Linux (a person's own
 * cloud machine, a GPU box, a Linux computer) and Firefox have no AAC encoder,
 * and mediabunny does not stop there: a video export takes the next codec it
 * can write (Opus, which Instagram does not list), and a Conversion asked for
 * AAC leaves the sound out and still calls itself valid. The app ships an
 * encoder for them, `@mediabunny/aac-encoder` (FFmpeg's, in WebAssembly).
 * {@link ensureAacEncoder} loads it, once per page, and only where the browser
 * has none: mediabunny uses a registered encoder before the browser's own, which
 * is faster. The background export has it in a worker of its own
 * (export/export-worker-aac.ts).
 */

type Mediabunny = typeof import("mediabunny");

/**
 * Silent samples the app's own encoder puts in front of the sound: FFmpeg's
 * AAC encoder always starts with one empty 1024-sample frame.
 */
export const APP_AAC_PRIMING_SAMPLES = 1024;

/** Both kept per copy of mediabunny, which is what the encoder registers with. */
const own = new WeakMap<object, Promise<boolean>>();
const ready = new WeakMap<object, Promise<boolean>>();

/** Whether the browser itself encodes AAC. Asked once, before the app's encoder can answer for it. */
export function browserEncodesAac(mb: Pick<Mediabunny, "canEncodeAudio">): Promise<boolean> {
  let asked = own.get(mb);
  if (!asked) {
    asked = mb.canEncodeAudio("aac").catch(() => false);
    own.set(mb, asked);
  }
  return asked;
}

/** Whether AAC can be encoded here, once the app's encoder is loaded where the browser has none. */
export function ensureAacEncoder(mb: Pick<Mediabunny, "canEncodeAudio">): Promise<boolean> {
  let loading = ready.get(mb);
  if (!loading) {
    loading = (async () => {
      if (await browserEncodesAac(mb)) return true;
      (await import("@mediabunny/aac-encoder")).registerAacEncoder();
      return mb.canEncodeAudio("aac");
    })().catch((error) => {
      // A failed download is tried again with the next file.
      ready.delete(mb);
      console.warn("[aac-encoder] AAC encoder not available:", error);
      return false;
    });
    ready.set(mb, loading);
  }
  return loading;
}

/** What {@link lostSoundReason} reads of a mediabunny Conversion. */
interface ConversionTracks {
  readonly utilizedTracks: ReadonlyArray<{ readonly type: string }>;
  readonly discardedTracks: ReadonlyArray<{
    readonly track: { readonly type: string };
    readonly reason: string;
  }>;
}

/**
 * Why a conversion would leave out the sound its source has, or null when it
 * keeps it, was told to drop it, or the source has none.
 */
export function lostSoundReason(conversion: ConversionTracks): string | null {
  if (conversion.utilizedTracks.some((track) => track.type === "audio")) return null;
  const lost = conversion.discardedTracks.find(
    ({ track, reason }) => track.type === "audio" && reason !== "discarded_by_user",
  );
  return lost ? lost.reason : null;
}
