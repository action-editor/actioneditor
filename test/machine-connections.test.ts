/**
 * The machines' own connections (workers/gpu-panel/connections.mjs): Action
 * Editor sign-in with PKCE, HighLevel and S3 saves, against fake services.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createConnections, parseMcpResult, safeName, signS3Put } from "../workers/gpu-panel/connections.mjs";

function tmp() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "conn-"));
}

function fileWith(text: string) {
	const dir = tmp();
	const file = path.join(dir, "f.bin");
	fs.writeFileSync(file, text);
	return file;
}

type Call = { url: string; init: RequestInit & { duplex?: string } };

test("Action Editor: registers once, PKCE S256, trades the code, refreshes, then uploads through MCP", async () => {
	const calls: Call[] = [];
	let clock = 1_000_000;
	const fetchImpl = async (url: string, init: RequestInit = {}) => {
		calls.push({ url, init });
		if (url.endsWith("/api/oauth/register")) {
			const body = JSON.parse(String(init.body));
			assert.deepEqual(body.redirect_uris, ["https://1.2.3.4/__ae/connect/actioneditor/callback"]);
			assert.equal(body.token_endpoint_auth_method, "none");
			return Response.json({ client_id: "cl_1" }, { status: 201 });
		}
		if (url.endsWith("/api/oauth/token")) {
			const form = new URLSearchParams(String(init.body));
			if (form.get("grant_type") === "authorization_code") {
				assert.equal(form.get("code"), "the-code");
				assert.ok((form.get("code_verifier") || "").length >= 43);
				return Response.json({ access_token: "ae_at_1", refresh_token: "rt_1", expires_in: 3600 });
			}
			assert.equal(form.get("refresh_token"), "rt_1");
			return Response.json({ access_token: "ae_at_2", refresh_token: "rt_2", expires_in: 3600 });
		}
		if (url.endsWith("/api/mcp")) {
			assert.equal(new Headers(init.headers).get("authorization"), "Bearer ae_at_2");
			const { params } = JSON.parse(String(init.body));
			if (params.name === "source_upload_url") {
				return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent: { uploadUrl: "https://store/put", fileUrl: "https://store/f.mp4", projectId: "p1" } } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
			}
			assert.equal(params.name, "source_add_from_url");
			assert.equal(params.arguments.mediaType, "video");
			return Response.json({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: JSON.stringify({ fileUrl: "https://lib/f.mp4" }) }] } });
		}
		if (url === "https://store/put") {
			assert.equal(init.method, "PUT");
			return new Response("", { status: 200 });
		}
		throw new Error(`unexpected ${url}`);
	};
	// The site comes from the machine's build (EC_APP_ORIGIN); there is no built-in one.
	const c = createConnections(tmp(), { fetchImpl: fetchImpl as typeof fetch, now: () => clock, origin: "https://www.actioneditor.com" });
	const to = new URL(await c.actionEditorStart("https://1.2.3.4/__ae/connect/actioneditor/callback"));
	assert.equal(to.origin + to.pathname, "https://www.actioneditor.com/api/oauth/authorize");
	assert.equal(to.searchParams.get("code_challenge_method"), "S256");
	await assert.rejects(c.actionEditorFinish(new URLSearchParams({ state: "wrong", code: "x" })), /expired/);
	await c.actionEditorFinish(new URLSearchParams({ state: to.searchParams.get("state") || "", code: "the-code" }));
	// The verifier sent with the code matches the challenge sent to authorize.
	const tokenCall = calls.find((x) => x.url.endsWith("/api/oauth/token"));
	const verifier = new URLSearchParams(String(tokenCall?.init.body)).get("code_verifier") || "";
	assert.equal(createHash("sha256").update(verifier).digest("base64url"), to.searchParams.get("code_challenge"));
	assert.equal(c.summaries().find((s) => s.provider === "actioneditor")?.ready, true);
	clock += 2 * 3600_000; // the access token has expired: it refreshes
	const saved = await c.saveFile("actioneditor", { filePath: fileWith("video"), name: "clip.mp4", type: "video/mp4" });
	assert.equal(saved.url, "https://lib/f.mp4");
	// A second start reuses the registered client.
	await c.actionEditorStart("https://1.2.3.4/__ae/connect/actioneditor/callback");
	assert.equal(calls.filter((x) => x.url.endsWith("/register")).length, 1);
});

test("HighLevel: checks the token and location, then uploads to the location's Media Library", async () => {
	let sent: Call | null = null;
	const c = createConnections(tmp(), {
		fetchImpl: (async (url: string, init: RequestInit) => {
			sent = { url, init };
			return Response.json({ fileId: "m1", url: "https://ghl/m1.png" });
		}) as typeof fetch,
	});
	assert.throws(() => c.setHighLevel({ token: "abc", locationId: "loc12345678" }), /pit-/);
	c.setHighLevel({ token: "pit-1234567890abcdef", locationId: "AbCdEf1234567890" });
	const out = await c.saveFile("highlevel", { filePath: fileWith("png"), name: "a.png", type: "image/png" });
	assert.equal(out.url, "https://ghl/m1.png");
	const call = sent as unknown as Call;
	const u = new URL(call.url);
	assert.equal(u.pathname, "/medias/upload-file");
	assert.equal(u.searchParams.get("altId"), "AbCdEf1234567890");
	assert.equal(new Headers(call.init.headers).get("authorization"), "Bearer pit-1234567890abcdef");
	assert.equal(new Headers(call.init.headers).get("version"), "2021-07-28");
	assert.ok(call.init.body instanceof FormData);
	assert.equal((call.init.body as FormData).get("hosted"), "false");
});

test("S3: SigV4 PUT with the instance role's keys from IMDSv2", async () => {
	let put: Call | null = null;
	const c = createConnections(tmp(), {
		now: () => Date.UTC(2026, 10, 27, 1, 2, 3),
		fetchImpl: (async (url: string, init: RequestInit) => {
			if (url.endsWith("/latest/api/token")) return new Response("imds-token");
			if (url.endsWith("/security-credentials/")) return new Response("ec2-role\n");
			if (url.endsWith("/security-credentials/ec2-role")) return Response.json({ AccessKeyId: "AKIA1", SecretAccessKey: "s", Token: "tok" });
			put = { url, init };
			return new Response("", { status: 200 });
		}) as typeof fetch,
	});
	assert.throws(() => c.setS3({ bucket: "My_Bucket", region: "us-east-1" }), /bucket/);
	assert.throws(() => c.setS3({ bucket: "my-bucket", region: "us-east-1", accessKeyId: "AKIA" }), /both/);
	c.setS3({ bucket: "my-bucket", region: "us-east-1", prefix: "exports" });
	const out = await c.saveFile("s3", { filePath: fileWith("hello"), name: "a b.mp4", type: "video/mp4" });
	assert.equal(out.url, "s3://my-bucket/exports/a b.mp4");
	const call = put as unknown as Call;
	assert.equal(call.url, "https://my-bucket.s3.us-east-1.amazonaws.com/exports/a%20b.mp4");
	const h = new Headers(call.init.headers);
	assert.equal(h.get("x-amz-security-token"), "tok");
	assert.equal(h.get("x-amz-content-sha256"), "UNSIGNED-PAYLOAD");
	assert.match(h.get("authorization") || "", /^AWS4-HMAC-SHA256 Credential=AKIA1\/20261127\/us-east-1\/s3\/aws4_request, SignedHeaders=content-length;content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/);
});

test("the signature is deterministic and changes with the secret", () => {
	const base = { host: "b.s3.us-east-1.amazonaws.com", path: "/k", region: "us-east-1", type: "text/plain", size: 5, date: new Date(Date.UTC(2026, 0, 1)) };
	const a = signS3Put({ ...base, creds: { accessKeyId: "A", secretAccessKey: "x", sessionToken: "" } });
	const b = signS3Put({ ...base, creds: { accessKeyId: "A", secretAccessKey: "x", sessionToken: "" } });
	const d = signS3Put({ ...base, creds: { accessKeyId: "A", secretAccessKey: "y", sessionToken: "" } });
	assert.equal(a.Authorization, b.Authorization);
	assert.notEqual(a.Authorization, d.Authorization);
	assert.equal(a["x-amz-date"], "20260101T000000Z");
});

test("names and MCP replies", () => {
	assert.equal(safeName("../a/b\u0001.mp4"), "_a_b_.mp4".replace(/^_/, "_"));
	assert.equal(safeName(""), "file");
	assert.deepEqual(parseMcpResult(JSON.stringify({ result: { structuredContent: { a: 1 } } })), { a: 1 });
	assert.throws(() => parseMcpResult(JSON.stringify({ result: { isError: true, content: [{ type: "text", text: "no quota" }] } })), /no quota/);
});

test("secrets stay in one file only the machine's user can read, and summaries hold none", () => {
	const dir = tmp();
	const c = createConnections(dir);
	c.setHighLevel({ token: "pit-1234567890abcdef", locationId: "AbCdEf1234567890" });
	const mode = fs.statSync(path.join(dir, "connections.json")).mode & 0o777;
	assert.equal(mode, 0o600);
	assert.ok(!JSON.stringify(c.summaries()).includes("pit-"));
});

test("both machines offer the connections: the AI panel's routes and Save buttons, the editor's settings and export buttons", () => {
	const panel = fs.readFileSync("workers/gpu-panel/gpu-panel.mjs", "utf8");
	assert.match(panel, /path === "\/api\/connect\/actioneditor"\) return send\(res, 200, \{ url: await connections\.actionEditorStart\(`\$\{origin\}\/api\/connect\/actioneditor\/callback`\)/);
	assert.match(panel, /\/\^\\\/api\\\/\(\?:v1\\\/\)\?jobs\\\/\(\[a-f0-9\]\+\)\\\/save\$\//);
	assert.match(panel, /setInterval\(\(\) => void autoSaveSweep\(\), 15_000\)/);
	const html = fs.readFileSync("workers/gpu-panel/gpu-panel.html", "utf8");
	assert.match(html, /<section data-host="aws" hidden id="connections-section">/);
	assert.match(html, /data-save-job=/);
	const server = fs.readFileSync("workers/aws/editor/server.ts", "utf8");
	assert.match(server, /p === "\/__ae\/save" && req\.method === "POST"/);
	const modal = fs.readFileSync("packages/actioneditor-editor/editor/ExportCompleteModal.tsx", "utf8");
	assert.match(modal, /<MachineSaveButtons blob=\{blob\} filename=\{filename\} \/>/);
});
