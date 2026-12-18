#!/usr/bin/env node
/**
 * Downloads every font family the editor offers into desktop/resources/fonts,
 * so the desktop app draws text in the right face with no network. The list
 * and the download are the worker image's own (workers/ai-image-video/scripts/install-fonts.mjs,
 * read only here): the same families, the same weights, the same file names.
 *
 *   node scripts/desktop/fetch-fonts.mjs            download what is missing
 *   node scripts/desktop/fetch-fonts.mjs --verify   fail unless every family has its regular face and its license
 *
 * The app answers the editor's Google Fonts requests from these files
 * (lib/desktop/model-mirror-map.ts fontStylesheet).
 *
 * Each family's license ships beside it, in fonts/licenses/<Family>.txt: its
 * copyright line and the full text of the SIL Open Font License 1.1, Apache
 * 2.0 or the Ubuntu Font Licence, from the Google Fonts repository. The fonts
 * are not under the app's MIT license; these licenses let them be bundled
 * with it (third-party/assets.json, google-fonts).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FONT_WEIGHTS, GOOGLE_FONT_FAMILIES, installFamily } from "../../workers/ai-image-video/scripts/install-fonts.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DIR = path.join(ROOT, "desktop/resources/fonts");
const verifyOnly = process.argv.includes("--verify");

/** The regular face's file, by the worker script's naming. */
function regularFile(family) {
	const slug = family.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "");
	return path.join(DIR, `${slug}-400.ttf`);
}

const LICENSE_DIR = path.join(DIR, "licenses");

/** A family's license file, named like its fonts. */
function licenseFile(family) {
	const slug = family.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "");
	return path.join(LICENSE_DIR, `${slug}.txt`);
}

// Where the Google Fonts repository keeps a family's license, by license.
const GOOGLE_FONTS_RAW = "https://raw.githubusercontent.com/google/fonts";
const LICENSE_PATHS = [
	["ofl", "OFL.txt"],
	["apache", "LICENSE.txt"],
	["ufl", "UFL.txt"],
];
// Families Google Fonts has since delisted: the last commit that had them.
const DELISTED_AT = {
	"Fredoka One": "be2838a23fd2918408e22b25c54135da76525ff6",
};

/** Download one family's license text from the Google Fonts repository. */
async function fetchLicense(family) {
	const dir = family.toLowerCase().replace(/[^a-z0-9]/g, "");
	const ref = DELISTED_AT[family] ?? "main";
	for (const [kind, file] of LICENSE_PATHS) {
		const res = await fetch(`${GOOGLE_FONTS_RAW}/${ref}/${kind}/${dir}/${file}`);
		if (res.ok) return res.text();
		if (res.status !== 404) throw new Error(`license download failed (${res.status})`);
	}
	throw new Error(`no license file in google/fonts ${ref} for ${dir}`);
}

fs.mkdirSync(DIR, { recursive: true });
fs.mkdirSync(LICENSE_DIR, { recursive: true });
const missing = GOOGLE_FONT_FAMILIES.filter((family) => !fs.existsSync(regularFile(family)));
const missingLicenses = GOOGLE_FONT_FAMILIES.filter((family) => !fs.existsSync(licenseFile(family)));

if (verifyOnly) {
	if (missing.length) {
		console.error(`[desktop:fonts] ${missing.length} families have no file: ${missing.join(", ")}`);
	}
	if (missingLicenses.length) {
		console.error(`[desktop:fonts] ${missingLicenses.length} families have no license: ${missingLicenses.join(", ")}`);
	}
	if (missing.length || missingLicenses.length) process.exit(1);
	console.log(`[desktop:fonts] all ${GOOGLE_FONT_FAMILIES.length} families and their licenses present in ${path.relative(ROOT, DIR)}`);
	process.exit(0);
}

const failures = [];
let files = 0;
let bytes = 0;
// A few at a time: Google rate-limits bursts.
const queue = [...missing];
await Promise.all(
	Array.from({ length: 4 }, async () => {
		for (;;) {
			const family = queue.shift();
			if (!family) return;
			try {
				const faces = await installFamily(family, DIR, FONT_WEIGHTS);
				files += faces.length;
				bytes += faces.reduce((n, f) => n + f.bytes, 0);
			} catch (err) {
				failures.push(`${family}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
	}),
);

// Each family's license, beside its fonts.
const licenseQueue = [...missingLicenses];
await Promise.all(
	Array.from({ length: 4 }, async () => {
		for (;;) {
			const family = licenseQueue.shift();
			if (!family) return;
			try {
				fs.writeFileSync(licenseFile(family), await fetchLicense(family));
			} catch (err) {
				failures.push(`${family} license: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
	}),
);
console.log(`[desktop:fonts] ${missingLicenses.length} license files downloaded into ${path.relative(ROOT, LICENSE_DIR)}`);

console.log(
	`[desktop:fonts] ${files} files (${(bytes / 1048576).toFixed(1)} MB) downloaded, ${GOOGLE_FONT_FAMILIES.length - missing.length} families already present, in ${path.relative(ROOT, DIR)}`,
);
if (failures.length) {
	console.error(`[desktop:fonts] ${failures.length} families failed:\n  ${failures.join("\n  ")}`);
	process.exit(1);
}
