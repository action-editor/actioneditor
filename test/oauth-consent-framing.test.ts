import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AppRequest } from "@/src/web/http";
import { updateSession } from "../lib/supabase/middleware";

const SUPABASE_ENV = ["PUBLIC_SUPABASE_URL", "PUBLIC_SUPABASE_ANON_KEY"] as const;

async function run(path: string, supabase: boolean) {
	const saved = SUPABASE_ENV.map((k) => process.env[k]);
	if (supabase) {
		process.env.PUBLIC_SUPABASE_URL = "http://127.0.0.1:9";
		process.env.PUBLIC_SUPABASE_ANON_KEY = "anon-test-key";
	} else {
		for (const k of SUPABASE_ENV) delete process.env[k];
	}
	try {
		return await updateSession(new AppRequest(`http://localhost:3000${path}`));
	} finally {
		SUPABASE_ENV.forEach((k, i) => {
			if (saved[i] === undefined) delete process.env[k];
			else process.env[k] = saved[i];
		});
	}
}

for (const supabase of [false, true]) {
	const label = supabase ? "with Supabase env" : "without Supabase env";

	test(`OAuth consent page refuses every frame (${label})`, async () => {
		for (const path of ["/oauth/consent", "/oauth/consent?client_id=abc&response_type=code&state=s", "/host/link", "/host/link?t=x"]) {
			const res = await run(path, supabase);
			assert.equal(res.headers.get("x-frame-options"), "DENY", path);
			const csp = res.headers.get("content-security-policy") ?? "";
			assert.match(csp, /^frame-ancestors 'none';/, path);
			assert.equal(csp.match(/frame-ancestors/g)?.length, 1, path);
			// It is the default (pass-through) response, not an early return of its own.
			assert.equal(res.headers.get("x-middleware-next"), "1", path);
		}
	});

	test(`framing rules elsewhere (${label})`, async () => {
		// Pages: this site only.
		for (const path of ["/guest", "/login", "/host/linked", "/oauthx", "/connect/abc", "/team/invite/t"]) {
			const res = await run(path, supabase);
			assert.equal(res.headers.get("x-frame-options"), "SAMEORIGIN", path);
			assert.match(res.headers.get("content-security-policy") ?? "", /^frame-ancestors 'self';/, path);
		}
		// A WordPress site's public page may frame the editor; the site is not known here.
		const wp = await run("/host/editor", supabase);
		assert.equal(wp.headers.get("x-frame-options"), null);
		assert.doesNotMatch(wp.headers.get("content-security-policy") ?? "", /frame-ancestors/);
		// API routes set their own.
		for (const path of ["/api/oauth/authorize", "/api/oauth/consent"]) {
			const res = await run(path, supabase);
			assert.equal(res.headers.get("x-frame-options"), null, path);
			assert.equal(res.headers.get("content-security-policy"), null, path);
		}
		const ext = await run("/ext/media/editor/abc", supabase);
		assert.equal(ext.headers.get("x-frame-options"), null);
		assert.match(ext.headers.get("content-security-policy") ?? "", /^frame-ancestors https:\/\/\*\.gohighlevel\.com /);
	});
}

test("the consent headers sit on the response the session refresh writes its cookies to", () => {
	const src = readFileSync(join(process.cwd(), "lib/supabase/middleware.ts"), "utf8");
	const defaultResponse = src.lastIndexOf("const response = AppResponse.next({ request });");
	const headers = src.indexOf("applySecurityHeaders(response.headers, path);");
	const refresh = src.indexOf("await supabase.auth.getSession()");
	assert.ok(defaultResponse > 0 && headers > defaultResponse && refresh > headers);
	assert.doesNotMatch(src.slice(defaultResponse, headers), /return\b/, "no early return before the headers");
});
