import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AppRequest } from "@/src/web/http";
import { framePolicyFor, securityHeadersFor } from "../lib/site/security-headers";
import { proxy } from "../proxy";
import { RESPONSE_HEADERS } from "../src/site-rules";

/** A request header proxy.ts asked to be passed on to the route (src/server.ts hands it over), or null. */
const passedOn = (res: Response, name: string): string | null => (res as { requestHeaders?: Headers }).requestHeaders?.get(name) ?? null;


const HL = "frame-ancestors https://*.gohighlevel.com https://*.leadconnectorhq.com https://*.msgsndr.com *";

test("who may frame each kind of page", () => {
	const cases: Array<[string, ReturnType<typeof framePolicyFor>]> = [
		["/", "self"],
		["/guest", "self"],
		["/login", "self"],
		["/app/media/editor/abc", "self"],
		["/workspace/settings", "self"],
		["/connect/abc", "self"],
		["/connect/own/tok", "self"],
		["/team/invite/tok", "self"],
		["/avatar-invite/tok", "self"],
		["/upload", "self"],
		["/recorder", "self"],
		["/worker", "self"],
		["/live/obs/player", "self"],
		["/plan/abc", "self"],
		["/set/abc", "self"],
		["/oauthx", "self"],
		["/upgradex", "self"],
		["/host/linked", "self"],
		["/ext/media/editor/abc", "highlevel"],
		["/ext/settings", "highlevel"],
		["/upgrade", "highlevel"],
		["/host/editor", "open"],
		["/host/editor/abc", "open"],
		["/host/check", "open"],
		["/oauth/consent", "none"],
		["/oauth/hf-callback.html", "none"],
		["/host/link", "none"],
		["/host/link/x", "none"],
	];
	for (const [path, want] of cases) assert.equal(framePolicyFor(path), want, path);
});

test("page headers: one frame-ancestors, the baseline directives, no conflicting X-Frame-Options", () => {
	for (const path of ["/", "/app/media", "/ext/media", "/upgrade", "/host/editor", "/oauth/consent", "/host/link"]) {
		const h = securityHeadersFor(path);
		const csp = h["Content-Security-Policy"] ?? "";
		assert.ok((csp.match(/frame-ancestors/g)?.length ?? 0) <= 1, path);
		assert.match(csp, /object-src 'none'/, path);
		assert.match(csp, /base-uri 'self'/, path);
		assert.equal(h["Referrer-Policy"], "strict-origin-when-cross-origin", path);
		assert.doesNotMatch(csp, /script-src|connect-src|default-src/, path);
	}
	assert.equal(securityHeadersFor("/app/media")["X-Frame-Options"], "SAMEORIGIN");
	assert.equal(securityHeadersFor("/ext/media")["X-Frame-Options"], null);
	assert.ok(securityHeadersFor("/ext/media")["Content-Security-Policy"]?.startsWith(`${HL};`));
	assert.equal(securityHeadersFor("/host/editor")["X-Frame-Options"], null);
	assert.equal(securityHeadersFor("/host/link")["X-Frame-Options"], "DENY");
	// The consent form's answer redirects to the client's own address: no form-action there.
	assert.doesNotMatch(securityHeadersFor("/oauth/consent")["Content-Security-Policy"] ?? "", /form-action/);
	assert.match(securityHeadersFor("/login")["Content-Security-Policy"] ?? "", /form-action 'self'/);
	// API routes set their own.
	assert.deepEqual(securityHeadersFor("/api/oauth/authorize"), {});
	assert.deepEqual(securityHeadersFor("/api"), {});
});

async function ask(host: string, path: string) {
	return proxy(new AppRequest(`https://${host}${path}`, { headers: { host, "sec-fetch-dest": "document" } }));
}

test("proxy.ts puts them on every answer, rewrites and redirects included", async () => {
	const env = process.env as Record<string, string | undefined>;
	const saved = { url: env.PUBLIC_SUPABASE_URL, key: env.PUBLIC_SUPABASE_ANON_KEY };
	delete env.PUBLIC_SUPABASE_URL;
	delete env.PUBLIC_SUPABASE_ANON_KEY;
	try {
		// The /app → /workspace rewrite answers with its own response.
		const app = await ask("localhost:3000", "/app/media/editor/abc");
		assert.ok(app.headers.get("x-middleware-rewrite"));
		assert.equal(app.headers.get("x-frame-options"), "SAMEORIGIN");
		assert.match(app.headers.get("content-security-policy") ?? "", /^frame-ancestors 'self';/);
		// actioneditor.com's front door (a rewrite to the guest editor).
		const front = await ask("actioneditor.com", "/");
		assert.match(front.headers.get("content-security-policy") ?? "", /^frame-ancestors 'self';/);
		// A redirect.
		const moved = await ask("localhost:3000", "/workspace/media");
		assert.ok(moved.status >= 300 && moved.status < 400);
		assert.equal(moved.headers.get("x-frame-options"), "SAMEORIGIN");
		// HighLevel pages and the plans page they send people to.
		for (const path of ["/ext/media/editor/abc", "/upgrade"]) {
			const res = await ask("localhost:3000", path);
			assert.equal(res.headers.get("x-frame-options"), null, path);
			assert.ok(res.headers.get("content-security-policy")?.startsWith(`${HL};`), path);
		}
		// API: nothing from the proxy.
		const api = await ask("localhost:3000", "/api/health");
		assert.equal(api.headers.get("content-security-policy"), null);
		assert.equal(api.headers.get("x-frame-options"), null);
		assert.equal(api.headers.get("referrer-policy"), null);
	} finally {
		if (saved.url === undefined) delete env.PUBLIC_SUPABASE_URL;
		else env.PUBLIC_SUPABASE_URL = saved.url;
		if (saved.key === undefined) delete env.PUBLIC_SUPABASE_ANON_KEY;
		else env.PUBLIC_SUPABASE_ANON_KEY = saved.key;
	}
});

