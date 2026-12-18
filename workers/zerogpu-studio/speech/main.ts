/**
 * The studio's speech helper: one long-lived Node process (app.py `NodeSpeech`) that answers JSON lines on stdin,
 * one JSON line on stdout per request, so the Space uses the editor's own code instead of a Python copy:
 *
 *   {"op": "phonemes", "text", "voice"}           → {"lang", "chunks": [Kokoro phonemes, at most 500 tokens each]}
 *   {"op": "route", "source", "target", "text"}   → {"steps": [{variant, kind, prefix?, srcLang?, tgtLang?}], "chunks": [{text, gap}]}
 *   {"op": "join", "chunks", "translated"}        → {"text"}
 *
 * Pronunciation is lib/speech-g2p (no eSpeak, the same rules as the editor's speech worker); translation routes and
 * the one-sentence-at-a-time cutting are lib/browser-ai/translate-models (the models run in translate_worker.py).
 * Data files (misaki lexicons, HeadTTS dictionary, kuromoji dictionary) are downloaded on first use from the URLs in
 * speech-data.json and checked by SHA-256; SPEECH_DATA_DIR points at a folder that already has them (tests).
 * Bundled to ../speech.mjs by build.mjs.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { gunzipSync } from "node:zlib";
import { planTranslation, splitForTranslation, joinTranslated, translationRoute, type TranslateChunk } from "../../../lib/browser-ai/translate-models";
import { createPhonemizer, voiceLanguage, type G2PIo } from "../../../lib/speech-g2p/index";

type DataFile = { url: string; sha256: string };

let manifest: Record<string, DataFile> | null = null;
function dataFile(rel: string): DataFile {
	// speech-data.json sits beside the bundle, which runs as `node speech.mjs`.
	manifest ??= JSON.parse(readFileSync(path.join(path.dirname(path.resolve(process.argv[1] ?? ".")), "speech-data.json"), "utf8")) as Record<string, DataFile>;
	const f = manifest[rel];
	if (!f) throw new Error(`speech-data.json has no ${rel}`);
	return f;
}

const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

/** A data file's bytes: from SPEECH_DATA_DIR, else the cache, else downloaded (and checked) into the cache. */
async function bytes(rel: string): Promise<Buffer> {
	const local = process.env.SPEECH_DATA_DIR;
	if (local) return readFileSync(path.join(local, rel));
	const { url, sha256: want } = dataFile(rel);
	const cache = process.env.SPEECH_CACHE_DIR || path.join(os.homedir(), ".cache", "action-editor-speech");
	const dest = path.join(cache, rel);
	if (existsSync(dest)) {
		const buf = readFileSync(dest);
		if (sha256(buf) === want) return buf;
	}
	const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
	if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
	const buf = Buffer.from(await res.arrayBuffer());
	const got = sha256(buf);
	if (got !== want) throw new Error(`${rel}: SHA-256 ${got}, expected ${want}`);
	mkdirSync(path.dirname(dest), { recursive: true });
	writeFileSync(dest, buf);
	return buf;
}

const io: G2PIo = {
	text: async (rel) => (await bytes(rel)).toString("utf8"),
	gzipBytes: async (rel) => {
		const raw = await bytes(rel);
		const out = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw;
		return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer;
	},
};
const phonemizer = createPhonemizer(io);

/** Kokoro reads at most 510 tokens; leave room for the two pad tokens. A phoneme is one token. */
const MAX_TOKENS = 500;
const tokens = (s: string) => [...s].length;

/**
 * Phonemes in pieces Kokoro reads whole: sentences packed together up to MAX_TOKENS, a longer sentence split at
 * commas, then spaces. The same packing as the editor's speech engine (public/cfs-web/kokoro-engine.js `chunks`).
 */
export function phonemeChunks(phonemes: string): string[] {
	const units: string[] = [];
	const SPLIT = [/(?<=[,;:—])\s+/, /\s+/];
	const explode = (piece: string, level: number) => {
		if (tokens(piece) <= MAX_TOKENS) {
			units.push(piece);
			return;
		}
		const re = SPLIT[level];
		if (!re) {
			const chars = [...piece];
			for (let i = 0; i < chars.length; i += MAX_TOKENS) units.push(chars.slice(i, i + MAX_TOKENS).join(""));
			return;
		}
		const parts = piece.split(re).filter(Boolean);
		if (parts.length < 2) explode(piece, level + 1);
		else for (const part of parts) explode(part, level + 1);
	};
	for (const sentence of phonemes.match(/[^.!?…]+[.!?…]+["”»)]*|[^.!?…]+$/g) || [phonemes]) {
		if (sentence.trim()) explode(sentence.trim(), 0);
	}
	const out: string[] = [];
	let cur = "";
	for (const u of units) {
		const next = cur ? `${cur} ${u}` : u;
		if (cur && tokens(next) > MAX_TOKENS) {
			out.push(cur);
			cur = u;
		} else cur = next;
	}
	if (cur) out.push(cur);
	return out;
}

type Request =
	| { op: "phonemes"; text: string; voice: string }
	| { op: "route"; source: string; target: string; text: string }
	| { op: "join"; chunks: TranslateChunk[]; translated: string[] };

export async function handle(req: Request): Promise<Record<string, unknown>> {
	if (req.op === "phonemes") {
		const lang = voiceLanguage(req.voice);
		if (!lang) throw new Error(`No pronunciation rules for the voice ${req.voice}`);
		const text = String(req.text || "").trim();
		await phonemizer.prepare(lang, text);
		return { lang, chunks: phonemeChunks(await phonemizer.phonemize(text, lang)) };
	}
	if (req.op === "route") {
		const route = translationRoute(req.source, req.target);
		if (!route) return { steps: [], chunks: [] };
		const steps = route.map((s) => {
			const plan = planTranslation(s.source, s.target);
			if (!plan) throw new Error(`No model for ${s.source} → ${s.target}`);
			const { variant, kind, prefix, srcLang, tgtLang } = plan;
			return { variant, kind, prefix, srcLang, tgtLang };
		});
		return { steps, chunks: splitForTranslation(String(req.text || "")) };
	}
	if (req.op === "join") return { text: joinTranslated(req.chunks, req.translated) };
	throw new Error(`Unknown op ${(req as { op?: string }).op}`);
}

function serve() {
	const lines = createInterface({ input: process.stdin });
	let queue = Promise.resolve();
	lines.on("line", (line) => {
		queue = queue.then(async () => {
			let out: Record<string, unknown>;
			try {
				out = await handle(JSON.parse(line) as Request);
			} catch (err) {
				out = { error: err instanceof Error ? err.message : String(err) };
			}
			// "@@ " marks the answer, so a stray log line on stdout is never read as one.
			process.stdout.write(`@@ ${JSON.stringify(out)}\n`);
		});
	});
}

if (path.basename(process.argv[1] ?? "") === "speech.mjs") serve();
