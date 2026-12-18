/**
 * pdf.js ships no types for its worker module. lib/doc-parse/pdf.ts imports it
 * on servers only for its side effect (it sets globalThis.pdfjsWorker).
 */
declare module "pdfjs-dist/legacy/build/pdf.worker.mjs" {
	export const WorkerMessageHandler: unknown;
}
