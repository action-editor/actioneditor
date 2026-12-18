/**
 * Who the desktop app's loopback asset server answers
 * (lib/desktop/asset-access.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { type AssetAccessInput, assetAccess, isPublicFilePath } from "../lib/desktop/asset-access";

const LOCAL = "http://127.0.0.1:47615";
const LIVE = "https://www.actioneditor.com";
const PORT = 51234;

function ask(over: Partial<AssetAccessInput>) {
	return assetAccess({
		host: `127.0.0.1:${PORT}`,
		origin: undefined,
		method: "GET",
		path: "/models/a/b.onnx",
		port: PORT,
		appOrigins: [LOCAL, LIVE],
		...over,
	});
}

const PRIVATE_ROUTES: Array<[string, string]> = [
	["GET", "/library/media/p1/m1"],
	["PUT", "/library/media/p1/m1"],
	["POST", "/stt"],
	["POST", "/media/to-mp4"],
	["POST", "/llm/v1/chat/completions"],
	["GET", "/llm/v1/models"],
	["GET", "/plugins/com.example/x/index.html"],
];

test("the Host header must be this server's own address", () => {
	for (const host of [
		"evil.example",
		`evil.example:${PORT}`,
		"127.0.0.1",
		"127.0.0.1:47615",
		`127.0.0.1.evil.example:${PORT}`,
		`[::1]:${PORT}`,
		`0.0.0.0:${PORT}`,
		"",
		undefined,
		null,
	]) {
		for (const origin of [undefined, LOCAL, LIVE, "null", "https://evil.example"]) {
			const a = ask({ host, origin });
			assert.equal(a.serve, false, `host ${host} origin ${origin}`);
			assert.equal(a.status, 403);
			assert.equal(a.caller, "bad-host");
			assert.deepEqual(a.headers, {});
		}
	}
});

test("127.0.0.1 and localhost on the server's port pass, in any letter case", () => {
	for (const host of [`127.0.0.1:${PORT}`, `localhost:${PORT}`, `LOCALHOST:${PORT}`, ` 127.0.0.1:${PORT} `]) {
		assert.equal(ask({ host }).serve, true, host);
	}
	assert.equal(ask({ host: "127.0.0.1:80", port: "80" }).serve, true);
});

test("each app origin is echoed, with the private-network header", () => {
	for (const origin of [LOCAL, LIVE]) {
		for (const [method, path] of [...PRIVATE_ROUTES, ["GET", "/models/x.bin"], ["GET", "/fonts/css"]] as Array<[string, string]>) {
			const a = ask({ origin, method, path });
			assert.equal(a.serve, true);
			assert.equal(a.caller, "app");
			assert.equal(a.headers["access-control-allow-origin"], origin);
			assert.equal(a.headers.vary, "origin");
			assert.equal(a.headers["access-control-allow-private-network"], "true");
			assert.equal(a.headers["access-control-allow-methods"], "GET,HEAD,POST,PUT,OPTIONS");
			assert.match(a.headers["access-control-allow-headers"], /authorization/);
			assert.equal(a.headers["access-control-expose-headers"], "*");
			assert.equal(a.headers["cross-origin-resource-policy"], "cross-origin");
		}
	}
});

test("an app origin's preflight gets the same answer", () => {
	const a = ask({ origin: LIVE, method: "OPTIONS", path: "/stt" });
	assert.equal(a.serve, true);
	assert.equal(a.headers["access-control-allow-origin"], LIVE);
	assert.equal(a.headers["access-control-allow-private-network"], "true");
});

test("nothing is ever answered with a wildcard origin", () => {
	for (const origin of [undefined, LOCAL, LIVE, "null", "https://evil.example"]) {
		for (const method of ["GET", "HEAD", "POST", "PUT", "OPTIONS"]) {
			for (const path of ["/models/x", "/fonts/css", "/stt", "/library/disk/abc"]) {
				assert.notEqual(ask({ origin, method, path }).headers["access-control-allow-origin"], "*");
			}
		}
	}
});

test("no Origin header: served, with no CORS headers, on every route", () => {
	for (const origin of [undefined, null, ""]) {
		for (const [method, path] of [...PRIVATE_ROUTES, ["GET", "/models/x.bin"], ["OPTIONS", "/stt"]] as Array<[string, string]>) {
			const a = ask({ origin, method, path });
			assert.equal(a.serve, true);
			assert.equal(a.caller, "no-origin");
			assert.equal(a.headers["access-control-allow-origin"], undefined);
			assert.equal(a.headers["access-control-allow-private-network"], undefined);
			// A <video> in the bundled editor (COEP: require-corp) needs this to show the file.
			assert.equal(a.headers["cross-origin-resource-policy"], "cross-origin");
			assert.equal(a.headers.vary, "origin");
		}
	}
});

test("Origin null reads the public files and nothing else", () => {
	for (const method of ["GET", "HEAD", "OPTIONS", "get"]) {
		for (const path of ["/models/onnx-community/x/model.onnx", "/fonts/css", "/fonts/files/Inter-400.ttf"]) {
			const a = ask({ origin: "null", method, path });
			assert.equal(a.serve, true, `${method} ${path}`);
			assert.equal(a.caller, "opaque");
			assert.equal(a.headers["access-control-allow-origin"], "null");
			assert.equal(a.headers["access-control-allow-methods"], "GET,HEAD");
			assert.equal(a.headers["access-control-allow-private-network"], undefined);
			assert.equal(a.headers.vary, "origin");
		}
	}
	for (const [method, path] of PRIVATE_ROUTES) {
		const a = ask({ origin: "null", method, path });
		assert.equal(a.serve, false, `${method} ${path}`);
		assert.equal(a.status, 403);
		assert.equal(a.headers["access-control-allow-origin"], undefined);
	}
	for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
		assert.equal(ask({ origin: "null", method, path: "/models/x.bin" }).serve, false, method);
	}
	// A preflight for a private route is refused too.
	assert.equal(ask({ origin: "null", method: "OPTIONS", path: "/stt" }).serve, false);
});

test("another web page gets no CORS headers, and 403 off the public files", () => {
	const others = [
		"https://evil.example",
		"http://127.0.0.1:3000",
		"http://localhost:47615",
		"https://actioneditor.com",
		"https://www.actioneditor.com.evil.example",
		"https://www.actioneditor.com:444",
		"http://www.actioneditor.com",
		"HTTPS://WWW.ACTIONEDITOR.COM",
		`http://127.0.0.1:${PORT}`,
		"file://",
		"NULL",
	];
	for (const origin of others) {
		for (const method of ["GET", "HEAD", "OPTIONS"]) {
			const a = ask({ origin, method, path: "/models/x.bin" });
			assert.equal(a.serve, true, `${origin} ${method}`);
			assert.equal(a.caller, "other");
			assert.deepEqual(a.headers, { vary: "origin" });
		}
		for (const [method, path] of PRIVATE_ROUTES) {
			const a = ask({ origin, method, path });
			assert.equal(a.serve, false, `${origin} ${method} ${path}`);
			assert.equal(a.status, 403);
			assert.deepEqual(a.headers, { vary: "origin" });
		}
		assert.equal(ask({ origin, method: "OPTIONS", path: "/library/media/p/m" }).serve, false);
		assert.equal(ask({ origin, method: "POST", path: "/fonts/css" }).serve, false);
	}
});

test("public file paths are the two prefixes, exactly", () => {
	assert.equal(isPublicFilePath("/models/a"), true);
	assert.equal(isPublicFilePath("/fonts/css"), true);
	assert.equal(isPublicFilePath("/models"), false);
	assert.equal(isPublicFilePath("/modelsx/a"), false);
	assert.equal(isPublicFilePath("/library/models/a"), false);
	assert.equal(isPublicFilePath("/"), false);
});
