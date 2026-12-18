/**
 * mp4-audio-edit-list.ts — make an exported MP4/MOV as long as its picture.
 *
 * Exports ran a little longer than their timeline (10.40 s came back 10.42 or
 * 10.47 s, 237.80 came back 237.89), which matters when parts are joined end
 * to end. The video track is exact; the extra is audio:
 *
 * - AAC. Chrome's encoder puts priming samples (2112 on macOS) in front of the
 *   first real sample and pads the end to whole 1024-sample frames. mediabunny
 *   writes an edit list only for a track that starts late, so players play the
 *   priming as sound: the audio of every AAC export sat 44–48 ms behind its
 *   picture and the file ran 65–94 ms long.
 * - Opus. The 312-sample pre-skip is in dOps and decoders honour it, so sync is
 *   right, but the track still runs past the picture by the pre-skip plus the
 *   padding to whole 20 ms frames.
 *
 * The fix is the edit list every player already reads: the audio starts
 * `delay` samples into its media, skipping the priming, and plays for the
 * picture's length; the movie and audio track headers say that length.
 * mediabunny writes moov as the last box (`fastStart: false` on both export
 * paths), so growing it by the 36-byte edts box moves no sample data and every
 * chunk offset stays valid.
 *
 * This rewrites bytes in a user's file, so anything it does not recognise, or
 * cannot parse with certainty, comes back untouched.
 */

import { measureAacPrimingSamples } from "./audio-encoder-delay";

interface BoxRef {
  type: string;
  start: number;
  size: number;
  headerSize: number;
}

const U32_MAX = 0xffffffff;
const I32_MAX = 0x7fffffff;
/** dOps PreSkip is counted at 48 kHz whatever the track's timescale. */
const OPUS_PRESKIP_RATE = 48000;
/**
 * The largest moov read into memory. An hour of 60 fps video with its audio
 * has a moov of about 2 MB; a box past this is not one of our exports.
 */
const MAX_MOOV_BYTES = 64 * 2 ** 20;

function dataView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function readU64(view: DataView, at: number): number {
  return view.getUint32(at) * 2 ** 32 + view.getUint32(at + 4);
}

function writeU64(view: DataView, at: number, value: number): void {
  view.setUint32(at, Math.floor(value / 2 ** 32));
  view.setUint32(at + 4, value >>> 0);
}

function fourcc(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(
    bytes[at] ?? 0,
    bytes[at + 1] ?? 0,
    bytes[at + 2] ?? 0,
    bytes[at + 3] ?? 0,
  );
}

/** The boxes that tile [from, to) exactly, or null when they do not. */
function childBoxes(bytes: Uint8Array, from: number, to: number): BoxRef[] | null {
  const view = dataView(bytes);
  const boxes: BoxRef[] = [];
  let pos = from;
  while (pos < to) {
    if (to - pos < 8) return null;
    let size = view.getUint32(pos);
    let headerSize = 8;
    if (size === 1) {
      if (to - pos < 16) return null;
      size = readU64(view, pos + 8);
      headerSize = 16;
    } else if (size === 0) {
      size = to - pos;
    }
    if (size < headerSize || pos + size > to) return null;
    boxes.push({ type: fourcc(bytes, pos + 4), start: pos, size, headerSize });
    pos += size;
  }
  return boxes;
}

function childrenOf(bytes: Uint8Array, box: BoxRef): BoxRef[] | null {
  return childBoxes(bytes, box.start + box.headerSize, box.start + box.size);
}

/** Where a full box's fields start (after its version and flags). */
function payload(box: BoxRef): number {
  return box.start + box.headerSize + 4;
}

function version(bytes: Uint8Array, box: BoxRef): number {
  return bytes[box.start + box.headerSize] ?? 0;
}

function only(boxes: BoxRef[], type: string): BoxRef | null {
  const found = boxes.filter((b) => b.type === type);
  return found.length === 1 ? (found[0] ?? null) : null;
}

export interface Mp4AudioTrack {
  /** The stsd sample entry: 'mp4a' is AAC, 'Opus' is Opus. */
  sampleEntry: string;
  codec: "aac" | "opus" | null;
  /** mdhd timescale; mediabunny sets it to the sample rate. */
  timescale: number;
  /** mdhd duration: every sample the track holds, priming and padding included. */
  mediaDuration: number;
  channels: number;
  /** Opus only: dOps PreSkip, in 48 kHz samples. */
  opusPreSkip: number | null;
  hasEditList: boolean;
}

