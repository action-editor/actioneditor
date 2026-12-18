/**
 * video-template/pdf-rag.ts — Lightweight client-side TF-IDF retrieval.
 *
 * Ported from grog3Pro.py (`build_pdf_index` / `_build_reference_snippet`):
 * chunk the document into overlapping windows, build a TF-IDF matrix, and for
 * each slide retrieve the most relevant chunks by cosine similarity. Pure TS —
 * no server, no heavy deps. Used to ground per-slide copy in an uploaded PDF.
 */

import { loadPdfJs, PDF_SAFE_OPTIONS } from "@/lib/doc-parse/pdf";

const CHUNK_SIZE = 550;
const OVERLAP = 120;
const MIN_CHUNK = 50;

const STOP_WORDS = new Set([
	"the", "a", "an", "and", "or", "but", "of", "to", "in", "on", "for", "with",
	"is", "are", "was", "were", "be", "been", "being", "as", "at", "by", "it",
	"this", "that", "these", "those", "from", "into", "than", "then", "so", "if",
]);

function tokenize(text: string): string[] {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9\s]/g, " ")
		.split(/\s+/)
		.filter((t) => t.length > 2 && !STOP_WORDS.has(t));
}

interface ChunkVector {
	chunk: string;
	/** L2-normalized tf-idf weights keyed by term. */
	weights: Map<string, number>;
}

export class PdfRagIndex {
	private chunks: ChunkVector[] = [];
	private idf = new Map<string, number>();

	get size(): number {
		return this.chunks.length;
	}

	/** Build the index from raw document text. Safe to call with empty text. */
	build(text: string): void {
		this.chunks = [];
		this.idf.clear();
		const plain = (text || "").replace(/\s+/g, " ").trim();
		if (!plain) return;

		// 1. Overlapping chunks.
		const rawChunks: string[] = [];
		let start = 0;
		while (start < plain.length) {
			const end = Math.min(start + CHUNK_SIZE, plain.length);
			const chunk = plain.slice(start, end).trim();
			if (chunk.length > MIN_CHUNK) rawChunks.push(chunk);
			if (end >= plain.length) break;
			start = end - OVERLAP;
		}
		if (rawChunks.length === 0) return;

		// 2. Document frequencies → idf.
		const df = new Map<string, number>();
		const perChunkTf: Array<Map<string, number>> = [];
		for (const chunk of rawChunks) {
			const tokens = tokenize(chunk);
			const tf = new Map<string, number>();
			for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
			perChunkTf.push(tf);
			for (const term of tf.keys()) df.set(term, (df.get(term) ?? 0) + 1);
		}
		const n = rawChunks.length;
		for (const [term, freq] of df) {
			this.idf.set(term, Math.log((1 + n) / (1 + freq)) + 1);
		}

		// 3. Per-chunk normalized tf-idf vectors.
		for (let i = 0; i < rawChunks.length; i++) {
			const tf = perChunkTf[i];
			const weights = new Map<string, number>();
			let norm = 0;
			for (const [term, count] of tf) {
				const w = count * (this.idf.get(term) ?? 0);
				weights.set(term, w);
				norm += w * w;
			}
			norm = Math.sqrt(norm) || 1;
			for (const [term, w] of weights) weights.set(term, w / norm);
			this.chunks.push({ chunk: rawChunks[i], weights });
		}
	}

	/**
	 * Return the most relevant chunks for a slide query, concatenated up to
	 * maxRefChars. Falls back to the first few chunks when nothing matches.
	 */
	retrieve(query: string, maxRefChars = 1400): string {
		if (this.chunks.length === 0) return "";

		const tokens = tokenize(query);
		const qTf = new Map<string, number>();
		for (const t of tokens) qTf.set(t, (qTf.get(t) ?? 0) + 1);
		let qNorm = 0;
		const qWeights = new Map<string, number>();
		for (const [term, count] of qTf) {
			const w = count * (this.idf.get(term) ?? 0);
			qWeights.set(term, w);
			qNorm += w * w;
		}
		qNorm = Math.sqrt(qNorm) || 1;

		const scored = this.chunks.map((cv) => {
			let dot = 0;
			for (const [term, qw] of qWeights) {
				const cw = cv.weights.get(term);
				if (cw) dot += (qw / qNorm) * cw;
			}
			return { chunk: cv.chunk, score: dot };
		});
		scored.sort((a, b) => b.score - a.score);

		const selected: string[] = [];
		let total = 0;
		for (const { chunk, score } of scored) {
			if (score <= 0) break;
			selected.push(chunk);
			total += chunk.length;
			if (total >= maxRefChars) break;
		}

		if (selected.length === 0) {
			return this.chunks.slice(0, 3).map((c) => c.chunk).join(" ").slice(0, maxRefChars);
		}
		return selected.join(" ").slice(0, maxRefChars);
	}
}

/**
 * Extract text from a PDF blob with pdfjs-dist, in a browser or on a server
 * (Node, Workers: see lib/doc-parse/pdf.ts). Returns "" on failure so callers
 * can degrade gracefully (no RAG grounding).
 */
export async function extractPdfText(blob: Blob, maxChars = 40000): Promise<string> {
	try {
		const pdfjs = await loadPdfJs();

		const data = new Uint8Array(await blob.arrayBuffer());
		const doc = await pdfjs.getDocument({
			data,
			...PDF_SAFE_OPTIONS,
		} as Parameters<typeof pdfjs.getDocument>[0]).promise;
		const parts: string[] = [];
		let total = 0;
		for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
			const page = await doc.getPage(pageNum);
			const content = await page.getTextContent();
			const text = content.items
				.map((it) => (typeof (it as { str?: string }).str === "string" ? (it as { str: string }).str : ""))
				.join(" ");
			if (text.trim()) {
				parts.push(text);
				total += text.length;
			}
			if (total >= maxChars) break;
		}
		return parts.join("\n").slice(0, maxChars);
	} catch (err) {
		console.warn("[video-template] PDF text extraction failed:", err);
		return "";
	}
}
