/**
 * What a browser posts to /api/csp-report (app/api/csp-report/route.ts) when
 * the content policy (lib/site/security-headers.ts) blocks something, or would
 * have in report-only mode, turned into one short log line each.
 *
 * Two shapes arrive:
 * - `report-uri`: `Content-Type: application/csp-report`, one
 *   `{ "csp-report": { "document-uri", "effective-directive", "blocked-uri", … } }`.
 * - Reporting API (`report-to`): `Content-Type: application/reports+json`, an
 *   array of `{ type: "csp-violation", url, body: { documentURL,
 *   effectiveDirective, blockedURL, … } }`; other report types in the same
 *   batch are skipped.
 *
 * Addresses lose their query and fragment (a signed storage link or a token
 * must not land in the logs), and every field is cut short.
 *
 * Pure: no imports, so it is tested without a server (test/csp-policy.test.ts).
 */

export type CspViolation = {
	/** The page's path (no host, no query). */
	page: string;
	/** `script-src-elem`, `connect-src`, … */
	directive: string;
	/** `inline`, `eval`, `wasm-eval`, or an address (origin and path). */
	blocked: string;
	/** Where the code that did it was: address and line. */
	source: string;
	/** `enforce` or `report`. */
	disposition: string;
	/** The first characters of the inline script or eval'd text, when the policy asks for them. */
	sample: string;
};

/** Content types the route reads. Anything else is refused. */
export const CSP_REPORT_TYPES = ["application/csp-report", "application/reports+json", "application/json"] as const;

/** At most this many violations are logged from one request. */
export const MAX_VIOLATIONS_PER_REQUEST = 10;

export function isCspReportType(contentType: string | null): boolean {
	const type = (contentType ?? "").split(";")[0].trim().toLowerCase();
	return (CSP_REPORT_TYPES as readonly string[]).includes(type);
}

function text(value: unknown, max: number): string {
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	if (typeof value !== "string") return "";
	// One line: control characters (newlines included) become spaces.
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
	return value.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, max);
}

/** An address without its query or fragment; keywords (`inline`, `eval`, …) as they are. */
export function scrubUrl(value: unknown, max = 200): string {
	const raw = text(value, 2000).trim();
	if (!raw) return "";
	try {
		const url = new URL(raw);
		if (url.protocol === "http:" || url.protocol === "https:" || url.protocol === "ws:" || url.protocol === "wss:") {
			return `${url.origin}${url.pathname}`.slice(0, max);
		}
		// blob:, data:, chrome-extension: and the like: the scheme says enough.
		return `${url.protocol}`.slice(0, max);
	} catch {
		return raw.split(/[?#]/)[0].slice(0, max);
	}
}

/** The page's path only. */
function pagePath(value: unknown): string {
	const raw = text(value, 2000).trim();
	if (!raw) return "";
	try {
		return new URL(raw).pathname.slice(0, 200);
	} catch {
		return raw.split(/[?#]/)[0].slice(0, 200);
	}
}

function sourceOf(file: unknown, line: unknown, column: unknown): string {
	const at = scrubUrl(file, 160);
	if (!at) return "";
	const l = text(line, 10);
	const c = text(column, 10);
	return l ? `${at}:${l}${c ? `:${c}` : ""}` : at;
}

function record(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function fromCspReport(r: Record<string, unknown>): CspViolation {
	return {
		page: pagePath(r["document-uri"]),
		directive: text(r["effective-directive"] ?? r["violated-directive"], 40).split(" ")[0],
		blocked: scrubUrl(r["blocked-uri"]),
		source: sourceOf(r["source-file"], r["line-number"], r["column-number"]),
		disposition: text(r.disposition, 10),
		sample: text(r["script-sample"], 60),
	};
}

function fromReportBody(url: unknown, b: Record<string, unknown>): CspViolation {
	return {
		page: pagePath(b.documentURL ?? url),
		directive: text(b.effectiveDirective, 40).split(" ")[0],
		blocked: scrubUrl(b.blockedURL),
		source: sourceOf(b.sourceFile, b.lineNumber, b.columnNumber),
		disposition: text(b.disposition, 10),
		sample: text(b.sample, 60),
	};
}

/** The violations in a parsed report body, whichever shape it came in. At most {@link MAX_VIOLATIONS_PER_REQUEST}. */
export function parseCspReports(body: unknown): CspViolation[] {
	const out: CspViolation[] = [];
	const one = record(body);
	const legacy = one ? record(one["csp-report"]) : null;
	if (legacy) return [fromCspReport(legacy)];
	const list = Array.isArray(body) ? body : one ? [one] : [];
	for (const item of list) {
		if (out.length >= MAX_VIOLATIONS_PER_REQUEST) break;
		const r = record(item);
		if (!r || r.type !== "csp-violation") continue;
		const b = record(r.body);
		if (b) out.push(fromReportBody(r.url, b));
	}
	return out;
}

/** One log line: `[csp] report script-src-elem blocked=inline page=/app/… at=https://…/x.js:1:20 sample="…"`. */
export function cspLogLine(v: CspViolation): string {
	const parts = [`[csp] ${v.disposition || "?"} ${v.directive || "?"}`, `blocked=${v.blocked || "?"}`, `page=${v.page || "?"}`];
	if (v.source) parts.push(`at=${v.source}`);
	if (v.sample) parts.push(`sample=${JSON.stringify(v.sample)}`);
	return parts.join(" ");
}
