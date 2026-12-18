/**
 * JoyVASA + LivePortrait neural path entry (main-thread probe / legacy).
 * Full inference runs in talking-portrait.worker.ts (Asyncify ORT).
 */

import { resolvePackKind } from "./model-pack";

export interface TalkingPortraitSessions {
  loaded: boolean;
  names: string[];
  pack: "timeline-studio" | "simplified" | "none";
}

export async function probeTalkingPortraitModels(
  modelBaseUrl: string,
): Promise<TalkingPortraitSessions> {
  const pack = await resolvePackKind(modelBaseUrl);
  return {
    loaded: pack !== "none",
    names: pack === "none" ? [] : [pack],
    pack,
  };
}

/**
 * @deprecated Prefer talking-portrait.worker via client. Kept for probe-only callers.
 */
export async function runJoyVasaLivePortrait(_args: {
  image: Blob;
  audio: Blob;
  modelBaseUrl: string;
  onProgress?: (msg: string, pct: number) => void;
}): Promise<ImageBitmap[] | null> {
  const probe = await probeTalkingPortraitModels(_args.modelBaseUrl);
  if (!probe.loaded) {
    _args.onProgress?.(
      `Neural models incomplete; using lite preview`,
      30,
    );
    return null;
  }
  // Inference is worker-only (Asyncify ORT). Signal client to use worker path.
  _args.onProgress?.("Neural pack present — use talking-portrait worker", 35);
  return null;
}
