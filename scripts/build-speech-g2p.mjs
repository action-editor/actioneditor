/**
 * Builds the browser text → phoneme converter for Kokoro speech
 * (lib/speech-g2p) and its data into public/generated/speech-g2p/:
 *
 *   speech-g2p.js           the bundle (pinyin-pro, kuromoji, HeadTTS en-us)
 *   misaki/{us,gb}_{gold,silver}.json   misaki's English lexicons (Apache-2.0),
 *                           pinned to a commit and checked by SHA-256
 *   headtts/en-us.txt       HeadTTS's CMUdict-derived dictionary (BSD notice inside)
 *   kuromoji/*.dat.gz       kuromoji's IPADIC dictionary
 *
 * This replaces kokoro-js's phonemizer, which is eSpeak NG (GPL-3.0) compiled
 * to wasm. Run by `pnpm dev` and `pnpm build`; idempotent, and the lexicons
 * are only downloaded when missing or changed.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "public/generated/speech-g2p");

export const MISAKI_COMMIT = "fba1236595f2d2bf21d414ba6e57d25256afada3";
const MISAKI_FILES = {
	"us_gold.json": "dc414872a49a28ae6c141463d502fd945f3b2fde040484fdc47d00cc4612686f",
	"us_silver.json": "de8f67be911bb6c659187b4a65fd966b6a30e56350e0f790d763210b053ac475",
	"gb_gold.json": "29e62f4b60261c88f7f3c2c7811ca3825978948090b72d2b27d565b729282f71",
	"gb_silver.json": "48131e2d92ccc41655f4543e87e0f938e71463eb5a54be7f0693bb712ebb6bce",
};

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

async function fetchMisaki() {
	const dir = path.join(OUT, "misaki");
	mkdirSync(dir, { recursive: true });
	for (const [file, want] of Object.entries(MISAKI_FILES)) {
		const dest = path.join(dir, file);
		if (existsSync(dest) && sha256(readFileSync(dest)) === want) continue;
		const url = `https://cdn.jsdelivr.net/gh/hexgrad/misaki@${MISAKI_COMMIT}/misaki/data/${file}`;
		const res = await fetch(url);
		if (!res.ok) throw new Error(`[speech-g2p] ${url}: HTTP ${res.status}`);
		const buf = Buffer.from(await res.arrayBuffer());
		const got = sha256(buf);
		if (got !== want) throw new Error(`[speech-g2p] ${file}: SHA-256 ${got}, expected ${want}`);
		writeFileSync(dest, buf);
		console.log(`[speech-g2p] fetched misaki ${file}`);
	}
}

function copyDictionaries() {
	const kuromojiSrc = path.join(ROOT, "node_modules/kuromoji/dict");
	const kuromojiOut = path.join(OUT, "kuromoji");
	mkdirSync(kuromojiOut, { recursive: true });
	for (const f of readdirSync(kuromojiSrc)) if (f.endsWith(".dat.gz")) copyFileSync(path.join(kuromojiSrc, f), path.join(kuromojiOut, f));
	mkdirSync(path.join(OUT, "headtts"), { recursive: true });
	copyFileSync(path.join(ROOT, "node_modules/@met4citizen/headtts/dictionaries/en-us.txt"), path.join(OUT, "headtts/en-us.txt"));
}

async function bundle() {
	await build({
		entryPoints: [path.join(ROOT, "lib/speech-g2p/browser.ts")],
		outfile: path.join(OUT, "speech-g2p.js"),
		bundle: true,
		format: "esm",
		platform: "browser",
		target: "es2022",
		minify: true,
		legalComments: "eof",
		// HeadTTS's dictionary loader imports node:fs lazily; the browser never calls it.
		external: ["node:*"],
		logLevel: "warning",
	});
}

await Promise.all([fetchMisaki(), bundle()]);
copyDictionaries();
console.log(`[speech-g2p] wrote ${path.relative(ROOT, OUT)}`);
