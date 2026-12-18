/**
 * Phase 0: rented hosts never receive the app signing secret.
 * Pending mints authorizeUrl; the container cannot mint.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { mintAuthorizeUrl } from "../lib/fleet/authorize";

/** The install's own host boxes can open (WORKER_PAGE_ORIGIN); there is no built-in one. */
const PUBLIC_WORKER_PAGE_ORIGIN = "https://boxes.example.com";
import { mintWorkerToken, verifyWorkerToken } from "../lib/mcp/worker-auth";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("pending returns a pre-minted authorizeUrl per user", () => {
	const src = read("app/api/worker/pending/route.ts");
	assert.match(src, /mintAuthorizeUrl/);
	assert.match(src, /authorizeUrl/);
	assert.match(src, /mintArtifactUploadUrl/);
});

test("the artifact upload link outlives a twelve-line interview, and a refused upload fails the job", () => {
	const auth = read("lib/fleet/authorize.ts");
	const ttl = auth.match(/const ARTIFACT_TTL_MS = (.+);/)?.[1] ?? "0";
	// biome-ignore lint/security/noGlobalEval: the constant is a literal product in our own source
	assert.ok(Number(eval(ttl)) >= 4 * 60 * 60 * 1000, `artifact link lives ${ttl}`);
	const ctrl = read("workers/ai-image-video/src/controller.mjs");
	assert.match(ctrl, /if \(!result\) throw new Error\(uploadRefused\("interview"\)\)/);
	assert.match(ctrl, /if \(!url && bytes\?\.byteLength\) throw new Error\(uploadRefused\(job\.tool\)\)/);
});

test("pool.ensure requires authorizeUrl and will not mint", () => {
	const pool = read("workers/ai-image-video/src/context-pool.mjs");
	assert.match(pool, /authorizeUrl is required/);
	assert.doesNotMatch(pool, /buildAuthorizeUrl/);
});

test("assertConfig does not require WORKER_TOKEN_SECRET", () => {
	const cfg = read("workers/ai-image-video/src/config.mjs");
	assert.match(cfg, /function assertConfig/);
	assert.doesNotMatch(
		cfg.slice(cfg.indexOf("export function assertConfig")),
		/workerTokenSecret/,
	);
});

test("create_order env omits WORKER_TOKEN_SECRET and GHL_SHARED_SECRET", () => {
	const src = read("lib/fleet/env.ts");
	const fn = src.slice(src.indexOf("export function buildCreateOrderEnv"));
	const body = fn.slice(0, fn.indexOf("export function parseFleetEnv"));
	assert.doesNotMatch(body, /WORKER_TOKEN_SECRET/);
	assert.doesNotMatch(body, /GHL_SHARED_SECRET/);
	assert.match(body, /WORKER_GPU: "1"/);
	assert.match(body, /LIVESTREAM_ENABLED/);
	assert.doesNotMatch(body, /WORKER_TOKEN_SECRET/);
});

test("app-side worker tokens use only WORKER_TOKEN_SECRET", () => {
	const src = read("lib/mcp/worker-auth.ts");
	assert.doesNotMatch(src, /process\.env\.GHL_SHARED_SECRET/);
	assert.match(src, /process\.env\.WORKER_TOKEN_SECRET/);
	const saved = process.env.WORKER_TOKEN_SECRET;
	const savedPage = process.env.WORKER_PAGE_ORIGIN;
	process.env.WORKER_TOKEN_SECRET = "unit-test-secret";
	delete process.env.WORKER_PAGE_ORIGIN;
	try {
		// No WORKER_PAGE_ORIGIN: an unreachable base stays as it is, never someone else's host.
		assert.match(
			mintAuthorizeUrl({ userId: "u1", appBaseUrl: "https://my-app.vercel.app", instanceId: "m1" }) ?? "",
			/^https:\/\/my-app\.vercel\.app\/worker\/authorize\?/,
		);
		process.env.WORKER_PAGE_ORIGIN = PUBLIC_WORKER_PAGE_ORIGIN;
		const token = mintWorkerToken({ userId: "u1" });
		assert.ok(verifyWorkerToken(token));
		const url = mintAuthorizeUrl({
			userId: "u1",
			appBaseUrl: "https://app.example",
			instanceId: "m1",
		});
		assert.match(url ?? "", /\/worker\/authorize\?/);
		assert.match(url ?? "", /instanceId=m1/);
		assert.match(url ?? "", /^https:\/\/app\.example\//);
		const vercel = mintAuthorizeUrl({
			userId: "u1",
			appBaseUrl: "https://extensiblecontent.vercel.app",
			instanceId: "m1",
		});
		assert.match(vercel ?? "", new RegExp(`^${PUBLIC_WORKER_PAGE_ORIGIN}/worker/authorize`));
	} finally {
		if (saved === undefined) delete process.env.WORKER_TOKEN_SECRET;
		else process.env.WORKER_TOKEN_SECRET = saved;
		if (savedPage === undefined) delete process.env.WORKER_PAGE_ORIGIN;
		else process.env.WORKER_PAGE_ORIGIN = savedPage;
	}
});

test("artifact GET mints a Storage signed PUT so a 13MB GLB never hits Next", async () => {
	const route = read("app/api/worker/artifact/route.ts");
	assert.match(route, /export async function GET/);
	assert.match(route, /\.signUpload\(/);
	assert.match(route, /putUrl/);
	const up = read("workers/ai-image-video/src/artifact-upload.mjs");
	assert.match(up, /signed\.putUrl/);
	assert.match(up, /method: "PUT"/);
	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /uploadJobArtifact/);
	assert.doesNotMatch(controller, /job\.uploadUrl && bytes/);
	const { artifactSignUrl } = await import("../workers/ai-image-video/src/artifact-upload.mjs");
	const signed = artifactSignUrl("https://app.example/api/worker/artifact?token=abc", "model/gltf-binary");
	assert.match(signed, /ext=glb/);
	// The interview captions name srt on the upload URL; the sign URL keeps it.
	const srt = artifactSignUrl("https://app.example/api/worker/artifact?token=abc&part=captions&ext=srt", "application/x-subrip");
	assert.match(srt, /ext=srt/);
	assert.match(artifactSignUrl("https://app.example/api/worker/artifact?token=abc", "application/x-subrip"), /ext=srt/);
	assert.match(artifactSignUrl("https://app.example/api/worker/artifact?token=abc&ext=bin", "image/png"), /ext=png/);
});

test("Salad container group templates do not ship the signing secret", () => {
	const src = [read("workers/transcribe/salad-container-group.json")].join("\n");
	assert.doesNotMatch(src, /WORKER_TOKEN_SECRET/);
	assert.doesNotMatch(src, /GHL_SHARED_SECRET/);
	assert.doesNotMatch(src, /WORKER_DEFAULT_USER_ID/);
});
