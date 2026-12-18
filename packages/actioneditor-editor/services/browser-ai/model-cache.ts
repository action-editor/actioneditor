/**
 * Cache Storage helper for chunked / whole ONNX model downloads.
 * Uses per-track cache names so A/B/C do not collide.
 */

const CACHE_PREFIX = "openreel-browser-ai-v1";

export type ModelCacheProgress = {
  bytesDownloaded: number;
  totalBytesExpected: number | null;
  pct: number | null;
  message: string;
};

export async function probeModelUrl(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { method: "HEAD" });
    if (res.ok) return true;
    // Some CDNs disallow HEAD — try ranged GET
    const g = await fetch(url, { headers: { Range: "bytes=0-0" } });
    return g.ok || g.status === 206;
  } catch {
    return false;
  }
}

export async function probeAllModels(
  baseUrl: string,
  filenames: string[],
): Promise<{ ok: boolean; found: string[]; missing: string[] }> {
  const base = baseUrl.replace(/\/$/, "");
  const found: string[] = [];
  const missing: string[] = [];
  await Promise.all(
    filenames.map(async (name) => {
      const ok = await probeModelUrl(`${base}/${name}`);
      if (ok) found.push(name);
      else missing.push(name);
    }),
  );
  return { ok: missing.length === 0, found, missing };
}

/**
 * Ensure a model file is in Cache Storage; return a blob: or same-origin URL
 * suitable for ORT InferenceSession.create.
 */
export async function ensureCachedModel(
  track: "talking-portrait",
  absoluteUrl: string,
  onProgress?: (p: ModelCacheProgress) => void,
): Promise<string> {
  if (typeof caches === "undefined") {
    return absoluteUrl;
  }
  const cacheName = `${CACHE_PREFIX}-${track}`;
  const cache = await caches.open(cacheName);
  const hit = await cache.match(absoluteUrl);
  if (hit) {
    onProgress?.({
      bytesDownloaded: 0,
      totalBytesExpected: null,
      pct: 100,
      message: "Cached",
    });
    const blob = await hit.blob();
    return URL.createObjectURL(blob);
  }

  onProgress?.({
    bytesDownloaded: 0,
    totalBytesExpected: null,
    pct: 0,
    message: "Downloading…",
  });

  const res = await fetch(absoluteUrl);
  if (!res.ok) {
    throw new Error(`Failed to download model (${res.status}): ${absoluteUrl}`);
  }
  const total = Number(res.headers.get("content-length") || 0) || null;
  const reader = res.body?.getReader();
  if (!reader) {
    const blob = await res.blob();
    await cache.put(absoluteUrl, new Response(blob));
    return URL.createObjectURL(blob);
  }

  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      received += value.length;
      onProgress?.({
        bytesDownloaded: received,
        totalBytesExpected: total,
        pct: total ? Math.min(99, Math.round((received / total) * 100)) : null,
        message: "Downloading…",
      });
    }
  }
  const blob = new Blob(chunks as BlobPart[]);
  await cache.put(absoluteUrl, new Response(blob));
  onProgress?.({
    bytesDownloaded: received,
    totalBytesExpected: total ?? received,
    pct: 100,
    message: "Downloaded",
  });
  return URL.createObjectURL(blob);
}

export async function purgeTrackCache(track: "talking-portrait"): Promise<void> {
  if (typeof caches === "undefined") return;
  await caches.delete(`${CACHE_PREFIX}-${track}`);
}

/** Load optional manifest.json from model base (revision + SHA pins). */
export async function loadModelManifest(
  baseUrl: string,
): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/manifest.json`);
    if (!res.ok) return null;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}
