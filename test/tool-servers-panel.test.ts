/**
 * The Settings "Tool servers" panel: its pure helpers (packages/actioneditor-editor/editor/tool-servers.ts),
 * where it is mounted, and its words in every language.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { LOCALES } from "../lib/i18n/locales";
import {
	EMPTY_TOOL_SERVER_FORM,
	readAddAnswer,
	readToolServer,
	readToolServerList,
	TOOL_SERVERS_PATH,
	TOOL_SERVERS_TEST_PATH,
	toolServerAddBody,
	toolServerErrorMessage,
} from "../packages/actioneditor-editor/editor/tool-servers";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

test("a server from the route is read as the card draws it; a broken entry is dropped", () => {
	const server = readToolServer({ id: "a", url: "https://mcp.vendor.example/mcp", authKind: "oauth", status: "needs_reconnect", toolCount: 4, lastError: "Refused." });
	assert.deepEqual(
		{ label: server?.label, host: server?.host, kind: server?.authKind, status: server?.status, tools: server?.toolCount, error: server?.lastError },
		{ label: "mcp.vendor.example", host: "mcp.vendor.example", kind: "oauth", status: "needs_reconnect", tools: 4, error: "Refused." },
	);
	assert.equal(readToolServer({ id: "a" }), null);
	assert.equal(readToolServer("nope"), null);
	assert.equal(readToolServer({ id: "a", url: "https://x.example/mcp", authKind: "magic", status: "odd" })?.authKind, "none");
	assert.equal(readToolServer({ id: "a", url: "https://x.example/mcp", status: "odd" })?.status, "ok");

	const list = readToolServerList({
		servers: [{ id: "a", url: "https://x.example/mcp" }, { id: "" }, 7],
		presets: [
			{ id: "higgsfield", label: "Higgsfield", url: "https://mcp.higgsfield.ai/mcp", authKind: "oauth" },
			{ id: "bad", label: "Bad", url: "http://plain.example/mcp" },
			{ id: "keyed", label: "Keyed", url: "https://x.example/mcp?key=1" },
		],
		max: 8,
	});
	assert.equal(list.servers.length, 1);
	assert.deepEqual(list.presets.map((p) => p.id), ["higgsfield"], "a preset that is not a clean https address is not offered");
	assert.equal(list.max, 8);
	assert.deepEqual(readToolServerList(null), { servers: [], presets: [], max: 0 });
});

test("the sign-in page from an add answer is opened only when it is https", () => {
	const server = { id: "a", url: "https://x.example/mcp" };
	assert.equal(readAddAnswer({ server, authorizeUrl: "https://auth.x.example/authorize?state=1" })?.authorizeUrl, "https://auth.x.example/authorize?state=1");
	for (const authorizeUrl of ["javascript:alert(1)", "http://auth.x.example/authorize", "data:text/html,x", "", undefined]) {
		assert.equal(readAddAnswer({ server, authorizeUrl })?.authorizeUrl, null, String(authorizeUrl));
	}
	assert.equal(readAddAnswer({ authorizeUrl: "https://auth.x.example/" }), null);
	assert.equal(toolServerErrorMessage({ error: "  That token was refused.  " }), "That token was refused.");
	assert.equal(toolServerErrorMessage({ error: 5 }), null);
});

test("the form sends only what the chosen sign-in uses, and names the first field that is wrong", () => {
	const typed = { ...EMPTY_TOOL_SERVER_FORM, label: " Mine ", url: " https://x.example/mcp ", token: " tok-123 ", headerName: " X-API-Key ", headerValue: " val " };
	assert.equal(EMPTY_TOOL_SERVER_FORM.authKind, "oauth");
	assert.deepEqual(toolServerAddBody({ ...typed, authKind: "oauth" }), { body: { label: "Mine", url: "https://x.example/mcp", authKind: "oauth" } });
	assert.deepEqual(toolServerAddBody({ ...typed, authKind: "none" }), { body: { label: "Mine", url: "https://x.example/mcp", authKind: "none" } });
	assert.deepEqual(toolServerAddBody({ ...typed, authKind: "bearer" }), { body: { label: "Mine", url: "https://x.example/mcp", authKind: "bearer", token: "tok-123" } });
	assert.deepEqual(toolServerAddBody({ ...typed, authKind: "header" }), {
		body: { label: "Mine", url: "https://x.example/mcp", authKind: "header", headerName: "X-API-Key", headerValue: "val" },
	});
	assert.deepEqual(toolServerAddBody({ ...typed, url: "http://x.example/mcp" }), { problem: { field: "url", problem: "not_https" } });
	assert.deepEqual(toolServerAddBody({ ...typed, url: "https://x.example/mcp?key=1" }), { problem: { field: "url", problem: "query" } });
	assert.deepEqual(toolServerAddBody({ ...typed, authKind: "bearer", token: "  " }), { problem: { field: "token" } });
	assert.deepEqual(toolServerAddBody({ ...typed, authKind: "header", headerName: "Host" }), { problem: { field: "headerName" } });
	assert.deepEqual(toolServerAddBody({ ...typed, authKind: "header", headerValue: "" }), { problem: { field: "headerValue" } });
});

test("the panel is beside AI accounts in the Keys window and on both settings pages, and talks to its own routes", () => {
	assert.equal(TOOL_SERVERS_PATH, "/api/user/tool-servers");
	assert.equal(TOOL_SERVERS_TEST_PATH, "/api/user/tool-servers/test");
	for (const path of ["app/api/user/tool-servers/route.ts", "app/api/user/tool-servers/test/route.ts", "app/api/user/tool-servers/oauth/callback/route.ts"]) {
		assert.ok(read(path).length > 0, path);
	}
	for (const path of ["packages/actioneditor-editor/editor/AccessHubPanel.tsx", "app/(embeds)/ext/settings/page.tsx"]) {
		assert.match(read(path), /<ToolServersPanel\b/, path);
	}
	const panel = read("packages/actioneditor-editor/editor/ToolServersPanel.tsx");
	assert.match(panel, /^"use client";/);
	assert.match(panel, /useTranslations\("toolServers"\)/);
	assert.match(panel, /type=\{shown \? "text" : "password"\}/, "a token is typed into a password field until Show is pressed");
	assert.match(panel, /openExternalUrl\(url\)/, "the sign-in page opens through the shared outside-link helper");
	assert.doesNotMatch(panel, /localStorage|sessionStorage/, "nothing typed here is kept in the browser");
});

test("every language has the panel's words, with the same placeholders and no em dashes", () => {
	const flat = (value: unknown, prefix = "", out: Record<string, string> = {}) => {
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			if (typeof v === "string") out[prefix + k] = v;
			else flat(v, `${prefix}${k}.`, out);
		}
		return out;
	};
	const holes = (s: string) => [...s.matchAll(/\{(\w+)/g)].map((m) => m[1]).sort();
	const en = flat(JSON.parse(read("lib/i18n/messages/en/toolServers.json")));
	assert.ok(Object.keys(en).length > 70);
	for (const locale of LOCALES) {
		const there = flat(JSON.parse(read(`lib/i18n/messages/${locale}/toolServers.json`)));
		assert.deepEqual(Object.keys(there), Object.keys(en), locale);
		for (const [key, value] of Object.entries(there)) {
			assert.ok(value.trim(), `${locale} ${key}`);
			assert.doesNotMatch(value, /—/, `${locale} ${key}`);
			assert.deepEqual(holes(value), holes(en[key]), `${locale} ${key}`);
		}
		assert.match(read(`lib/i18n/messages/${locale}/index.ts`), /toolServers/, locale);
	}
});
