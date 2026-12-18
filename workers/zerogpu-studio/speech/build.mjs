#!/usr/bin/env node
/**
 * Bundles the studio's speech helper (main.ts with lib/speech-g2p and lib/browser-ai/translate-models) into
 * workers/zerogpu-studio/speech.mjs, and writes speech-data.json beside it: where the Space downloads each
 * pronunciation data file from, and its SHA-256. Both are generated (gitignored); upload them with app.py.
 *
 *   node scripts/build-speech-g2p.mjs            # once, for public/generated/speech-g2p (pnpm dev runs it)
 *   node workers/zerogpu-studio/speech/build.mjs
 *
 * The hashes come from the files the editor itself serves (public/generated/speech-g2p), and every URL is fetched
 * here and checked against them, so the Space gets the same bytes.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const studio = path.resolve(here, "..");
const data = path.join(root, "public/generated/speech-g2p");

const misakiCommit = /MISAKI_COMMIT = "([0-9a-f]{40})"/.exec(readFileSync(path.join(root, "scripts/build-speech-g2p.mjs"), "utf8"))?.[1];
if (!misakiCommit) throw new Error("MISAKI_COMMIT not found in scripts/build-speech-g2p.mjs");
const version = (pkg) => JSON.parse(readFileSync(path.join(root, "node_modules", pkg, "package.json"), "utf8")).version;
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

const urls = {};
for (const f of readdirSync(path.join(data, "misaki"))) urls[`misaki/${f}`] = `https://cdn.jsdelivr.net/gh/hexgrad/misaki@${misakiCommit}/misaki/data/${f}`;
urls["headtts/en-us.txt"] = `https://cdn.jsdelivr.net/npm/@met4citizen/headtts@${version("@met4citizen/headtts")}/dictionaries/en-us.txt`;
for (const f of readdirSync(path.join(data, "kuromoji"))) urls[`kuromoji/${f}`] = `https://cdn.jsdelivr.net/npm/kuromoji@${version("kuromoji")}/dict/${f}`;

const manifest = {};
await Promise.all(
	Object.entries(urls).map(async ([rel, url]) => {
		const want = sha256(readFileSync(path.join(data, rel)));
		const res = await fetch(url);
		if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
		const got = sha256(Buffer.from(await res.arrayBuffer()));
		if (got !== want) throw new Error(`${url}: SHA-256 ${got}, the editor's copy is ${want}`);
		manifest[rel] = { url, sha256: want };
	}),
);
const sorted = Object.fromEntries(Object.keys(manifest).sort().map((k) => [k, manifest[k]]));
writeFileSync(path.join(studio, "speech-data.json"), `${JSON.stringify(sorted, null, 1)}\n`);

const outfile = path.join(studio, "speech.mjs");
await build({
	entryPoints: [path.join(here, "main.ts")],
	outfile,
	bundle: true,
	platform: "node",
	// The Space runs the Node that Gradio's server-side rendering uses; 18 is the oldest this allows.
	target: "node18",
	format: "esm",
	banner: { js: 'import { createRequire as __createRequire } from "node:module";\nconst require = __createRequire(import.meta.url);' },
	legalComments: "eof",
	logLevel: "warning",
});
console.log(`speech: ${outfile} (${Math.round(statSync(outfile).size / 1024)} KB), ${Object.keys(sorted).length} data files`);
