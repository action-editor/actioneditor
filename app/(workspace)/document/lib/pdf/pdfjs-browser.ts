/**
 * Browser-only pdf.js loader. Never import this in server code.
 *
 * CMaps, standard fonts, and WASM live under public/pdfjs-dist (copied from
 * node_modules by scripts/sync-pdfjs-assets.mjs on dev/build). Do not resolve
 * those directories via import.meta.url: they are directories, not files a
 * bundler can emit.
 */

import { assetUrl } from "@/lib/storage/asset-url";

export type PdfJsModule = typeof import("pdfjs-dist");

let cached: PdfJsModule | null = null;

// pdf.js fetches these, so with an asset origin set they come from there.
const PDFJS_PUBLIC = assetUrl("/pdfjs-dist");

export async function getPdfJs(): Promise<PdfJsModule> {
	if (cached) return cached;
	const pdfjs = await import("pdfjs-dist");
	try {
		pdfjs.GlobalWorkerOptions.workerSrc = new URL(
			"pdfjs-dist/build/pdf.worker.min.mjs",
			import.meta.url,
		).toString();
	} catch {
		/* fake-worker fallback inside pdfjs */
	}
	cached = pdfjs;
	return pdfjs;
}

/** Extra getDocument options so CID fonts / wasm codecs resolve in-browser. */
export function pdfjsDocumentParams(): {
	cMapUrl: string;
	cMapPacked: boolean;
	standardFontDataUrl: string;
	wasmUrl: string;
} {
	return {
		cMapUrl: `${PDFJS_PUBLIC}/cmaps/`,
		cMapPacked: true,
		standardFontDataUrl: `${PDFJS_PUBLIC}/standard_fonts/`,
		wasmUrl: `${PDFJS_PUBLIC}/wasm/`,
	};
}
