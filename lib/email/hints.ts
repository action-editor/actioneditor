/**
 * Hints for an email address as it is typed into the sign-in form. Pure and
 * dependency-free so the form can use it in the browser. Both are hints only:
 * nothing here blocks a submit, and no address is ever changed unless the
 * person presses the suggestion.
 */

/** Why what was typed is not an address; the form words it (statusText.emailHints.<code>). */
export type EmailProblemCode = "missingAt" | "spaces" | "nothingBeforeAt" | "twoAts" | "nothingAfterAt" | "incompleteDomain";

/** The English for each code, for callers without the translations (and the tests). */
export const EMAIL_PROBLEM_TEXT: Record<EmailProblemCode, string> = {
	missingAt: "That doesn't look like an email address. Check for a missing @.",
	spaces: "An email address can't contain spaces.",
	nothingBeforeAt: "Add the part before the @.",
	twoAts: "An email address has only one @.",
	nothingAfterAt: "Add the part after the @, like gmail.com.",
	incompleteDomain: "The part after the @ looks incomplete. It should end like gmail.com.",
};

/** Pure: what is wrong with what was typed, or null when it is fine (or empty). */
export function emailFieldProblemCode(value: string): EmailProblemCode | null {
	const typed = value.trim();
	if (!typed) return null;
	if (!typed.includes("@")) return "missingAt";
	if (/\s/.test(typed)) return "spaces";
	const at = typed.indexOf("@");
	if (at === 0) return "nothingBeforeAt";
	if (typed.indexOf("@", at + 1) !== -1) return "twoAts";
	const domain = typed.slice(at + 1);
	if (!domain) return "nothingAfterAt";
	if (!/^[^.]+(\.[^.]+)+$/.test(domain) || !/\.[^.]{2,}$/.test(domain)) return "incompleteDomain";
	return null;
}

/** Pure: what to say under the field, in English, or null when it is fine (or empty). */
export function emailFieldProblem(value: string): string | null {
	const code = emailFieldProblemCode(value);
	return code ? EMAIL_PROBLEM_TEXT[code] : null;
}

type Provider = {
	name: string;
	/** Endings this provider really uses; the first is the usual one. */
	suffixes: string[];
	/** No other ending exists for this name, so any near miss is a typo. */
	only?: boolean;
	/** Common enough that a misspelt name is corrected to it (any one or two slips, by length). */
	fuzzy?: boolean;
	/** For short names, where "one letter off" is often a real domain: only these spellings are corrected. */
	typos?: string[];
};

const YAHOO = ["com", "co.uk", "ca", "fr", "de", "es", "it", "co.in", "in", "com.au", "com.br", "com.mx", "co.jp", "com.ar", "ie", "se", "gr", "com.sg", "com.ph", "co.id", "co.nz"];
const MICROSOFT = ["com", "co.uk", "ca", "fr", "de", "es", "it", "com.au", "com.br", "com.mx", "co.jp", "nl", "be", "se", "dk", "ie", "at", "ch", "pt", "gr", "in", "sg"];

