import { assetOrigin } from "../utils/asset-origin";

/**
 * decode-worker.ts — the frame-decode worker's protocol and its source.
 *
 * The worker body is the `decodeWorkerCode` string, which is turned into a Blob
 * URL by {@link createDecodeWorkerUrl} and passed to `new Worker` in
 * parallel-frame-decoder.ts. That is the only way this worker is ever started.
 *
 * So nothing in this module may run at import time, and in particular nothing
 * may touch `self`. This file used to also carry a TypeScript copy of the same
 * decoder wired up as a worker entry (`self.onmessage = …` at module scope).
 * Nothing bundled it as an entry, so that copy never ran — but because
 * `video/index.ts` re-exports this module through the package barrel, every
 * server render that imported `@actioneditor/core` evaluated it and threw
 * `ReferenceError: self is not defined`, which returned a 500 for `/worker` and
 * the editor page. Keep the protocol and the source string here; keep the
 * runtime in the string.
 */

export interface DecodeRequest {
  type: "decode";
  requestId: string;
  clipId: string;
  blob: Blob;
  time: number;
  width: number;
  height: number;
}

export interface DecodeResponse {
  type: "decoded";
  requestId: string;
  clipId: string;
  bitmap: ImageBitmap | null;
  time: number;
  error?: string;
}

export interface InitRequest {
  type: "init";
}

export interface InitResponse {
  type: "ready";
  workerId: number;
  mediabunnyAvailable?: boolean;
}

export type WorkerRequest = DecodeRequest | InitRequest;
export type WorkerResponse = DecodeResponse | InitResponse;

export const decodeWorkerCode = `
const resourceCache = new Map();
let workerId = 0;
let mediabunnyModule = null;
let mediabunnyAvailable = false;

async function loadMediaBunny() {
 if (mediabunnyModule) {
 return mediabunnyModule;
 }
 try {
 // This worker is started from a Blob URL, where a bare "mediabunny" has
 // nothing to resolve against. The app serves the installed build at its
 // own address (scripts/sync-pdfjs-assets.mjs copies it into public/), and
 // a Blob worker's origin is the page's.
 mediabunnyModule = await import((MEDIABUNNY_ASSET_ORIGIN || self.location.origin) + "/lib/mediabunny/mediabunny.min.mjs?v=" + MEDIABUNNY_ASSET_VERSION);
 mediabunnyAvailable = true;
 return mediabunnyModule;
 } catch (error) {
 try {
 // An app that was built without that copy: the public build of the library.
 mediabunnyModule = await import("https://esm.sh/mediabunny@1.25.3");
 mediabunnyAvailable = true;
 return mediabunnyModule;
 } catch (cdnError) {
 mediabunnyAvailable = false;
 return null;
 }
 }
}

async function getOrCreateResources(clipId, blob, width, height) {
 if (!mediabunnyAvailable || !mediabunnyModule) {
 return null;
 }

 const cached = resourceCache.get(clipId);
 if (cached) {
 return cached;
 }

 try {
 const { Input, ALL_FORMATS, BlobSource, CanvasSink } = mediabunnyModule;

 const input = new Input({
 source: new BlobSource(blob),
 formats: ALL_FORMATS,
 });

 const videoTrack = await input.getPrimaryVideoTrack();
 if (!videoTrack) {
 return null;
 }

 const sink = new CanvasSink(videoTrack, {
 width,
 height,
 fit: "contain",
 });

 const resource = {
 input,
 sink,
 videoTrack,
 blobUrl: URL.createObjectURL(blob),
 };

 resourceCache.set(clipId, resource);
 return resource;
 } catch (error) {
 return null;
 }
}

async function decodeFrame(request) {
 const { requestId, clipId, blob, time, width, height } = request;

 if (!mediabunnyAvailable) {
 return {
 type: "decoded",
 requestId,
 clipId,
 bitmap: null,
 time,
 error: "MediaBunny not available in worker",
 };
 }

 try {
 const resources = await getOrCreateResources(clipId, blob, width, height);
 if (!resources) {
 return {
 type: "decoded",
 requestId,
 clipId,
 bitmap: null,
 time,
 error: "Failed to create decode resources",
 };
 }

 const frameResult = await resources.sink.getCanvas(time);
 if (!frameResult?.canvas) {
 return {
 type: "decoded",
 requestId,
 clipId,
 bitmap: null,
 time,
 error: "No frame at requested time",
 };
 }

 const bitmap = await createImageBitmap(frameResult.canvas);

 return {
 type: "decoded",
 requestId,
 clipId,
 bitmap,
 time,
 };
 } catch (error) {
 return {
 type: "decoded",
 requestId,
 clipId,
 bitmap: null,
 time,
 error: error instanceof Error ? error.message : "Unknown decode error",
 };
 }
}

self.onmessage = async (event) => {
 const request = event.data;

 switch (request.type) {
 case "init":
 workerId = Math.floor(Math.random() * 10000);
 await loadMediaBunny();
 self.postMessage({ type: "ready", workerId, mediabunnyAvailable });
 break;

 case "decode":
 const response = await decodeFrame(request);
 if (response.bitmap) {
 self.postMessage(response, [response.bitmap]);
 } else {
 self.postMessage(response);
 }
 break;
 }
};
`;

export function createDecodeWorkerBlob(): Blob {
  // The build's asset token keeps a browser from decoding with a cached copy
  // of an older library after a deploy.
  const version = JSON.stringify(
    (typeof process !== "undefined" && process.env.PUBLIC_ASSET_VERSION) || "",
  );
  // "" = the page's own origin; otherwise where the heavy public/ files are.
  const origin = JSON.stringify(assetOrigin());
  return new Blob([`const MEDIABUNNY_ASSET_VERSION = ${version};\nconst MEDIABUNNY_ASSET_ORIGIN = ${origin};\n`, decodeWorkerCode], {
    type: "application/javascript",
  });
}

export function createDecodeWorkerUrl(): string {
  const blob = createDecodeWorkerBlob();
  return URL.createObjectURL(blob);
}
