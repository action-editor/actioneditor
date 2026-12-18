/**
 * Where the desktop app keeps a copy of a file the editor would fetch from
 * the network: model weights from Hugging Face, a few files from GitHub's raw
 * host, and Google Fonts. The app answers those requests from disk when it
 * has the file and lets them go to the network when it does not, so nothing
 * in the editor's own loaders changes.
 *
 * The layout on disk is the one the worker boxes use
 * (workers/ai-image-video/src/hf-cache.mjs): a Hugging Face file
 * `https://huggingface.co/<repo>/resolve/<rev>/<path>` lives at
 * `<repo>/resolve/<rev>/<path>`. Other hosts live under `_hosts/<host>/`.
 *
 * Pure: the same code runs in the app's main process and in the unit test.
 */

/** Hosts other than Hugging Face whose files may be kept, each under `_hosts/<host>/`. */
const OTHER_HOSTS = new Set(["raw.githubusercontent.com"]);

/** Decoded path segments, or null when any of them could step outside the folder. */
function safeSegments(pathname: string): string[] | null {
	const out: string[] = [];
	for (const raw of pathname.split("/")) {
		if (!raw) continue;
		let part: string;
		try {
			part = decodeURIComponent(raw);
		} catch {
			return null;
		}
		if (part === "." || part === ".." || /[\\/\0:]/.test(part)) return null;
		out.push(part);
	}
	return out.length ? out : null;
}

/**
 * The path, relative to a models folder and with `/` separators, where the
 * file at `url` is kept; null for a URL the app keeps no copy of.
 */
export function mirrorPathFor(url: string): string | null {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return null;
	}
	if (u.protocol !== "https:") return null;
	const host = u.hostname.toLowerCase();
	const segments = safeSegments(u.pathname);
	if (!segments) return null;

	if (host === "huggingface.co") {
		// <owner>/<name>/resolve/<rev>/<path…>, or <name>/resolve/<rev>/<path…>. Not the site or its API.
		const at = segments.indexOf("resolve");
		if (at < 1 || at > 2 || segments.length < at + 3) return null;
		return segments.join("/");
	}
	if (OTHER_HOSTS.has(host)) {
		return ["_hosts", host, ...segments].join("/");
	}
	return null;
}

export interface FontRequest {
	family: string;
	/** Weights asked for, ascending. Empty means the family's regular weight. */
	weights: number[];
}

/**
 * The families a Google Fonts stylesheet URL asks for
 * (`https://fonts.googleapis.com/css2?family=Open+Sans:wght@400;700&family=Inter`),
 * or null for any other URL.
 */
export function fontRequestsFor(url: string): FontRequest[] | null {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return null;
	}
	if (u.protocol !== "https:" || u.hostname.toLowerCase() !== "fonts.googleapis.com") return null;
	if (u.pathname !== "/css2" && u.pathname !== "/css") return null;
	const out: FontRequest[] = [];
	for (const value of u.searchParams.getAll("family")) {
		const [name, axis] = value.split(":");
		const family = name.trim();
		if (!family) continue;
		const weights: number[] = [];
		const m = axis?.match(/wght@([\d;,.]+)/);
		if (m) {
			for (const piece of m[1].split(/[;,]/)) {
				const n = Number(piece);
				if (Number.isFinite(n) && n >= 100 && n <= 900 && !weights.includes(n)) weights.push(n);
			}
		}
		weights.sort((a, b) => a - b);
		out.push({ family, weights });
	}
	return out.length ? out : null;
}

/**
 * The file name a family's upright face is kept under: `Open Sans` at 700 is
 * `Open-Sans-700.ttf`. The same naming as workers/ai-image-video/scripts/install-fonts.mjs,
 * whose `installFamily` writes the files (scripts/desktop/fetch-fonts.mjs).
 */
export function fontFileName(family: string, weight: number): string {
	const slug = family.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "");
	return `${slug}-${weight}.ttf`;
}

/**
 * The stylesheet the app answers a Google Fonts request with: one
 * `@font-face` per face it has on disk, pointing at `baseUrl`. A weight that
 * is not kept is left out, and the browser draws it from the nearest one, as
 * it does when Google has no such weight.
 */
export function fontStylesheet(
	requests: FontRequest[],
	has: (fileName: string) => boolean,
	baseUrl: string,
): string {
	const base = baseUrl.replace(/\/+$/, "");
	const rules: string[] = [];
	for (const { family, weights } of requests) {
		for (const weight of weights.length ? weights : [400]) {
			const file = fontFileName(family, weight);
			if (!has(file)) continue;
			rules.push(
				`@font-face{font-family:"${family.replace(/["\\]/g, "")}";font-style:normal;font-weight:${weight};font-display:swap;src:url("${base}/${file}") format("truetype");}`,
			);
		}
	}
	return rules.join("\n");
}
