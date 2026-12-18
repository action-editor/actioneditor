/**
 * copy-join-bitstream.ts — AVC parameter sets for a track fed by several encoders.
 *
 * An MP4 video track declares one encoder setup (the `avcC` box: SPS and PPS).
 * Packets copied from a second source, or encoded here for a drawn span, were
 * made with a different setup. The fix is the one `ffmpeg -f concat -c copy`
 * uses: put each piece's own SPS/PPS in front of its key frames, inside the
 * packet. Decoders read parameter sets from the stream as they arrive, so the
 * switch happens exactly on the key frame that needs it. Checked against
 * ffmpeg and AVFoundation (QuickTime's decoder) with x264 and VideoToolbox
 * pieces in one track.
 */

/** SPS and PPS NAL units out of an AVCDecoderConfigurationRecord (`avcC`). */
export function parseAvcConfig(description: Uint8Array): {
  nalLengthSize: number;
  profile: number;
  parameterSets: Uint8Array[];
} | null {
  if (description.byteLength < 7 || description[0] !== 1) return null;
  const nalLengthSize = (description[4] & 0x03) + 1;
  const sets: Uint8Array[] = [];
  let at = 5;
  const spsCount = description[at++] & 0x1f;
  for (let i = 0; i < spsCount; i++) {
    if (at + 2 > description.byteLength) return null;
    const size = (description[at] << 8) | description[at + 1];
    at += 2;
    if (at + size > description.byteLength) return null;
    sets.push(description.subarray(at, at + size));
    at += size;
  }
  if (at >= description.byteLength) return null;
  const ppsCount = description[at++];
  for (let i = 0; i < ppsCount; i++) {
    if (at + 2 > description.byteLength) return null;
    const size = (description[at] << 8) | description[at + 1];
    at += 2;
    if (at + size > description.byteLength) return null;
    sets.push(description.subarray(at, at + size));
    at += size;
  }
  if (sets.length === 0) return null;
  return { nalLengthSize, profile: description[1], parameterSets: sets };
}

/** The parameter sets as 4-byte length-prefixed NAL units, ready to prepend. */
export function avcParameterSetPrefix(description: Uint8Array): Uint8Array | null {
  const parsed = parseAvcConfig(description);
  if (!parsed) return null;
  const total = parsed.parameterSets.reduce((sum, nal) => sum + 4 + nal.byteLength, 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let at = 0;
  for (const nal of parsed.parameterSets) {
    view.setUint32(at, nal.byteLength);
    out.set(nal, at + 4);
    at += 4 + nal.byteLength;
  }
  return out;
}

/** `prefix` followed by `packet`, as one packet body. */
export function withPrefix(prefix: Uint8Array, packet: Uint8Array): Uint8Array {
  const out = new Uint8Array(prefix.byteLength + packet.byteLength);
  out.set(prefix, 0);
  out.set(packet, prefix.byteLength);
  return out;
}

/** True for 8-bit 4:2:0 AVC profiles (Baseline, Main, Extended, High). */
export function avcProfileIsEightBit420(profile: number): boolean {
  return profile === 66 || profile === 77 || profile === 88 || profile === 100;
}

/** A short stable key for a byte string (FNV-1a), to compare encoder setups. */
export function bytesKey(bytes: Uint8Array | null | undefined): string {
  if (!bytes) return "none";
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.byteLength; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return `${bytes.byteLength}:${(hash >>> 0).toString(16)}`;
}

/** An `avc1.PPCCLL` codec string for a size and rate, High profile. */
export function avcCodecStringFor(width: number, height: number, frameRate: number): string {
  const macroblocks = Math.ceil(width / 16) * Math.ceil(height / 16);
  const perSecond = macroblocks * frameRate;
  // [level_idc, max macroblocks per frame, max macroblocks per second]
  const levels: Array<[number, number, number]> = [
    [0x1f, 3600, 108000],
    [0x20, 5120, 216000],
    [0x28, 8192, 245760],
    [0x2a, 8704, 522240],
    [0x32, 22080, 589824],
    [0x33, 36864, 983040],
    [0x34, 36864, 2073600],
  ];
  const level = levels.find(([, frame, rate]) => macroblocks <= frame && perSecond <= rate) ?? levels[levels.length - 1];
  return `avc1.6400${level[0].toString(16).padStart(2, "0")}`;
}