export interface Mp4MovieTiming {
  movieTimescale: number;
  movieDuration: number;
  /** The picture's length (video tkhd duration) in the movie timescale. */
  videoDuration: number | null;
  audio: Mp4AudioTrack | null;
}

interface ParsedMoov {
  moovHeaderSize: number;
  timing: Mp4MovieTiming;
  mvhdDurationAt: number;
  mvhdWide: boolean;
  audioTrak: BoxRef | null;
  audioTkhd: BoxRef | null;
  audioTkhdDurationAt: number;
  audioTkhdWide: boolean;
}

function readAudioEntry(
  bytes: Uint8Array,
  stbl: BoxRef,
): { sampleEntry: string; channels: number; opusPreSkip: number | null } | null {
  const stblKids = childrenOf(bytes, stbl);
  const stsd = stblKids && only(stblKids, "stsd");
  if (!stsd) return null;
  const view = dataView(bytes);
  const entriesAt = payload(stsd);
  if (entriesAt + 4 > stsd.start + stsd.size) return null;
  const entryCount = view.getUint32(entriesAt);
  if (entryCount < 1) return null;
  const entries = childBoxes(bytes, entriesAt + 4, stsd.start + stsd.size);
  const entry = entries?.[0];
  if (!entry || entry.headerSize !== 8 || entry.size < 36) return null;
  // AudioSampleEntry: 6 reserved, data_reference_index, 8 reserved (or the
  // QuickTime version/revision/vendor), then channelcount.
  const channels = view.getUint16(entry.start + 24);
  let opusPreSkip: number | null = null;
  if (entry.type === "Opus") {
    // dOps is a child box after the fixed fields, which are longer in
    // QuickTime's v1/v2 sound descriptions, so it is found by its tag.
    for (let at = entry.start + 36; at + 4 <= entry.start + entry.size; at++) {
      if (fourcc(bytes, at) !== "dOps") continue;
      const boxStart = at - 4;
      const boxSize = view.getUint32(boxStart);
      if (boxSize >= 19 && boxStart + boxSize <= entry.start + entry.size) {
        opusPreSkip = view.getUint16(boxStart + 8 + 2);
      }
      break;
    }
  }
  return { sampleEntry: entry.type, channels, opusPreSkip };
}