test("nosniff on every response", () => {
	assert.equal(RESPONSE_HEADERS["X-Content-Type-Options"], "nosniff");
	const server = readFileSync(join(process.cwd(), "src/server.ts"), "utf8");
	assert.match(server, /withResponseHeaders\(await withKeepAlive/);
});

const savedEnv = (keys: string[]) => {
	const env = process.env as Record<string, string | undefined>;
	const saved = Object.fromEntries(keys.map((k) => [k, env[k]]));
	return () => {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete env[k];
			else env[k] = v;
		}
	};
};

test("proxy.ts: the content policy is report-only by default, with a fresh nonce passed on to the page", async () => {
	const env = process.env as Record<string, string | undefined>;
	const restore = savedEnv(["PUBLIC_SUPABASE_URL", "PUBLIC_SUPABASE_ANON_KEY", "CSP_ENFORCE"]);
	delete env.PUBLIC_SUPABASE_URL;
	delete env.PUBLIC_SUPABASE_ANON_KEY;
	delete env.CSP_ENFORCE;
	try {
		const app = await ask("localhost:3000", "/app/media/editor/abc");
		// The enforced header is exactly what it was.
		assert.equal(app.headers.get("content-security-policy"), "frame-ancestors 'self'; object-src 'none'; base-uri 'self'; form-action 'self'");
		const ro = app.headers.get("content-security-policy-report-only") ?? "";
		const nonce = /'nonce-([A-Za-z0-9+/=]+)'/.exec(ro)?.[1];
		assert.ok(nonce, ro);
		assert.match(ro, /script-src 'self' 'nonce-[^']+' 'strict-dynamic' 'wasm-unsafe-eval' 'unsafe-eval'/);
		assert.match(ro, /report-uri \/api\/csp-report; report-to csp$/);
		// The rewrite passes the nonce on to the page: a request header src/server.ts hands the route.
		assert.equal(passedOn(app, "x-nonce"), nonce);
		// Both report endpoints in one header.
		assert.equal(
			app.headers.get("reporting-endpoints"),
			'csp="/api/csp-report", browser-ai="/api/browser-ai/crash-report"',
		);
		// Another request, another nonce.
		const again = await ask("localhost:3000", "/app/media/editor/abc");
		assert.notEqual(passedOn(again, "x-nonce"), nonce);

		// actioneditor.com's front door (a rewrite to the guest editor) passes it on too.
		const front = await ask("actioneditor.com", "/");
		const frontNonce = passedOn(front, "x-nonce");
		assert.ok(frontNonce);
		assert.match(front.headers.get("content-security-policy-report-only") ?? "", new RegExp(`'nonce-${frontNonce?.replace(/[+/]/g, "\\$&")}'`));

		// A page the session refresh answers (AppResponse.next({ request })).
		const login = await ask("localhost:3000", "/login");
		assert.ok(passedOn(login, "x-nonce"));
		assert.equal(login.headers.get("reporting-endpoints"), 'csp="/api/csp-report"');

		// A nonce or policy the client sent is not passed on.
		const forged = await proxy(
			new AppRequest("https://localhost:3000/login", {
				headers: { host: "localhost:3000", "x-nonce": "forged", "content-security-policy": "script-src 'nonce-forged'" },
			}),
		);
		assert.notEqual(passedOn(forged, "x-nonce"), "forged");
		assert.equal(passedOn(forged, "content-security-policy"), null);

		// API answers and files: nothing.
		const api = await ask("localhost:3000", "/api/health");
		assert.equal(api.headers.get("content-security-policy-report-only"), null);
		assert.equal(api.headers.get("reporting-endpoints"), null);
		const file = await ask("localhost:3000", "/cfs-web/cfs-web-ai-worker.js");
		assert.equal(file.headers.get("content-security-policy-report-only"), null);
		assert.equal(passedOn(file, "x-nonce"), null);

		// CSP_ENFORCE=1: the same directives, enforced, and no report-only header.
		env.CSP_ENFORCE = "1";
		const enforced = await ask("localhost:3000", "/app/media/editor/abc");
		const csp = enforced.headers.get("content-security-policy") ?? "";
		assert.match(csp, /^frame-ancestors 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; default-src 'self'; script-src 'self' 'nonce-/);
		assert.equal(enforced.headers.get("content-security-policy-report-only"), null);
		assert.match(csp, new RegExp(`'nonce-${passedOn(enforced, "x-nonce")?.replace(/[+/]/g, "\\$&")}'`));
	} finally {
		restore();
	}
});

test("Reporting-Endpoints comes from one place", () => {
	const rules = readFileSync(join(process.cwd(), "src/site-rules.ts"), "utf8");
	assert.doesNotMatch(rules, /headers\["Reporting-Endpoints"\]/);
	const ai = securityHeadersFor("/ai-window", { nonce: "n", mode: "report-only" });
	assert.equal(ai["Reporting-Endpoints"], 'csp="/api/csp-report", browser-ai="/api/browser-ai/crash-report"');
	const ext = securityHeadersFor("/ext/media/editor/x", { nonce: "n", mode: "report-only" });
	assert.equal(ext["Reporting-Endpoints"], 'csp="/api/csp-report", browser-ai="/api/browser-ai/crash-report"');
});