const PROVIDERS: Provider[] = [
	{ name: "gmail", suffixes: ["com"], only: true, fuzzy: true },
	{ name: "yahoo", suffixes: YAHOO, fuzzy: true },
	{ name: "hotmail", suffixes: MICROSOFT, fuzzy: true },
	{ name: "outlook", suffixes: MICROSOFT, fuzzy: true },
	{ name: "aol", suffixes: ["com", "co.uk", "de", "fr"], typos: ["aoll", "aaol", "aool", "alo", "oal", "ail", "aok", "aop", "a0l"] },
	{ name: "icloud", suffixes: ["com"], only: true, fuzzy: true },
	{ name: "live", suffixes: MICROSOFT, typos: ["lve", "liv", "livee", "liev", "lvie", "llive", "liive", "ilve", "kive"] },
	{ name: "msn", suffixes: ["com"], only: true, typos: ["mns", "msm", "mssn", "smn", "nsn", "mmsn", "msnn"] },
	{ name: "comcast", suffixes: ["net"], only: true, fuzzy: true },
	{ name: "verizon", suffixes: ["net"], only: true, fuzzy: true },
	{ name: "sbcglobal", suffixes: ["net"], only: true, fuzzy: true },
	{ name: "bellsouth", suffixes: ["net"], only: true, fuzzy: true },
	{ name: "protonmail", suffixes: ["com", "ch"], only: true, fuzzy: true },
	{ name: "googlemail", suffixes: ["com"], only: true, fuzzy: true },
	{ name: "att", suffixes: ["net"] },
	{ name: "me", suffixes: ["com"] },
	{ name: "mac", suffixes: ["com"] },
	{ name: "ymail", suffixes: ["com"] },
	{ name: "rocketmail", suffixes: ["com"] },
	{ name: "proton", suffixes: ["me"] },
	{ name: "pm", suffixes: ["me"] },
	{ name: "mail", suffixes: ["com", "ru"] },
	{ name: "email", suffixes: ["com"] },
	{ name: "gmx", suffixes: ["com", "de", "net", "at", "ch", "us", "co.uk"] },
	{ name: "hey", suffixes: ["com"] },
	{ name: "fastmail", suffixes: ["com", "fm"] },
	{ name: "hushmail", suffixes: ["com"] },
	{ name: "zoho", suffixes: ["com"] },
	{ name: "yandex", suffixes: ["com", "ru"] },
	{ name: "cox", suffixes: ["net"] },
	{ name: "charter", suffixes: ["net"] },
	{ name: "earthlink", suffixes: ["net"] },
	{ name: "optonline", suffixes: ["net"] },
	{ name: "juno", suffixes: ["com"] },
	{ name: "frontier", suffixes: ["com"] },
	{ name: "windstream", suffixes: ["net"] },
	{ name: "rogers", suffixes: ["com"] },
	{ name: "shaw", suffixes: ["ca"] },
	{ name: "btinternet", suffixes: ["com"] },
	{ name: "sky", suffixes: ["com"] },
	{ name: "bigpond", suffixes: ["com", "net.au"] },
	{ name: "web", suffixes: ["de"] },
	{ name: "orange", suffixes: ["fr"] },
	{ name: "free", suffixes: ["fr"] },
	{ name: "naver", suffixes: ["com"] },
	{ name: "qq", suffixes: ["com"] },
	{ name: "duck", suffixes: ["com"] },
	{ name: "tutanota", suffixes: ["com"] },
	{ name: "tuta", suffixes: ["com", "io"] },
];

/** Endings that exist, so a known name with one of them is left alone unless the provider uses only its own. */
const REAL_ENDINGS = new Set([
	"com", "net", "org", "edu", "gov", "co", "io", "me", "us", "uk", "co.uk", "ca", "de", "fr", "es", "it", "nl", "be", "se",
	"no", "dk", "fi", "ie", "at", "ch", "pt", "pl", "gr", "ru", "in", "co.in", "cn", "jp", "co.jp", "kr", "co.kr", "au",
	"com.au", "nz", "co.nz", "br", "com.br", "mx", "com.mx", "ar", "com.ar", "za", "co.za", "sg", "com.sg", "ph", "com.ph",
	"id", "co.id", "info", "biz", "app", "dev", "ai", "tv", "cc", "eu", "fm", "cm", "om",
]);

/** Slips of a common ending, for any domain. Real endings (.co, .cm, .om) are not in here. */
const ENDING_TYPOS: Record<string, string> = {
	con: "com", cmo: "com", ocm: "com", vom: "com", xom: "com", comm: "com", coom: "com", cim: "com", cpm: "com",
	c0m: "com", "com,": "com", clm: "com", dom: "com", comn: "com", coml: "com", conm: "com", cok: "com", "co,": "com",
	ney: "net", nte: "net", nett: "net", bet: "net", nwt: "net", ner: "net",
	ogr: "org", orgg: "org", prg: "org", irg: "org", orh: "org",
};