function parseMoov(moov: Uint8Array): ParsedMoov | null {
  const top = childBoxes(moov, 0, moov.length);
  const moovBox = top?.length === 1 ? top[0] : undefined;
  if (!moovBox || moovBox.type !== "moov") return null;
  const kids = childrenOf(moov, moovBox);
  if (!kids) return null;
  const view = dataView(moov);

  const mvhd = only(kids, "mvhd");
  if (!mvhd) return null;
  const mvhdWide = version(moov, mvhd) === 1;
  const movieTimescale = view.getUint32(payload(mvhd) + (mvhdWide ? 16 : 8));
  const mvhdDurationAt = payload(mvhd) + (mvhdWide ? 20 : 12);
  const movieDuration = mvhdWide
    ? readU64(view, mvhdDurationAt)
    : view.getUint32(mvhdDurationAt);

  let videoDuration: number | null = null;
  let videoTracks = 0;
  let audio: Mp4AudioTrack | null = null;
  let audioTrak: BoxRef | null = null;
  let audioTkhd: BoxRef | null = null;
  let audioTkhdDurationAt = 0;
  let audioTkhdWide = false;

  for (const trak of kids.filter((b) => b.type === "trak")) {
    const trakKids = childrenOf(moov, trak);
    if (!trakKids) return null;
    const tkhd = only(trakKids, "tkhd");
    const mdia = only(trakKids, "mdia");
    if (!tkhd || !mdia) return null;
    const mdiaKids = childrenOf(moov, mdia);
    if (!mdiaKids) return null;
    const mdhd = only(mdiaKids, "mdhd");
    const hdlr = only(mdiaKids, "hdlr");
    if (!mdhd || !hdlr) return null;
    const handler = fourcc(moov, payload(hdlr) + 4);
    const tkhdWide = version(moov, tkhd) === 1;
    const tkhdDurationAt = payload(tkhd) + (tkhdWide ? 24 : 16);
    const tkhdDuration = tkhdWide
      ? readU64(view, tkhdDurationAt)
      : view.getUint32(tkhdDurationAt);

    if (handler === "vide") {
      videoTracks++;
      videoDuration = tkhdDuration;
    } else if (handler === "soun") {
      // Exports carry one audio track; two would make "the audio" ambiguous.
      if (audio) return null;
      const mdhdWide = version(moov, mdhd) === 1;
      const timescale = view.getUint32(payload(mdhd) + (mdhdWide ? 16 : 8));
      const mediaDuration = mdhdWide
        ? readU64(view, payload(mdhd) + 20)
        : view.getUint32(payload(mdhd) + 12);
      const minf = only(mdiaKids, "minf");
      const minfKids = minf && childrenOf(moov, minf);
      const stbl = minfKids && only(minfKids, "stbl");
      const entry = stbl ? readAudioEntry(moov, stbl) : null;
      if (!entry) return null;
      audio = {
        sampleEntry: entry.sampleEntry,
        codec:
          entry.sampleEntry === "mp4a"
            ? "aac"
            : entry.sampleEntry === "Opus"
              ? "opus"
              : null,
        timescale,
        mediaDuration,
        channels: entry.channels,
        opusPreSkip: entry.opusPreSkip,
        hasEditList: trakKids.some((b) => b.type === "edts"),
      };
      audioTrak = trak;
      audioTkhd = tkhd;
      audioTkhdDurationAt = tkhdDurationAt;
      audioTkhdWide = tkhdWide;
    }
  }
  if (videoTracks > 1) return null;

  return {
    moovHeaderSize: moovBox.headerSize,
    timing: { movieTimescale, movieDuration, videoDuration, audio },
    mvhdDurationAt,
    mvhdWide,
    audioTrak,
    audioTkhd,
    audioTkhdDurationAt,
    audioTkhdWide,
  };
}

/** The movie's timing as its moov box states it, or null when unrecognised. */
export function readMovieTiming(moov: Uint8Array): Mp4MovieTiming | null {
  try {
    return parseMoov(moov)?.timing ?? null;
  } catch {
    return null;
  }
}

function growBox(bytes: Uint8Array, at: number, headerSize: number, by: number): boolean {
  const view = dataView(bytes);
  if (headerSize === 16) {
    writeU64(view, at + 8, readU64(view, at + 8) + by);
    return true;
  }
  const size = view.getUint32(at) + by;
  if (size > U32_MAX) return false;
  view.setUint32(at, size);
  return true;
}

function writeDuration(bytes: Uint8Array, at: number, wide: boolean, value: number): boolean {
  const view = dataView(bytes);
  if (wide) {
    writeU64(view, at, value);
    return true;
  }
  if (value > U32_MAX) return false;
  view.setUint32(at, value);
  return true;
}

export interface AudioEdit {
  /** Samples skipped at the start, in the audio track's timescale. */
  mediaTime: number;
  /** How long the audio plays, in the movie timescale: the picture's length, or the audio's when shorter. */
  segmentDuration: number;
  movieTimescale: number;
}

/**
 * `moov` with an edit list on its audio track that skips `delaySamples` and
 * ends with the picture, the audio tkhd and mvhd durations clamped to match.
 * Null when the box is not one this can edit safely: no video or audio track,
 * an edit list already there, or a delay longer than the audio.
 */
