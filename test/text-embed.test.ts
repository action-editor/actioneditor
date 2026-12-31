/**
 * Card meaning vectors are made in one place: a tab of the person's own,
 * with snowflake-arctic-embed-m-v2.0 (lib/text-embed/shared/multilingual.ts;
 * its recipe is tried in test/text-embed-multilingual.test.ts). Our boxes
 * make no vectors and the server makes none. These tests hold that: the
 * tab's worker bundles for a browser, the relay shows a card job to a tab
 * and to nothing else, and no worker image carries a text embedding model
 * (bge-small-en-v1.5, the boxes' old one, was removed 2026-12-22).
 *
 * No weights and no network.
 */

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, relative } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

const ROOT = process.cwd();
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

/** Every file under a folder of the repo, node_modules left out. */
function filesUnder(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(join(ROOT, dir))) {
		if (name === "node_modules" || name === ".git") continue;
		const path = `${dir}/${name}`;
		if (statSync(join(ROOT, path)).isDirectory()) out.push(...filesUnder(path));
		else out.push(path);
	}
	return out;
}

test("the tab's worker and its client bundle for a browser: no Node module, no onnxruntime-node", async () => {
	const nodeOnly = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
	const reachedNode: string[] = [];
	const result = await build({
		entryPoints: [
			join(ROOT, "packages/actioneditor-editor/services/browser-text-embed/text-embed.worker.ts"),
			join(ROOT, "packages/actioneditor-editor/services/browser-text-embed/client.ts"),
		],
		bundle: true,
		write: false,
		outdir: "out",
		platform: "browser",
		format: "esm",
		target: "es2022",
		alias: { "@": ROOT },
		metafile: true,
		logLevel: "silent",
		absWorkingDir: ROOT,
		plugins: [
			{
				name: "node-only",
				setup(b) {
					b.onResolve({ filter: /.*/ }, (a) => {
						if (!nodeOnly.has(a.path)) return undefined;
						reachedNode.push(`${a.path} from ${relative(ROOT, a.importer)}`);
						return { path: a.path, external: true };
					});
				},
			},
		],
	});
	assert.deepEqual(reachedNode, []);
	const inputs = Object.keys(result.metafile.inputs);
	assert.ok(inputs.some((p) => p.includes("onnxruntime-web")), "the worker runs onnxruntime-web");
	assert.ok(!inputs.some((p) => p.includes("onnxruntime-node") || p.includes("workers/ai-image-video/")), "nothing of the box's");
	assert.ok(inputs.includes("lib/text-embed/shared/multilingual.ts"), "the tab's recipe");
});

test("the relay sends a card job to a tab of the person's own and nowhere else", async () => {
	const relay = read("lib/mcp/relay.ts");
	// Every card job takes the tab route before any box branch is read.
	assert.match(relay, /const indexInTab = isEmbedCardsTool\(opts\.tool\)\s*\? embedCardsTabRoute\(opts\)/);
	const route = relay.slice(relay.indexOf("export function embedCardsTabRoute"), relay.indexOf("async function browserIndexRoute"));
	// A search's short wait is kept, never raised to the index's minutes.
	assert.match(route, /idleTimeoutMs: opts\.idleTimeoutMs \?\? 12 \* 60_000,/);
	assert.match(route, /hardCapMs: opts\.hardCapMs \?\? 60 \* 60_000,/);
	assert.match(route, /__browserIndex: true,\s*__tabOnly: true,\s*preferContainer: false,/);
	for (const pin of ["__instanceId", "instanceId", "__workerOnly"]) assert.ok(route.includes(`delete args.${pin};`), `${pin} is dropped`);
	// The box branch below it names every other vision job, not this one.
	const boxBranch = relay.slice(relay.indexOf("if (indexInTab) {"), relay.indexOf("if (isLlmLongJobTool(opts.tool))"));
	assert.match(boxBranch, /enqueueForWorker\(supabase, opts, "sidecar"\)/);
	assert.ok(!boxBranch.includes("source_embed_cards"));
	assert.ok(!relay.includes("textEmbedBoxLive"), "no box is asked whether it has a text model");

	// What the stamps mean to the lanes: the tab, or nobody.
	const { runnerKindsFor } = await import("../lib/mcp/job-lanes");
	assert.deepEqual(runnerKindsFor("source_embed_cards", { __browserIndex: true, __tabOnly: true }), ["tab"]);
	// The scheduler hands none to a machine, and no editor box's Chrome is stamped for one.
	assert.match(read("lib/fleet/scheduler.ts"), /if \(!isVisionBoxTool\(tool\)\) return false;[^}]*?if \(isEmbedCardsTool\(tool\)\) return false;/);
	const { tabsTurnIsOver } = await import("../lib/fleet/quiet");
	assert.equal(tabsTurnIsOver({ tool: "source_embed_cards", args: { __browserIndex: true, __tabOnly: true }, created_at: "2026-01-01T00:00:00Z" }, Date.now()), false);
	const { EDITOR_VISION_TOOLS } = await import("../lib/fleet/editor-vision-fallback");
	assert.ok(!EDITOR_VISION_TOOLS.includes("source_embed_cards"));
	const { SIDECAR_FEATURES } = await import("../lib/fleet/features");
	assert.ok(!(SIDECAR_FEATURES as readonly string[]).includes("text_embed"), "no box reports a text model");
});

test("no worker carries a text embedding model: no bge-small anywhere under workers/, none in the bake", () => {
	const naming = filesUnder("workers").filter((path) => {
		if (/\.(png|jpg|jpeg|webp|gif|ico|glb|bin|onnx|gguf|woff2?|ttf|zip|gz)$/i.test(path)) return false;
		return /bge-small/i.test(read(path));
	});
	assert.deepEqual(naming, [], "bge-small is named in a worker file");
	const bake = read("workers/ai-image-video/scripts/bake-vision-weights.sh");
	assert.ok(!/bge/i.test(bake), "the vision bake downloads no bge file");
	assert.ok(!/BAAI\//.test(bake));
	for (const gone of ["text-embed.mjs", "embed-cards.mjs", "text-embed-recipe.mjs"]) {
		assert.ok(!existsSync(join(ROOT, "workers/ai-image-video/src", gone)), `${gone} is gone`);
	}
	assert.ok(!existsSync(join(ROOT, "lib/text-embed/query.ts")), "the server asks no box for a query vector");
	assert.ok(!existsSync(join(ROOT, "lib/text-embed/shared/recipe.ts")), "the bge recipe is gone");
	const server = read("workers/vision/src/server.mjs");
	assert.ok(!server.includes('path === "/control/embed-query"'), "the vision box has no query route");
	assert.ok(!/textEmbed/.test(server), "and reports no text model");
	const dispatch = read("workers/ai-image-video/src/vision-dispatch.mjs");
	assert.ok(!dispatch.includes("source_embed_cards"), "a box's vision dispatcher runs no card job");
});

test("a heartbeat that still says textEmbed is taken as any other: the old param is not read", () => {
	const heartbeat = read("lib/fleet/worker-heartbeat.ts");
	assert.ok(!/p\.get\("textEmbed"\)/.test(heartbeat));
	assert.ok(!heartbeat.includes('"text_embed"'), "nothing is stamped for it");
});
