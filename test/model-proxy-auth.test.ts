/**
 * /api/model-proxy is a download proxy for huggingface.co that worker boxes use
 * (workers/ai-image-video/src/model-mirror.mjs sends `x-model-proxy-token`).
 * It refuses everything until MODEL_PROXY_TOKEN (or SALAD_CONTROL_TOKEN) is
 * set, and then only serves a request carrying that token.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AppRequest } from "@/src/web/http";
import { GET } from "../app/api/model-proxy/[...path]/route";

const KEYS = ["MODEL_PROXY_TOKEN", "SALAD_CONTROL_TOKEN"] as const;
const PATH = ["org", "model", "resolve", "main", "config.json"];

async function call(env: Partial<Record<(typeof KEYS)[number], string>>, header?: string) {
	const saved = KEYS.map((k) => process.env[k]);
	const realFetch = globalThis.fetch;
	const fetched: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		fetched.push(String(input));
		return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
	}) as typeof fetch;
	for (const k of KEYS) {
		if (env[k] === undefined) delete process.env[k];
		else process.env[k] = env[k];
	}
	try {
		const req = new AppRequest(`https://app.test/api/model-proxy/${PATH.join("/")}`, {
			headers: header === undefined ? {} : { "x-model-proxy-token": header },
		});
		const res = await GET(req, { params: Promise.resolve({ path: PATH }) });
		return { res, fetched };
	} finally {
		globalThis.fetch = realFetch;
		KEYS.forEach((k, i) => {
			if (saved[i] === undefined) delete process.env[k];
			else process.env[k] = saved[i];
		});
	}
}

test("no token configured: refused with 503 naming the variable, nothing fetched", async () => {
	const { res, fetched } = await call({}, "anything");
	assert.equal(res.status, 503);
	assert.match(await res.text(), /MODEL_PROXY_TOKEN/);
	assert.deepEqual(fetched, []);
});

test("a missing or wrong token is refused", async () => {
	for (const header of [undefined, "", "wrong", "s3cret-but-longer"]) {
		const { res, fetched } = await call({ MODEL_PROXY_TOKEN: "s3cret" }, header);
		assert.equal(res.status, 401, String(header));
		assert.deepEqual(fetched, []);
	}
});

test("the right token is served, from MODEL_PROXY_TOKEN or else SALAD_CONTROL_TOKEN", async () => {
	const own = await call({ MODEL_PROXY_TOKEN: "s3cret", SALAD_CONTROL_TOKEN: "other" }, "s3cret");
	assert.equal(own.res.status, 200);
	assert.deepEqual(own.fetched, [`https://huggingface.co/${PATH.join("/")}`]);
	const salad = await call({ SALAD_CONTROL_TOKEN: "other" }, "other");
	assert.equal(salad.res.status, 200);
	// MODEL_PROXY_TOKEN wins when both are set.
	assert.equal((await call({ MODEL_PROXY_TOKEN: "s3cret", SALAD_CONTROL_TOKEN: "other" }, "other")).res.status, 401);
});

test("the compare is constant time", () => {
	const src = readFileSync(join(process.cwd(), "app/api/model-proxy/[...path]/route.ts"), "utf8");
	assert.match(src, /timingSafeEqual/);
	assert.doesNotMatch(src, /=== token/);
});