export function withAudioEditList(
  moov: Uint8Array,
  delaySamples: number,
): { moov: Uint8Array<ArrayBuffer>; edit: AudioEdit } | null {
  let parsed: ParsedMoov | null;
  try {
    parsed = parseMoov(moov);
  } catch {
    return null;
  }
  if (!parsed) return null;
  const { timing } = parsed;
  const { audio, videoDuration, movieTimescale } = timing;
  const trak = parsed.audioTrak;
  const tkhd = parsed.audioTkhd;
  if (!audio || !trak || !tkhd || audio.hasEditList) return null;
  if (!(videoDuration && videoDuration > 0)) return null;
  if (!(audio.timescale > 0) || !(movieTimescale > 0)) return null;

  const mediaTime = Math.max(0, Math.round(delaySamples));
  if (!Number.isFinite(mediaTime) || mediaTime >= audio.mediaDuration) return null;
  const audioSpan = Math.floor(
    ((audio.mediaDuration - mediaTime) * movieTimescale) / audio.timescale,
  );
  const segmentDuration = Math.min(videoDuration, audioSpan);
  if (!(segmentDuration > 0)) return null;

  // edts { elst v0|v1, one entry: segment_duration, media_time, rate 1.0 }.
  const wide = segmentDuration > U32_MAX || mediaTime > I32_MAX;
  const elstSize = 16 + (wide ? 20 : 12);
  const edtsSize = 8 + elstSize;
  const edts = new Uint8Array(edtsSize);
  const ev = dataView(edts);
  ev.setUint32(0, edtsSize);
  edts.set([0x65, 0x64, 0x74, 0x73], 4); // "edts"
  ev.setUint32(8, elstSize);
  edts.set([0x65, 0x6c, 0x73, 0x74], 12); // "elst"
  ev.setUint8(16, wide ? 1 : 0); // version; flags stay 0
  ev.setUint32(20, 1); // entry_count
  if (wide) {
    writeU64(ev, 24, segmentDuration);
    writeU64(ev, 32, mediaTime);
    ev.setInt16(40, 1); // media_rate_integer
    ev.setInt16(42, 0); // media_rate_fraction
  } else {
    ev.setUint32(24, segmentDuration);
    ev.setInt32(28, mediaTime);
    ev.setInt16(32, 1);
    ev.setInt16(34, 0);
  }

  // Straight after tkhd, where ISO 14496-12 puts edts. Everything before that
  // point keeps its offset, which is where moov's, trak's and both duration
  // fields sit (mvhd is moov's first child).
  const insertAt = tkhd.start + tkhd.size;
  const out = new Uint8Array(moov.length + edtsSize);
  out.set(moov.subarray(0, insertAt), 0);
  out.set(edts, insertAt);
  out.set(moov.subarray(insertAt), insertAt + edtsSize);
  const shifted = (at: number) => (at >= insertAt ? at + edtsSize : at);

  if (!growBox(out, 0, parsed.moovHeaderSize, edtsSize)) return null;
  if (!growBox(out, shifted(trak.start), trak.headerSize, edtsSize)) return null;
  if (!writeDuration(out, shifted(parsed.mvhdDurationAt), parsed.mvhdWide, videoDuration)) {
    return null;
  }
  if (
    !writeDuration(
      out,
      shifted(parsed.audioTkhdDurationAt),
      parsed.audioTkhdWide,
      segmentDuration,
    )
  ) {
    return null;
  }

  return { moov: out, edit: { mediaTime, segmentDuration, movieTimescale } };
}

async function readHeader(blob: Blob, at: number): Promise<BoxRef | null> {
  if (blob.size - at < 8) return null;
  // Eight bytes, and eight more only for a 64-bit size, so no byte of a box's
  // payload is read: a 3 GB export's mdat stays where the browser keeps it.
  const head = new Uint8Array(await blob.slice(at, at + 8).arrayBuffer());
  if (head.length < 8) return null;
  let size = dataView(head).getUint32(0);
  let headerSize = 8;
  if (size === 1) {
    if (blob.size - at < 16) return null;
    const large = new Uint8Array(await blob.slice(at + 8, at + 16).arrayBuffer());
    if (large.length < 8) return null;
    size = readU64(dataView(large), 0);
    headerSize = 16;
  } else if (size === 0) {
    size = blob.size - at;
  }
  if (size < headerSize || at + size > blob.size) return null;
  return { type: fourcc(head, 4), start: at, size, headerSize };
}

/** moov's place in the file when it is the last top-level box of an ftyp file. */
async function findTrailingMoov(blob: Blob): Promise<BoxRef | null> {
  let at = 0;
  let first: BoxRef | null = null;
  let last: BoxRef | null = null;
  for (let count = 0; at < blob.size; count++) {
    if (count > 64) return null;
    const box = await readHeader(blob, at);
    if (!box) return null;
    first ??= box;
    last = box;
    at += box.size;
  }
  if (first?.type !== "ftyp" || last?.type !== "moov") return null;
  return last;
}

