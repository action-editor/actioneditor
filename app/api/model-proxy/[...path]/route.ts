import { createHash, timingSafeEqual } from "node:crypto";
import type { AppRequest } from "@/src/web/http";
import restricted from "@/third-party/restricted-models.json";

/** Files whose licenses forbid hosting or re-serving them (third-party/restricted-models.json). */
const RESTRICTED = restricted.patterns.map((p) => new RegExp(p.pattern, "i"));

/**
 * GET /api/model-proxy/<repo>/resolve/<rev>/<file>
 *
 * Streams model files from Hugging Face through the app's own egress. The
 * SaladCloud worker's datacenter IP is intermittently 403'd by huggingface.co,
 * but Vercel's IP is not — so the headless browser's HF requests are rewritten
 * to this proxy (see workers/ai-image-video/src/hf-cache.mjs) for any model that isn't
 * baked into the image (non-default LLMs, custom user GGUF URLs, etc.).
 *
 * Hardened: the upstream host is hardcoded to huggingface.co (not an open
 * proxy), and a matching `x-model-proxy-token` header is required (the boxes
 * send MODEL_PROXY_TOKEN, else SALAD_CONTROL_TOKEN, workers/ai-image-video/src/
 * model-mirror.mjs), compared in constant time, so it can't be abused for
 * bandwidth. With neither variable set it refuses every request (503 naming
 * the variable): an install that never set one does not serve as anyone's
 * download proxy.
 */

// Large GGUFs can take a while to stream; allow the max on your plan.
export const maxDuration = 300;

const HF_BASE = "https://huggingface.co";

function proxyToken(): string | undefined {
	return process.env.MODEL_PROXY_TOKEN || process.env.SALAD_CONTROL_TOKEN || undefined;
}

/** Constant-time compare: both sides hashed first so their lengths never matter (as lib/cron/auth.ts). */
function sameSecret(given: string, expected: string): boolean {
	const a = createHash("sha256").update(given).digest();
	const b = createHash("sha256").update(expected).digest();
	return timingSafeEqual(a, b);
}

/** The refusal to send, or null when the request may be served. */
function refusal(req: AppRequest): Response | null {
	const token = proxyToken();
	if (!token) {
		return new Response("MODEL_PROXY_TOKEN is not set. The model proxy refuses every request until it is.", { status: 503 });
	}
	if (!sameSecret(req.headers.get("x-model-proxy-token") ?? "", token)) {
		return new Response("unauthorized", { status: 401 });
	}
	return null;
}

export async function GET(
	req: AppRequest,
	ctx: { params: Promise<{ path: string[] }> },
): Promise<Response> {
	const refused = refusal(req);
	if (refused) return refused;

	const { path } = await ctx.params;
	const rel = (path ?? []).map((p) => encodeURIComponent(p)).join("/");
	if (!rel) return new Response("bad request", { status: 400 });
	const plain = (path ?? []).join("/");
	if (RESTRICTED.some((re) => re.test(plain))) {
		return new Response("this model's license does not allow it to be served from here", { status: 451 });
	}

	const search = req.nextUrl.search || "";
	const target = `${HF_BASE}/${rel}${search}`;

	// Forward Range so partial fetches (if any) still work.
	const range = req.headers.get("range");
	const upstream = await fetch(target, {
		redirect: "follow",
		headers: range ? { Range: range } : undefined,
	});

	if (!upstream.ok && upstream.status !== 206) {
		return new Response(`upstream ${upstream.status}`, { status: upstream.status });
	}

	const headers = new Headers();
	const copy = (h: string) => {
		const v = upstream.headers.get(h);
		if (v) headers.set(h, v);
	};
	copy("content-type");
	copy("content-length");
	copy("content-range");
	copy("accept-ranges");
	copy("etag");
	headers.set("cache-control", "public, max-age=31536000, immutable");

	return new Response(upstream.body, { status: upstream.status, headers });
}
