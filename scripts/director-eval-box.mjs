#!/usr/bin/env node
/**
 * The Director fixtures against the box model (Qwen 3.8 27B, or the 9B when
 * that is the box that answers), through the same `director_ask` queue the
 * chat uses. One scoreboard with test/browser/director-4b.spec.ts, so the 27B
 * and the 4B are measured on the same requests.
 *
 *   node scripts/director-eval-box.mjs <userId> [--only id,id] [--profile box]
 *
 * Needs .env.local (Supabase service key) and a box that picks up director_ask.
 * Local only; gpu-tests.yml targets the deployed app, not this.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "dotenv";

config({ path: ".env.local" });

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(here, "..", "test", "browser", "fixtures", "director-requests.json");

function arg(name, fallback) {
	const at = process.argv.indexOf(name);
	return at >= 0 ? process.argv[at + 1] : fallback;
}

async function main() {
	const userId = process.argv[2];
	if (!userId || userId.startsWith("--")) {
		throw new Error("usage: director-eval-box.mjs <userId> [--only id,id] [--profile box]");
	}
	const only = (arg("--only", "") || "").split(",").filter(Boolean);
	const profile = arg("--profile", "box");
	const { createRequire } = await import("node:module");
	const require = createRequire(import.meta.url);
	require("tsx/cjs");
	const { getServiceSupabase } = require("../lib/supabase/service");
	const { detectIntent } = require("../lib/ai-director/intent");
	const { writeSlideDeck, deckTargetSeconds, deckLengthFromAnswer } = require("../lib/ai-director/slide-deck");
	const { buildPatchPrompt } = require("../lib/ai-director/storyboard-flow");
	const { applyPatch, PATCH_SCHEMA, validatePatch } = require("../lib/ai-director/storyboard-schema");
	const { completeStructuredWith } = require("../lib/ai-director/structured");

	const supabase = getServiceSupabase();
	let calls = 0;
	const complete = async (step) => {
		calls++;
		const { data: row, error } = await supabase
			.from("mcp_jobs")
			.insert({
				user_id: userId,
				tool: "director_ask",
				args: {
					prompt: step.prompt.slice(0, 12000),
					systemPrompt: (step.systemPrompt ?? "").slice(0, 12000),
					maxTokens: step.maxTokens ?? 480,
					temperature: step.temperature ?? 0.4,
					thinking: false,
					...(step.schema ? { schema: step.schema } : {}),
					__workerOnly: true,
				},
				status: "pending",
			})
			.select("id")
			.single();
		if (error || !row) throw new Error(error?.message ?? "insert failed");
		const deadline = Date.now() + 6 * 60_000;
		while (Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 1500));
			const { data: job } = await supabase
				.from("mcp_jobs")
				.select("status, result, error")
				.eq("id", row.id)
				.single();
			if (job?.status === "done") return String(job.result?.text ?? "");
			if (job?.status === "error") throw new Error(job.error ?? "director_ask failed");
		}
		throw new Error(`director_ask ${row.id} still queued after 6 minutes`);
	};

	const { requests } = JSON.parse(readFileSync(FIXTURES, "utf8"));
	const rows = only.length ? requests.filter((r) => only.includes(r.id)) : requests;
	const board = [];
	for (const f of rows) {
		let t0 = Date.now();
		const got = await detectIntent(f.request, {
			hasFiles: (f.files?.length ?? 0) > 0,
			hasTextSources: (f.texts?.length ?? 0) > 0,
		}, complete);
		board.push({ id: f.id, step: "intent", ok: got.intent === f.expect.intent, ms: Date.now() - t0, note: `expected ${f.expect.intent}, got ${got.intent}` });

		if (f.expect.intent === "slideshow") {
			const target = deckTargetSeconds(f.request) ?? deckLengthFromAnswer(f.expect.lengthAnswer ?? "60 seconds");
			t0 = Date.now();
			const before = calls;
			try {
				const deck = await writeSlideDeck({
					request: f.request,
					targetSeconds: target,
					texts: f.texts,
					complete,
					loadTranscript: async () => null,
					profile,
				});
				const formats = deck.slides.map((s) => s.format);
				const n = deck.slides.length;
				const inBudget = n >= (f.expect.minShots ?? 1) && n <= (f.expect.maxShots ?? 14);
				const allowed = !f.expect.formatsAllowed || formats.every((x) => f.expect.formatsAllowed.includes(x));
				board.push({ id: f.id, step: "write", ok: inBudget && allowed, ms: Date.now() - t0, note: `${n} slides [${formats.join(", ")}] in ${calls - before} calls` });
			} catch (err) {
				board.push({ id: f.id, step: "write", ok: false, ms: Date.now() - t0, note: err.message });
			}
		}
		if (f.patchOver && f.expect.patchOps) {
			t0 = Date.now();
			try {
				const patch = await completeStructuredWith(complete, {
					prompt: buildPatchPrompt(f.patchOver, f.request),
					systemPrompt: "You edit a slideshow plan from the user's words. Reply with JSON only: a list of small, typed changes. Change only what they asked.",
					maxTokens: 500,
					temperature: 0.2,
					schema: PATCH_SCHEMA,
					validate: validatePatch,
				});
				const ops = patch.ops.map((o) => o.op);
				const applied = applyPatch(f.patchOver, patch).slides;
				board.push({ id: f.id, step: "patch", ok: f.expect.patchOps.every((op) => ops.includes(op)), ms: Date.now() - t0, note: `ops ${ops.join(", ")}; first slide now ${applied[0]?.format}` });
			} catch (err) {
				board.push({ id: f.id, step: "patch", ok: false, ms: Date.now() - t0, note: err.message });
			}
		}
		console.log(`${f.id}: ${board.filter((b) => b.id === f.id).map((b) => `${b.step} ${b.ok ? "ok" : "MISS"} ${b.ms}ms`).join(" · ")}`);
	}

	const steps = new Map();
	for (const b of board) {
		const s = steps.get(b.step) ?? { ok: 0, total: 0, ms: [] };
		s.total++;
		if (b.ok) s.ok++;
		s.ms.push(b.ms);
		steps.set(b.step, s);
	}
	console.log(`\nDirector eval (box, profile ${profile}, ${calls} asks)`);
	for (const [step, s] of steps) {
		const sorted = [...s.ms].sort((a, b) => a - b);
		console.log(`${step.padEnd(10)} ${s.ok}/${s.total} ok  median ${sorted[Math.floor(sorted.length / 2)] ?? 0} ms`);
	}
	for (const b of board.filter((x) => !x.ok)) console.log(`  miss ${b.id} ${b.step}: ${b.note}`);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
