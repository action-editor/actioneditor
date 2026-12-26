/**
 * export-worker-aac.ts — The background export for a browser with no AAC encoder
 * of its own (Chrome on Linux, Firefox): the same worker with the app's encoder
 * registered. A worker is built as one file with all it may load inside, and
 * the encoder is a megabyte that every other browser would download for nothing.
 */
import { registerAacEncoder } from "@mediabunny/aac-encoder";
import "./export-worker";

registerAacEncoder();
