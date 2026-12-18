/**
 * install-fonts.mjs — Bake the editor's font catalog into the browser-editor image.
 *
 * The editor and the exporter draw text with `ctx.font = '700 48px "Inter"'`
 * and expect the family to exist. In a browser tab the preview fetches each
 * family from Google Fonts as a stylesheet (lib/fonts/web-fonts.ts). The
 * worker boxes render the same templates in headless Chrome, where nothing
 * put those stylesheets on the page, and a 4K test render on 2026-11-04 came
 * back with its karaoke captions in the system serif because "Inter" resolved
 * to nothing. This script downloads every family the editor offers as TTF
 * files and registers them with fontconfig, so a face the canvas names is a
 * real font on the box whether or not the page ever asked Google for it.
 *
 *   node scripts/install-fonts.mjs            # in the image build
 *   FONT_DIR=/tmp/fonts node scripts/install-fonts.mjs   # anywhere else
 *
 * GOOGLE_FONT_FAMILIES is the catalog in lib/font-categories.ts minus the
 * System set; test/web-fonts.test.ts holds the two in lockstep. Google serves
 * TTF to a legacy user agent (modern ones get woff2 split by unicode range);
 * a family that has no 700 weight answers 400 for that request and keeps its
 * regular face only, which is what the canvas synthesizes bold from anyway.
 */

import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Every Google family the editor offers (lib/font-categories.ts minus System). */
export const GOOGLE_FONT_FAMILIES = [
	// Popular
	"Inter",
	"Poppins",
	"Montserrat",
	"Roboto",
	"Open Sans",
	"Lato",
	"Outfit",
	"DM Sans",
	// Display & Headlines
	"Bebas Neue",
	"Anton",
	"Oswald",
	"Teko",
	"Staatliches",
	"Alfa Slab One",
	"Archivo Black",
	"Black Ops One",
	"Titan One",
	"Righteous",
	"Concert One",
	"Fredoka One",
	"Bungee",
	// Elegant & Serif
	"Playfair Display",
	"Cinzel",
	"Lora",
	"Merriweather",
	"DM Serif Display",
	"Abril Fatface",
	"Roboto Slab",
	"Zilla Slab",
	// Modern & Clean
	"Lexend",
	"Quicksand",
	"Nunito",
	"Rubik",
	"Work Sans",
	"Raleway",
	"Ubuntu",
	"Space Grotesk",
	"Comfortaa",
	// Handwritten & Script
	"Pacifico",
	"Lobster",
	"Dancing Script",
	"Great Vibes",
	"Caveat",
	"Sacramento",
	"Satisfy",
	"Yellowtail",
	"Rock Salt",
	"Permanent Marker",
	// Fun & Creative
	"Bangers",
	"Creepster",
	"Press Start 2P",
	// Monospace
	"Roboto Mono",
	"Space Mono",
];

/** Weights fetched per family: the canvas draws 400 and 700 (bold captions). */
export const FONT_WEIGHTS = [400, 700];

export const DEFAULT_FONT_DIR = "/usr/local/share/fonts/google";

/** A user agent Google Fonts answers with whole TTF files, one per face. */
const LEGACY_UA =
	"Mozilla/5.0 (Linux; U; Android 2.2; en-us; Nexus One Build/FRF91) AppleWebKit/533.1 (KHTML, like Gecko) Version/4.0 Mobile Safari/533.1";

/** The css2 request for one family at one weight (400 is the family's default face). */
export function fontCssUrl(family, weight) {
	const name = encodeURIComponent(family).replace(/%20/g, "+");
	const axis = weight && weight !== 400 ? `:wght@${weight}` : "";
	return `https://fonts.googleapis.com/css2?family=${name}${axis}`;
}

/** The faces in a Google Fonts stylesheet: family, weight, style and file URL. */
export function parseFontFaces(css) {
	const faces = [];
	const blocks = css.match(/@font-face\s*{[^}]*}/g) ?? [];
	for (const block of blocks) {
		const family = /font-family:\s*'([^']+)'/.exec(block)?.[1];
		const url = /url\((https:[^)]+\.(?:ttf|otf))\)/.exec(block)?.[1];
		if (!family || !url) continue;
		const weight = Number(/font-weight:\s*(\d+)/.exec(block)?.[1] ?? 400);
		const style = /font-style:\s*(\w+)/.exec(block)?.[1] ?? "normal";
		faces.push({ family, weight, style, url });
	}
	return faces;
}

