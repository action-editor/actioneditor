/**
 * The content policy (lib/site/security-headers.ts) per kind of page, its
 * roll-out switch, and the report route (app/api/csp-report, lib/site/csp-report.ts).
 * test/security-headers.test.ts runs it through proxy.ts.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { POST } from "../app/api/csp-report/route";
import { cspLogLine, parseCspReports, scrubUrl } from "../lib/site/csp-report";
import {
	contentPolicyDirectives,
	contentPolicyKindFor,
	cspModeFromEnv,
	newCspNonce,
	securityHeadersFor,
	wantsNonce,
} from "../lib/site/security-headers";

const N = "abc123+/==";
const RO = "Content-Security-Policy-Report-Only";
const CSP = "Content-Security-Policy";

function directive(policy: string, name: string): string | undefined {
	return policy
		.split(";")
		.map((d) => d.trim())
		.find((d) => d === name || d.startsWith(`${name} `));
}

test("kind of content policy per address", () => {
	const cases: Array<[string, ReturnType<typeof contentPolicyKindFor>]> = [
		["/", "app"],
		["/guest", "app"],
		["/app/media/editor/abc", "app"],
		["/workspace/settings", "app"],
		["/ext/media/editor/abc", "app"],
		["/upgrade", "app"],
		["/host/editor", "app"],
		["/host/check", "app"],
		["/ai-window", "app"],
		["/login", "app"],
		["/oauth/consent", "strict"],
		["/oauth/highlevel", "strict"],
		["/host/link", "strict"],
		["/licenses", "static"],
		["/licenses/third-party", "static"],
		["/mcp/docs", "static"],
		["/mcp/docs/tools", "static"],
		["/api/health", "none"],
		["/oauth/hf-callback.html", "none"],
		["/cfs-web/cfs-web-ai-worker.js", "none"],
		["/lib/ffmpeg/ffmpeg.js", "none"],
		["/wllama/wllama.wasm", "none"],
	];
	for (const [path, want] of cases) assert.equal(contentPolicyKindFor(path), want, path);
	assert.equal(contentPolicyKindFor("/app/media", { desktop: true }), "none");
	assert.equal(wantsNonce("/app/media"), true);
	assert.equal(wantsNonce("/oauth/consent"), true);
	assert.equal(wantsNonce("/licenses"), false);
	assert.equal(wantsNonce("/api/x"), false);
	assert.equal(wantsNonce("/guest", { desktop: true }), false);
});

test("a normal page: nonce + strict-dynamic, wasm and eval, loose fetch/media/frames, reports", () => {
	const h = securityHeadersFor("/app/media/editor/abc", { nonce: N, mode: "report-only" });
	assert.equal(h[CSP], "frame-ancestors 'self'; object-src 'none'; base-uri 'self'; form-action 'self'");
	const ro = h[RO] ?? "";
	assert.equal(directive(ro, "default-src"), "default-src 'self'");
	assert.equal(
		directive(ro, "script-src"),
		`script-src 'self' 'nonce-${N}' 'strict-dynamic' 'wasm-unsafe-eval' 'unsafe-eval' 'report-sample'`,
	);
	// No host is trusted for scripts, and inline scripts need the nonce.
	assert.doesNotMatch(directive(ro, "script-src") ?? "", /https:|'unsafe-inline'|\*/);
	assert.equal(directive(ro, "worker-src"), "worker-src 'self' blob:");
	assert.equal(directive(ro, "frame-src"), "frame-src 'self' https: blob: data:");
	assert.equal(
		directive(ro, "connect-src"),
		"connect-src 'self' https: wss: blob: data: http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*",
	);
	assert.equal(directive(ro, "img-src"), "img-src 'self' https: blob: data:");
	assert.equal(directive(ro, "media-src"), "media-src 'self' https: blob: data:");
	assert.equal(directive(ro, "style-src"), "style-src 'self' 'unsafe-inline' https:");
	assert.equal(directive(ro, "report-uri"), "report-uri /api/csp-report");
	assert.equal(directive(ro, "report-to"), "report-to csp");
	// Nothing in report-only that a browser ignores there or that would change what is enforced.
	assert.doesNotMatch(ro, /frame-ancestors|upgrade-insecure-requests|sandbox|form-action/);
	assert.equal(h["Reporting-Endpoints"], 'csp="/api/csp-report", browser-ai="/api/browser-ai/crash-report"');
});