export interface Mp4AudioEdit {
  codec: "aac" | "opus";
  /** Samples skipped at the start, in the audio track's timescale (its sample rate). */
  delaySamples: number;
  sampleRate: number;
  /**
   * Where the delay came from. "unknown" is an AAC encoder whose priming could
   * not be measured: the audio then keeps its lag and only ends with the
   * picture.
   */
  delaySource: "measured" | "pre-skip" | "unknown";
  /** The audio's length now, seconds: the picture's, or less when the audio is shorter. */
  durationSec: number;
}

export interface Mp4AudioEditResult {
  /** The file to keep: rewritten when `edit` is set, else the input. */
  blob: Blob;
  edit: Mp4AudioEdit | null;
  /** Why the file was left as it was. */
  skipped?: string;
}

export interface Mp4AudioEditOptions {
  /**
   * This page's AAC encoder priming, in samples; null when it cannot be told.
   * Defaults to {@link measureAacPrimingSamples}.
   */
  aacDelay?: (audio: { sampleRate: number; channels: number }) => Promise<number | null>;
}

/**
 * Give an exported MP4/MOV an audio edit list that skips the encoder's
 * priming and ends with the picture, so the file is the timeline's length and
 * its sound is in sync. Only the top-level box headers and the trailing moov
 * are read, and only the moov is replaced; the rest of the file is the same
 * bytes, sliced, not copied. Any read error, a quota error included, gives the
 * file back as it was, with the reason.
 */
export async function addMp4AudioEditList(
  blob: Blob,
  options: Mp4AudioEditOptions = {},
): Promise<Mp4AudioEditResult> {
  const keep = (skipped: string): Mp4AudioEditResult => ({ blob, edit: null, skipped });
  try {
    const moovBox = await findTrailingMoov(blob);
    if (!moovBox) return keep("not an MP4/MOV whose moov box is last");
    if (moovBox.size > MAX_MOOV_BYTES) return keep("its moov box is too large to rewrite");
    const moov = new Uint8Array(
      await blob.slice(moovBox.start, moovBox.start + moovBox.size).arrayBuffer(),
    );
    const timing = readMovieTiming(moov);
    if (!timing) return keep("its moov box was not recognised");
    const { audio } = timing;
    if (!audio) return keep("no audio track");
    if (timing.videoDuration == null) return keep("no video track");
    if (audio.hasEditList) return keep("the audio track already has an edit list");
    if (!audio.codec) return keep(`${audio.sampleEntry} audio is left as written`);

    let delaySamples = 0;
    let delaySource: Mp4AudioEdit["delaySource"] = "unknown";
    if (audio.codec === "opus") {
      if (audio.opusPreSkip == null) return keep("an Opus track without a pre-skip");
      delaySamples = Math.round(
        (audio.opusPreSkip * audio.timescale) / OPUS_PRESKIP_RATE,
      );
      delaySource = "pre-skip";
    } else {
      const measure =
        options.aacDelay ??
        ((a: { sampleRate: number; channels: number }) =>
          measureAacPrimingSamples({ sampleRate: a.sampleRate, channels: a.channels }));
      const measured = await measure({
        sampleRate: audio.timescale,
        channels: audio.channels,
      }).catch(() => null);
      if (measured != null && Number.isFinite(measured) && measured >= 0) {
        delaySamples = Math.round(measured);
        delaySource = "measured";
      }
    }

    const rewritten = withAudioEditList(moov, delaySamples);
    if (!rewritten) return keep("the audio track could not be given an edit list");
    // The head is a slice of the export (the browser shares its bytes, nothing
    // is copied); only the new moov is new memory.
    const out = new Blob([blob.slice(0, moovBox.start), rewritten.moov], {
      type: blob.type,
    });
    // Chrome can fail to store a blob when the disk is nearly full, and says so
    // only when it is read. Read the new moov's header back before trusting it.
    const back = new Uint8Array(
      await out.slice(moovBox.start, moovBox.start + 8).arrayBuffer(),
    );
    if (back.length !== 8 || back.some((byte, i) => byte !== rewritten.moov[i])) {
      return keep("the rewritten file could not be read back");
    }
    return {
      blob: out,
      edit: {
        codec: audio.codec,
        delaySamples,
        sampleRate: audio.timescale,
        delaySource,
        durationSec: rewritten.edit.segmentDuration / rewritten.edit.movieTimescale,
      },
    };
  } catch (err) {
    return keep(
      `the file could not be read (${err instanceof Error ? err.message : String(err)})`,
    );
  }
}