export function fontFileName(family, weight, style, index) {
	const slug = family.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "");
	const suffix = index > 0 ? `-${index}` : "";
	return `${slug}-${weight}${style === "normal" ? "" : `-${style}`}${suffix}.ttf`;
}

async function fetchWithRetry(url, init, tries = 3) {
	let last;
	for (let i = 0; i < tries; i++) {
		try {
			const res = await fetch(url, init);
			if (res.ok) return res;
			// A family without that weight is a 400, not a transient failure.
			if (res.status === 400) return res;
			last = new Error(`${res.status} ${res.statusText} for ${url}`);
		} catch (err) {
			last = err;
		}
		await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
	}
	throw last;
}

/** Download every face of one family; returns the faces written. */
export async function installFamily(family, dir, weights = FONT_WEIGHTS) {
	const seen = new Set();
	const written = [];
	for (const weight of weights) {
		const res = await fetchWithRetry(fontCssUrl(family, weight), {
			headers: { "user-agent": LEGACY_UA },
		});
		if (res.status === 400) {
			if (weight === 400) throw new Error(`Google Fonts has no family "${family}"`);
			continue;
		}
		const faces = parseFontFaces(await res.text());
		if (weight === 400 && faces.length === 0) {
			throw new Error(`no TTF faces in the stylesheet for "${family}"`);
		}
		let index = 0;
		for (const face of faces) {
			if (seen.has(face.url)) continue;
			seen.add(face.url);
			const file = await fetchWithRetry(face.url);
			const bytes = new Uint8Array(await file.arrayBuffer());
			const name = fontFileName(family, face.weight, face.style, index++);
			await writeFile(join(dir, name), bytes);
			written.push({ ...face, file: name, bytes: bytes.byteLength });
		}
	}
	return written;
}

function has(binary) {
	try {
		execFileSync("which", [binary], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

/**
 * Families none of the downloaded files declares. `fcScanOutput` is
 * `fc-scan --format "%{family}\n"` over the directory: the family names
 * fontconfig will index, read from the files themselves, so the check works
 * wherever the script runs and not only in a directory fonts.conf lists.
 */
export function missingFromFcScan(fcScanOutput, families) {
	const known = new Set(
		fcScanOutput
			.split("\n")
			.flatMap((line) => line.split(","))
			.map((s) => s.trim().toLowerCase())
			.filter(Boolean),
	);
	return families.filter((f) => !known.has(f.toLowerCase()));
}

async function main() {
	const dir = process.env.FONT_DIR || DEFAULT_FONT_DIR;
	await mkdir(dir, { recursive: true });
	const failures = [];
	let files = 0;
	let bytes = 0;
	// A few at a time: Google rate-limits bursts, and the build has no hurry.
	const queue = [...GOOGLE_FONT_FAMILIES];
	const workers = Array.from({ length: 4 }, async () => {
		for (;;) {
			const family = queue.shift();
			if (!family) return;
			try {
				const faces = await installFamily(family, dir);
				files += faces.length;
				bytes += faces.reduce((n, f) => n + f.bytes, 0);
				console.log(
					`[fonts] ${family}: ${faces.map((f) => `${f.weight}${f.style === "normal" ? "" : "i"}`).join(", ")}`,
				);
			} catch (err) {
				failures.push(`${family}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
	});
	await Promise.all(workers);
	console.log(`[fonts] ${files} files, ${(bytes / 1048576).toFixed(1)} MB in ${dir}`);

	if (has("fc-scan")) {
		// The names fontconfig will index, read from the files themselves.
		const scanned = execFileSync("fc-scan", ["--format", "%{family}\n", dir], {
			encoding: "utf8",
		});
		const missing = missingFromFcScan(scanned, GOOGLE_FONT_FAMILIES);
		for (const family of missing) failures.push(`${family}: no downloaded file declares it`);
	} else {
		console.warn("[fonts] fc-scan not found; family names not verified");
	}
	if (has("fc-cache")) {
		execFileSync("fc-cache", ["-f", dir], { stdio: "inherit" });
	} else {
		console.warn("[fonts] fc-cache not found; files downloaded but not registered");
	}

	if (failures.length > 0) {
		console.error(`[fonts] ${failures.length} families failed:\n  ${failures.join("\n  ")}`);
		process.exit(1);
	}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	main().catch((err) => {
		console.error("[fonts] failed:", err);
		process.exit(1);
	});
}
