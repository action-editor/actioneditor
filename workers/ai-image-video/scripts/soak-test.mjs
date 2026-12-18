/**
 * soak-test.mjs — Exercise the deployed worker's REST + fallback surfaces.
 *
 * Fires repeated TTS / STT / LLM / SVG (and optional render) calls against the
 * container's Container Gateway URL, tracking latency + error rates so you can
 * validate stability and capacity before flipping SALAD_FALLBACK_ENABLED on.
 *
 *   WORKER_ENDPOINT=https://<gateway-host> \
 *   WORKER_REST_KEY=<one of WORKER_REST_API_KEYS> \
 *   SOAK_USER_ID=<internal-user-id> \
 *   [SOAK_PIPELINE_ID=<pipeline-id>] [SOAK_ITERATIONS=10] [SOAK_CONCURRENCY=2] \
 *   [SOAK_RENDER=1] \
 *   node scripts/soak-test.mjs
 */

const endpoint = (process.env.WORKER_ENDPOINT || "").replace(/\/$/, "");
const restKey = process.env.WORKER_REST_KEY || "";
const userId = process.env.SOAK_USER_ID || "";
const pipelineId = process.env.SOAK_PIPELINE_ID || null;
const iterations = Number.parseInt(process.env.SOAK_ITERATIONS || "10", 10);
const concurrency = Number.parseInt(process.env.SOAK_CONCURRENCY || "2", 10);
const doRender = process.env.SOAK_RENDER === "1";

if (!endpoint || !restKey || !userId) {
	console.error("WORKER_ENDPOINT, WORKER_REST_KEY and SOAK_USER_ID are required");
	process.exit(1);
}

const stats = {};

function record(name, ms, ok, err) {
	const s = (stats[name] ??= { n: 0, ok: 0, fail: 0, total: 0, min: Infinity, max: 0, errors: {} });
	s.n++;
	s.total += ms;
	s.min = Math.min(s.min, ms);
	s.max = Math.max(s.max, ms);
	if (ok) s.ok++;
	else {
		s.fail++;
		if (err) s.errors[err] = (s.errors[err] ?? 0) + 1;
	}
}

async function call(name, path, body) {
	const t = Date.now();
	try {
		const res = await fetch(`${endpoint}${path}`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${restKey}` },
			body: JSON.stringify({ userId, ...body }),
		});
		const ms = Date.now() - t;
		const json = await res.json().catch(() => ({}));
		record(name, ms, res.ok, res.ok ? undefined : json.error || `http_${res.status}`);
		return { ok: res.ok, json, ms };
	} catch (e) {
		record(name, Date.now() - t, false, String(e?.message ?? e));
		return { ok: false, json: null };
	}
}

async function oneIteration(i) {
	const tts = await call("tts", "/v1/tts", { text: `Soak iteration ${i}. Testing text to speech.` });
	if (tts.ok && tts.json?.audioBase64) {
		await call("stt", "/v1/stt", { audioBase64: tts.json.audioBase64, mime: tts.json.mime });
	}
	await call("llm", "/v1/llm", { prompt: "Summarize the number 42 in five words.", maxTokens: 32 });
	await call("svg", "/v1/svg", {
		svg: { concept: "a rocket", settings: {}, theme: {} },
	});
	if (doRender && pipelineId) {
		await call("render", "/v1/tool/generate_run", { pipelineId, args: { pipelineId, mode: "one" } });
	}
}

async function runPool() {
	let next = 0;
	const workers = Array.from({ length: concurrency }, async () => {
		while (true) {
			const i = next++;
			if (i >= iterations) return;
			await oneIteration(i + 1);
			process.stdout.write(".");
		}
	});
	await Promise.all(workers);
}

async function main() {
	console.log(
		`[soak] ${iterations} iterations x concurrency ${concurrency} against ${endpoint}` +
			(doRender && pipelineId ? " (with render)" : ""),
	);
	const health = await fetch(`${endpoint}/readyz`).then((r) => r.json()).catch(() => null);
	console.log("[soak] readyz:", health);

	const t0 = Date.now();
	await runPool();
	console.log(`\n[soak] finished in ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

	for (const [name, s] of Object.entries(stats)) {
		console.log(
			`${name.padEnd(8)} n=${s.n} ok=${s.ok} fail=${s.fail} ` +
				`avg=${(s.total / s.n).toFixed(0)}ms min=${s.min}ms max=${s.max}ms` +
				(s.fail ? ` errors=${JSON.stringify(s.errors)}` : ""),
		);
	}
	const anyFail = Object.values(stats).some((s) => s.fail > 0);
	process.exit(anyFail ? 1 : 0);
}

main().catch((e) => {
	console.error("[soak] fatal:", e);
	process.exit(1);
});
