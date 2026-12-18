/**
 * Audio feature helpers for talking-portrait preview when JoyVASA ONNX is absent.
 * Neural path uses JoyVASA HuBERT + diffusion (see joyvasa.ts).
 */

export async function decodeAudioRmsEnvelope(
  audioBlob: Blob,
  fps: number,
): Promise<Float32Array> {
  const ctx = new AudioContext();
  try {
    const buf = await ctx.decodeAudioData(await audioBlob.arrayBuffer());
    const ch0 = buf.getChannelData(0);
    const duration = buf.duration;
    const n = Math.max(1, Math.ceil(duration * fps));
    const samplesPerFrame = Math.max(1, Math.floor(ch0.length / n));
    const env = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let sum = 0;
      const start = i * samplesPerFrame;
      const end = Math.min(ch0.length, start + samplesPerFrame);
      for (let j = start; j < end; j++) sum += ch0[j] * ch0[j];
      env[i] = Math.sqrt(sum / Math.max(1, end - start));
    }
    // Normalize
    let max = 0;
    for (let i = 0; i < n; i++) max = Math.max(max, env[i]);
    if (max > 1e-6) {
      for (let i = 0; i < n; i++) env[i] /= max;
    }
    return env;
  } finally {
    await ctx.close().catch(() => {});
  }
}

/** Subtle mouth-region scale from RMS — lite stand-in until LivePortrait ONNX loads. */
export async function renderLiteTalkingFrames(
  image: Blob,
  envelope: Float32Array,
  size = 512,
): Promise<ImageBitmap[]> {
  const bmp = await createImageBitmap(image);
  const frames: ImageBitmap[] = [];
  for (let i = 0; i < envelope.length; i++) {
    const amp = envelope[i];
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext("2d")!;
    const scale = Math.max(size / bmp.width, size / bmp.height);
    const w = bmp.width * scale;
    const h = bmp.height * scale;
    const x = (size - w) / 2;
    const y = (size - h) / 2;
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, size, size);
    ctx.drawImage(bmp, x, y, w, h);

    // Lower-third mouth cue: darken/lighten oval by amplitude (preview only)
    const mouthY = size * 0.68;
    const mouthW = size * (0.18 + amp * 0.08);
    const mouthH = size * (0.04 + amp * 0.06);
    ctx.fillStyle = `rgba(0,0,0,${0.05 + amp * 0.25})`;
    ctx.beginPath();
    ctx.ellipse(size / 2, mouthY, mouthW, mouthH, 0, 0, Math.PI * 2);
    ctx.fill();

    // Mild head bob
    const bob = amp * 2;
    if (bob > 0.2) {
      const shift = canvas.transferToImageBitmap();
      const c2 = new OffscreenCanvas(size, size);
      const c2x = c2.getContext("2d")!;
      c2x.fillStyle = "#000";
      c2x.fillRect(0, 0, size, size);
      c2x.drawImage(shift, 0, bob);
      shift.close();
      frames.push(c2.transferToImageBitmap());
    } else {
      frames.push(canvas.transferToImageBitmap());
    }
  }
  bmp.close();
  return frames;
}
