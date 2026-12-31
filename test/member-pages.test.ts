/**
 * member-pages.test.ts: members' own pages at /u/<handle>.
 * Page names have one shape and
 * keep the site's words free; a member page only takes the member's blocks;
 * the database answers who holds a name and only the server may ask it; the
 * routes check who is asking; the text is there in every language.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { schemaFunction, schemaHasRls, schemaIndex, schemaPrivileges, schemaTable, schemaTableStatements } from "./helpers/schema-sql";
import { LOCALES } from "../lib/i18n/locales";
import { HANDLE_PATTERN, handleProblem, normalizeHandle, RESERVED_HANDLES, suggestHandle } from "../lib/pages/handles";
import { MEMBER_KIND, sanitizePageBlocks } from "../lib/pages/kinds";
import { PageInputError } from "../lib/pages/types";
import { parseSiteSetting, SITE_SETTING_DEFAULTS } from "../lib/site/settings";
import { callRoute, TEST_SUPABASE_URL } from "./helpers/route-call";
import { onSite } from "./helpers/site-setup";

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const json = (p: string) => JSON.parse(src(p)) as Record<string, unknown>;

test("page names: typed text becomes one shape", () => {
	assert.equal(normalizeHandle("  María López "), "maria-lopez");
	assert.equal(normalizeHandle("Hello__World!!"), "hello-world");
	assert.equal(normalizeHandle("-a-"), "a");
	assert.equal(normalizeHandle("x".repeat(40)).length, 30);
	assert.equal(suggestHandle("Al", "jo.smith@example.com"), "jo-smith");
	assert.equal(suggestHandle(null, null), "");
	// Never a name it would then refuse: support@… offers nothing, a reserved name falls back to the email's.
	assert.equal(suggestHandle(null, "support@example.com"), "");
	assert.equal(suggestHandle("Admin", "joe@example.com"), "joe");
	assert.equal(suggestHandle("Pricing", "jo.smith@example.com", ["pricing"]), "jo-smith");
});

test("page names: too short, too long, odd characters and the site's words are refused", () => {
	assert.equal(handleProblem("ab"), "short");
	assert.equal(handleProblem("a".repeat(31)), "long");
	assert.equal(handleProblem("a--b"), "characters");
	assert.equal(handleProblem("-ab"), "characters");
	assert.equal(handleProblem("Abc"), "characters");
	for (const word of ["admin", "support", "api", "login"]) assert.equal(handleProblem(word), "reserved", word);
	assert.equal(handleProblem("pricing", ["pricing"]), "reserved");
	assert.equal(handleProblem("maria-lopez"), null);
	for (const word of RESERVED_HANDLES) assert.equal(word, word.toLowerCase());
	// The database's check and ours agree.
	assert.ok(
		schemaTable("handles").includes(`CONSTRAINT "handles_handle_check" CHECK (("handle" ~ '${HANDLE_PATTERN.source}'::"text"))`),
		"the table checks the same pattern",
	);
});

test("a member page takes only the member's block types, and no editor", () => {
	assert.deepEqual([...MEMBER_KIND.required], []);
	assert.ok(!MEMBER_KIND.blockTypes.includes("editor"));
	const ok = sanitizePageBlocks(MEMBER_KIND, [{ id: "t1", type: "text", props: { text: "Hi" } }]);
	assert.equal(ok.length, 1);
	assert.throws(() => sanitizePageBlocks(MEMBER_KIND, [{ id: "e1", type: "editor", props: {} }]), PageInputError);
	assert.throws(() => sanitizePageBlocks(MEMBER_KIND, [{ id: "h1", type: "hero", props: {} }]), PageInputError);
	const many = Array.from({ length: MEMBER_KIND.maxBlocks + 1 }, (_, i) => ({ id: `t${i}`, type: "text", props: { text: "x" } }));
	assert.throws(() => sanitizePageBlocks(MEMBER_KIND, many), PageInputError);
});

test("site settings: member pages on by default, reserved words checked", () => {
	assert.equal(SITE_SETTING_DEFAULTS.memberPages, true);
	assert.deepEqual(SITE_SETTING_DEFAULTS.reservedHandles, []);
	assert.equal(parseSiteSetting("memberPages", "yes"), undefined);
	assert.deepEqual(parseSiteSetting("reservedHandles", [" Pricing ", "pricing", "careers"]), ["pricing", "careers"]);
	assert.equal(parseSiteSetting("reservedHandles", ["has space"]), undefined);
});

test("the database: tables locked to the server, one current name each, claims only through the server", () => {
	for (const table of ["handles", "page_reports"]) {
		assert.ok(schemaHasRls(table), `row level security on ${table}`);
		assert.doesNotMatch(schemaTableStatements(table), /CREATE POLICY/);
	}
	assert.match(schemaIndex("handles_one_current"), /^CREATE UNIQUE INDEX "handles_one_current" ON "public"\."handles" USING "btree" \("user_id"\) WHERE /);
	// Nobody but the server's role is granted the claim.
	assert.equal(
		schemaPrivileges("claim_handle"),
		[
			'REVOKE ALL ON FUNCTION "public"."claim_handle"("p_user" "uuid", "p_handle" "text") FROM PUBLIC;',
			'GRANT ALL ON FUNCTION "public"."claim_handle"("p_user" "uuid", "p_handle" "text") TO "service_role";',
		].join("\n"),
	);
	const claim = schemaFunction("claim_handle");
	assert.match(claim, /LANGUAGE "plpgsql" SECURITY DEFINER\n\s+SET "search_path" TO /);
});

test("routes: member routes need a session, the admin route the site's owner, reports are rate limited", () => {
	const mine = src("app/api/pages/mine/route.ts");
	assert.equal(mine.match(/getSessionUserForRequest\(request\)/g)?.length, 2, "GET and POST both check the session");
	assert.match(mine, /guestCheckoutRateLimited/);
	const report = src("app/api/pages/report/route.ts");
	assert.match(report, /guestCheckoutRateLimited/);
	const admin = src("app/api/pages/admin/route.ts");
	assert.ok((admin.match(/siteOwnerForRequest\(request\)/g)?.length ?? 0) >= 2, "GET and POST both check the owner");
	assert.match(admin, /case "release":/);
	assert.match(src("lib/pages/member.ts"), /input !== handle && row.status !== "old"\) return \{ kind: "redirect", to: handle \}/);
	assert.match(src("lib/pages/member.ts"), /idempotencyKey: `page-report:\$\{handle\}:\$\{day\}/);
	for (const route of ["mine", "report"]) {
		assert.ok(src(`src/routes/api/pages/${route}/index.ts`).length > 0, `TanStack wrapper for ${route}`);
	}
	assert.match(src("src/routeTree.gen.ts"), /'\/u\/\$handle'/);
	assert.match(src("lib/site/forward-hosts.ts"), /\t"u",\n/);
});

test("text: Settings → My page and the public page in every language", () => {
	const en = json("lib/i18n/messages/en/editorSettings.json");
	const keys = (o: unknown, at = ""): string[] =>
		o && typeof o === "object" ? Object.entries(o).flatMap(([k, v]) => keys(v, at ? `${at}.${k}` : k)) : [at];
	const want = keys((en as { myPage: unknown }).myPage);
	assert.ok(want.length > 40);
	for (const locale of LOCALES) {
		const settings = json(`lib/i18n/messages/${locale}/editorSettings.json`) as { tabs: Record<string, string>; myPage: unknown };
		assert.ok(settings.tabs.myPage, `${locale} tab`);
		assert.deepEqual(keys(settings.myPage).sort(), [...want].sort(), `${locale} myPage keys`);
		const pub = json(`lib/i18n/messages/${locale}/publicPages.json`) as { memberPage?: Record<string, string> };
		assert.ok(pub.memberPage?.report && pub.memberPage.unavailableTitle, `${locale} public page`);
	}
	// Every block and field a member can use has a name in the panel's text.
	const blocks = (en as { myPage: { blocks: Record<string, Record<string, string>> } }).myPage.blocks;
	for (const type of MEMBER_KIND.blockTypes) assert.ok(blocks[type]?._name, `${type} name`);
});

test("a report's email to the site's owner leads to the site, never to the address the person reporting wrote into the request", async () => {
	const env = { PUBLIC_SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: "service", GHL_SHARED_SECRET: "test-secret", RESEND_API_KEY: "re_test", AUTH_EMAIL_FROM: "help@example.org", ADMIN_EMAILS: "owner@example.org" };
	const before = Object.keys(env).map((name) => [name, process.env[name]] as const);
	const realFetch = globalThis.fetch;
	const emails: { to: string[]; text: string; html: string }[] = [];
	Object.assign(process.env, env);
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.host === "api.resend.com") {
			emails.push(JSON.parse(String(init?.body)));
			return Response.json({ id: "mail" });
		}
		assert.equal(url.origin, TEST_SUPABASE_URL);
		return Response.json(url.pathname.endsWith("/handles") ? [{ user_id: "0a000000-0000-4000-8000-0000000000aa", page_id: null, status: "active" }] : []);
	}) as typeof fetch;
	const { POST } = await import("../app/api/pages/report/route");
	const report = async (reason: string) => {
		assert.equal((await callRoute(POST, "/api/pages/report", { method: "POST", headers: { host: "evil.example" }, body: { handle: "maria", reason } })).status, 200);
		const [mail] = emails.splice(0);
		assert.deepEqual([mail.to].flat(), ["owner@example.org"]);
		assert.doesNotMatch(`${mail.text}${mail.html}`, /evil/);
		return mail;
	};
	try {
		await onSite({ env: { PUBLIC_APP_URL: "https://video.example.com" } }, async () => {
			const mail = await report("Spam");
			assert.match(mail.html, /<a href="https:\/\/video\.example\.com\/admin\?tab=pages">/);
			assert.match(mail.html, /<a href="https:\/\/video\.example\.com\/u\/maria">/);
		});
		// No address named: the email still comes and says which page and where to look.
		await onSite({}, async () => {
			const mail = await report("Spam");
			assert.doesNotMatch(mail.html, /<a /);
			assert.match(mail.text, /\/u\/maria:[\s\S]*Admin → Pages: \/admin\?tab=pages/);
		});
	} finally {
		globalThis.fetch = realFetch;
		for (const [name, value] of before) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});
