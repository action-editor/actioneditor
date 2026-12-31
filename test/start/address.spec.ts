import { expect, test } from "@playwright/test";

/**
 * The site's address on a server of one's own, behind a proxy that ends https: the browser asked by
 * https, the request reaches this server by http, and the proxy says so (src/server.ts). The build
 * these tests start names no address, so the site is at the one it is asked at.
 */
const PROXY = { host: "video.example.com", "x-forwarded-proto": "https" };

test("behind a proxy that ends https, the addresses it gives an app and a reader are the browser's", async ({ request }) => {
	const site = await (await request.get("/.well-known/action-editor", { headers: PROXY })).json();
	expect(site.api).toBe("https://video.example.com");
	expect(site.oauth.authorize).toBe("https://video.example.com/api/oauth/authorize");

	const guide = await (await request.get("/mcp/docs/overview", { headers: PROXY })).text();
	expect(guide).toContain("https://video.example.com/api/mcp");
	expect(guide).not.toContain("http://video.example.com");
	expect(guide).not.toContain("actioneditor.com/api/mcp");
});

test("what is sent through such a proxy arrives whole", async ({ request }) => {
	const asked = { jsonrpc: "2.0", id: "sent through a proxy", method: "initialize" };
	const answer = await request.post("/api/mcp", { headers: { ...PROXY, accept: "application/json, text/event-stream" }, data: asked });
	expect((await answer.json()).id).toBe(asked.id);
});

test("the next request is answered with its own address, whatever the last one was asked at", async ({ request }) => {
	await request.get("/mcp/docs/overview", { headers: { ...PROXY, host: "other.example.net" } });
	const guide = await (await request.get("/mcp/docs/overview", { headers: PROXY })).text();
	expect(guide).toContain("https://video.example.com/api/mcp");
	expect(guide).not.toContain("other.example.net");
});