test("HighLevel and WordPress frames keep their frame rules; the policy is the editor's", () => {
	const ext = securityHeadersFor("/ext/media/editor/abc", { nonce: N, mode: "report-only" });
	assert.ok(ext[CSP]?.startsWith("frame-ancestors https://*.gohighlevel.com "));
	assert.equal(ext["X-Frame-Options"], null);
	assert.match(ext[RO] ?? "", /'unsafe-eval'/);
	const wp = securityHeadersFor("/host/editor", { nonce: N, mode: "report-only" });
	assert.doesNotMatch(wp[CSP] ?? "", /frame-ancestors/);
	assert.equal(wp["X-Frame-Options"], null);
	assert.equal(wp[RO], ext[RO]);
});

test("OAuth consent and the WordPress link page: stricter, and still no form-action", () => {
	for (const path of ["/oauth/consent", "/oauth/highlevel", "/host/link"]) {
		const h = securityHeadersFor(path, { nonce: N, mode: "report-only" });
		const ro = h[RO] ?? "";
		assert.equal(directive(ro, "script-src"), `script-src 'self' 'nonce-${N}' 'strict-dynamic' 'wasm-unsafe-eval' 'report-sample'`, path);
		assert.equal(directive(ro, "frame-src"), "frame-src 'none'", path);
		assert.equal(directive(ro, "worker-src"), "worker-src 'self'", path);
		assert.equal(directive(ro, "connect-src"), "connect-src 'self' https: wss:", path);
		assert.doesNotMatch(ro, /form-action/, path);
		assert.equal(h["X-Frame-Options"], "DENY", path);
	}
	const enforced = securityHeadersFor("/oauth/consent", { nonce: N, mode: "enforce" });
	assert.doesNotMatch(enforced[CSP] ?? "", /form-action/);
	assert.match(enforced[CSP] ?? "", /^frame-ancestors 'none'; object-src 'none'; base-uri 'self'; default-src 'self'; script-src /);
});

test("prerendered pages cannot carry a nonce: inline scripts allowed, no eval", () => {
	const h = securityHeadersFor("/licenses", { nonce: N, mode: "report-only" });
	assert.equal(directive(h[RO] ?? "", "script-src"), "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' 'report-sample'");
	assert.doesNotMatch(h[RO] ?? "", /nonce-/);
	// The dev server's React evaluates strings everywhere.
	const dev = securityHeadersFor("/oauth/consent", { nonce: N, mode: "report-only", dev: true });
	assert.match(directive(dev[RO] ?? "", "script-src") ?? "", /'unsafe-eval'/);
	// A page with no nonce falls back to the same.
	const none = contentPolicyDirectives("app", {});
	assert.match(directive(none.join("; "), "script-src") ?? "", /'unsafe-inline'/);
});

test("no content policy on API answers, files, or the desktop app's copy", () => {
	assert.deepEqual(securityHeadersFor("/api/csp-report", { nonce: N }), {});
	const file = securityHeadersFor("/cfs-web/kokoro-engine.js", { nonce: N });
	assert.equal(file[RO], null);
	assert.equal(file["Reporting-Endpoints"], undefined);
	const desktop = securityHeadersFor("/guest", { nonce: N, desktop: true });
	assert.equal(desktop[RO], null);
	assert.equal(desktop[CSP], "frame-ancestors 'self'; object-src 'none'; base-uri 'self'; form-action 'self'");
	// Without options (lib/supabase/middleware.ts): exactly the old headers.
	assert.deepEqual(Object.keys(securityHeadersFor("/app/media")).sort(), ["Content-Security-Policy", "Referrer-Policy", "X-Frame-Options"]);
});

test("the switch: report-only unless CSP_ENFORCE=1", () => {
	assert.equal(cspModeFromEnv({}), "report-only");
	assert.equal(cspModeFromEnv({ CSP_ENFORCE: "" }), "report-only");
	assert.equal(cspModeFromEnv({ CSP_ENFORCE: "0" }), "report-only");
	assert.equal(cspModeFromEnv({ CSP_ENFORCE: "1" }), "enforce");
	assert.equal(cspModeFromEnv({ CSP_ENFORCE: " true " }), "enforce");
	const ro = securityHeadersFor("/app/x", { nonce: N, mode: "report-only" });
	const en = securityHeadersFor("/app/x", { nonce: N, mode: "enforce" });
	assert.equal(en[RO], null);
	assert.equal(en[CSP], `${ro[CSP]}; ${ro[RO]}`);
	assert.equal(en["Reporting-Endpoints"], ro["Reporting-Endpoints"]);
});

test("nonces are fresh, long and header-safe", () => {
	const seen = new Set<string>();
	for (let i = 0; i < 200; i++) {
		const n = newCspNonce();
		assert.match(n, /^[A-Za-z0-9+/]{22}==$/);
		seen.add(n);
	}
	assert.equal(seen.size, 200);
});

