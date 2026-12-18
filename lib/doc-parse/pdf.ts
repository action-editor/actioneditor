/**
 * Load pdf.js where it can actually read a file: a browser, Node or Workers.
 *
 * In a browser pdf.js runs its parser in a Web Worker loaded from a URL. A
 * server has no Web Workers, so pdf.js falls back to a "fake worker" in the
 * same thread, which it finds on `globalThis.pdfjsWorker` or else imports
 * from `workerSrc`. That import fails on servers (Node resolves the path
 * relative to the caller; Workers cannot import a module by URL at run time),
 * and pdf.js then reads no text at all. So on a server we import the worker
 * module ourselves, as a literal the bundler includes: the module sets
 * `globalThis.pdfjsWorker` when it loads.
 */

export type PdfJs = typeof import("pdfjs-dist");

let cached: Promise<PdfJs> | null = null;

function isServer(): boolean {
	return typeof window === "undefined" && typeof document === "undefined";
}

async function load(): Promise<PdfJs> {
	if (isServer()) {
		// The legacy build is the one pdf.js supports outside a browser.
		const pdfjs = (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as PdfJs;
		await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
		return pdfjs;
	}
	const pdfjs = await import("pdfjs-dist");
	try {
		pdfjs.GlobalWorkerOptions.workerSrc = new URL(
			"pdfjs-dist/build/pdf.worker.min.mjs",
			import.meta.url,
		).toString();
	} catch {
		/* pdf.js falls back to a fake worker */
	}
	return pdfjs;
}

export function loadPdfJs(): Promise<PdfJs> {
	if (!cached) {
		cached = load().catch((err) => {
			cached = null;
			throw err;
		});
	}
	return cached;
}

/** getDocument options that are safe on every side. */
export const PDF_SAFE_OPTIONS = {
	// Do not run embedded PDF JavaScript (GHSA-hq66-cqwq-w95j).
	enableScripting: false,
	// Workers forbid `new Function`; pdf.js has an interpreter fallback.
	isEvalSupported: false,
} as const;