/** Pure: edits (insert, delete, replace, swap of neighbours) between two short strings. */
export function editDistance(a: string, b: string): number {
	const rows = a.length + 1;
	const cols = b.length + 1;
	const d: number[][] = Array.from({ length: rows }, (_, i) => Array.from({ length: cols }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
	for (let i = 1; i < rows; i++) {
		for (let j = 1; j < cols; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
			if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
		}
	}
	return d[a.length][b.length];
}

/** The provider ending nearest to what was typed, within two edits. */
function nearestSuffix(provider: Provider, suffix: string): string | null {
	let best: string | null = null;
	let bestDistance = 3;
	for (const candidate of provider.suffixes) {
		const distance = editDistance(suffix, candidate);
		if (distance < bestDistance) {
			best = candidate;
			bestDistance = distance;
		}
	}
	return best;
}

/** The ending to suggest for a provider given what was typed, or null to leave it. `same` when it is already right. */
function suffixFor(provider: Provider, suffix: string): string | "same" | null {
	if (provider.suffixes.includes(suffix)) return "same";
	if (ENDING_TYPOS[suffix] && provider.suffixes.includes(ENDING_TYPOS[suffix])) return ENDING_TYPOS[suffix];
	// .co, .cm and .om are real endings, but on a mailbox provider that uses .com they are a dropped letter.
	if (["co", "cm", "om"].includes(suffix) && provider.suffixes.includes("com")) return "com";
	if (!provider.only && REAL_ENDINGS.has(suffix)) return null;
	return nearestSuffix(provider, suffix) ?? (provider.only && provider.suffixes.length === 1 ? provider.suffixes[0] : null);
}

/**
 * Pure: the domain the person probably meant, or null when the typed one
 * looks fine. Covers misspelt names of the big mailbox providers (gmial.com,
 * yaho.com, hotmial.com, outlok.com, aoll.com, iclod.com…), wrong endings on
 * them (gmail.co, gmail.cmo, comcast.com) and slipped endings on any domain
 * (.con, .cmo, .ney). A domain it does not recognise is never touched.
 */
export function suggestEmailDomain(domain: string): string | null {
	const typed = domain.trim().toLowerCase().replace(/\.+$/, "");
	const dot = typed.indexOf(".");
	if (dot <= 0 || dot === typed.length - 1) return null;
	const name = typed.slice(0, dot);
	const suffix = typed.slice(dot + 1);

	const known = PROVIDERS.find((provider) => provider.name === name);
	if (known) {
		const fixed = suffixFor(known, suffix);
		return fixed && fixed !== "same" ? `${known.name}.${fixed}` : null;
	}

	let best: Provider | null = PROVIDERS.find((provider) => provider.typos?.includes(name)) ?? null;
	if (!best && name.length >= 3) {
		let bestDistance = 3;
		for (const provider of PROVIDERS) {
			if (!provider.fuzzy) continue;
			const allowed = provider.name.length <= 5 ? 1 : 2;
			const distance = editDistance(name, provider.name);
			if (distance <= allowed && distance < bestDistance) {
				best = provider;
				bestDistance = distance;
			}
		}
	}
	if (best) {
		// A misspelt name counts only with an ending the provider uses, or a slip of one:
		// msu.edu is not msn.com.
		if (best.suffixes.includes(suffix)) return `${best.name}.${suffix}`;
		const slip = ENDING_TYPOS[suffix] ?? best.suffixes.find((candidate) => editDistance(suffix, candidate) === 1);
		return slip && best.suffixes.includes(slip) ? `${best.name}.${slip}` : null;
	}

	const ending = ENDING_TYPOS[suffix];
	return ending ? `${name}.${ending}` : null;
}

/** Pure: the whole address with the suggested domain, or null when there is nothing to suggest. */
export function suggestEmailFix(value: string): string | null {
	const typed = value.trim();
	const at = typed.lastIndexOf("@");
	if (at <= 0 || typed.indexOf("@") !== at) return null;
	const domain = suggestEmailDomain(typed.slice(at + 1));
	return domain ? `${typed.slice(0, at)}@${domain}` : null;
}