test("both report shapes become one scrubbed line each", () => {
	const legacy = parseCspReports({
		"csp-report": {
			"document-uri": "https://www.actioneditor.com/app/media/editor/abc?token=secret#x",
			"violated-directive": "script-src-elem",
			"effective-directive": "script-src-elem",
			"blocked-uri": "https://evil.example/x.js?sig=123",
			"source-file": "https://www.actioneditor.com/_next/static/chunks/a.js?v=1",
			"line-number": 12,
			"column-number": 4,
			disposition: "report",
			"script-sample": "alert(1)\nmore",
		},
	});
	assert.equal(legacy.length, 1);
	assert.deepEqual(legacy[0], {
		page: "/app/media/editor/abc",
		directive: "script-src-elem",
		blocked: "https://evil.example/x.js",
		source: "https://www.actioneditor.com/_next/static/chunks/a.js:12:4",
		disposition: "report",
		sample: "alert(1) more",
	});
	assert.equal(
		cspLogLine(legacy[0]),
		'[csp] report script-src-elem blocked=https://evil.example/x.js page=/app/media/editor/abc at=https://www.actioneditor.com/_next/static/chunks/a.js:12:4 sample="alert(1) more"',
	);

	const batch = parseCspReports([
		{ type: "crash", body: { reason: "oom" } },
		{
			type: "csp-violation",
			url: "https://x.test/ext/media?locationId=1",
			body: { documentURL: "https://x.test/ext/media?locationId=1", effectiveDirective: "worker-src", blockedURL: "blob:https://x.test/uuid", disposition: "enforce" },
		},
		...Array.from({ length: 20 }, () => ({ type: "csp-violation", body: { effectiveDirective: "eval", blockedURL: "eval" } })),
	]);
	assert.equal(batch.length, 10, "at most ten per request");
	assert.deepEqual(batch[0], { page: "/ext/media", directive: "worker-src", blocked: "blob:", source: "", disposition: "enforce", sample: "" });
	assert.equal(batch[1].blocked, "eval");
	assert.deepEqual(parseCspReports("nonsense"), []);
	assert.deepEqual(parseCspReports({ type: "csp-violation" }), []);
	assert.equal(scrubUrl("inline"), "inline");
	assert.equal(scrubUrl("data:image/png;base64,AAAA"), "data:");
	assert.equal(scrubUrl("wss://abc.supabase.co/realtime/v1/websocket?apikey=k"), "wss://abc.supabase.co/realtime/v1/websocket");
});

function report(body: string, type: string, ip = "203.0.113.7"): Request {
	return new Request("https://localhost:3000/api/csp-report", {
		method: "POST",
		headers: { "content-type": type, "x-forwarded-for": ip },
		body,
	});
}

test("POST /api/csp-report: both content types, a 16 KB cap, a per-address limit, a log line", async () => {
	const lines: string[] = [];
	const warn = console.warn;
	console.warn = (line: unknown) => {
		lines.push(String(line));
	};
	try {
		const legacy = JSON.stringify({ "csp-report": { "document-uri": "https://h/app", "effective-directive": "script-src-elem", "blocked-uri": "inline" } });
		const res = await POST(report(legacy, "application/csp-report", "198.51.100.1") as never);
		assert.equal(res.status, 204);
		assert.deepEqual(lines, ["[csp] ? script-src-elem blocked=inline page=/app"]);

		const modern = JSON.stringify([{ type: "csp-violation", body: { documentURL: "https://h/guest", effectiveDirective: "connect-src", blockedURL: "http://10.0.0.2/x", disposition: "report" } }]);
		assert.equal((await POST(report(modern, "application/reports+json", "198.51.100.2") as never)).status, 204);
		assert.equal(lines[1], "[csp] report connect-src blocked=http://10.0.0.2/x page=/guest");

		assert.equal((await POST(report(legacy, "text/plain", "198.51.100.3") as never)).status, 415);
		assert.equal((await POST(report("{not json", "application/csp-report", "198.51.100.3") as never)).status, 400);
		const big = JSON.stringify({ "csp-report": { "script-sample": "x".repeat(17 * 1024) } });
		assert.equal((await POST(report(big, "application/csp-report", "198.51.100.3") as never)).status, 413);

		// One address: 30 a minute are read, the rest are dropped without a log line.
		lines.length = 0;
		for (let i = 0; i < 40; i++) await POST(report(legacy, "application/csp-report", "198.51.100.9") as never);
		assert.equal(lines.length, 30);
		// Another address is not held back by it.
		await POST(report(legacy, "application/csp-report", "198.51.100.10") as never);
		assert.equal(lines.length, 31);
	} finally {
		console.warn = warn;
	}
	// Unauthenticated, no table: the route reads no session and writes nothing but the log.
	const src = readFileSync(join(process.cwd(), "app/api/csp-report/route.ts"), "utf8");
	assert.doesNotMatch(src, /supabase|getSession|cookies\(/i);
});
