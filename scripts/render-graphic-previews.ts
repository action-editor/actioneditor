/**
 * Render a preview GIF for every graphic kind into public/graphics-previews/.
 *
 * Two ways to reach an editor:
 *
 *   --local   Open the guest editor on the dev server under Playwright (Chrome)
 *             and drive it through the dev hooks the guest page installs
 *             (packages/actioneditor-editor/editor/dev-hooks.ts). No account, no MCP
 *             key; `pnpm dev` must be running.
 *
 *               pnpm exec tsx scripts/render-graphic-previews.ts --local [slug ...]
 *
 *   (default) Use the MCP endpoint of a running, signed-in editor session, the
 *             same way scripts/mcptool.mjs does:
 *
 *               MCP_URL=http://localhost:3000/api/mcp MCP_KEY=<api key> \
 *                 pnpm exec tsx scripts/render-graphic-previews.ts [slug ...]
 *
 * For each kind: insert it at t=0 with placeholder values, render a GIF over
 * the kind's seconds, save the GIF, then undo so the next kind starts from the
 * same timeline. Kinds already rendered are skipped unless FORCE=1. A particle
 * kind attaches to the footage under it, so the local driver lays a still
 * plate on the timeline for those three and drops it with the restore; the
 * MCP driver renders them over whatever the open project holds.
 * EDITOR_URL overrides the local editor address; HEADLESS=1 hides the window.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { GRAPHIC_KIND_DEFS } from "../lib/template/components/graphics-catalog";
import { LEAD_IN_SEC } from "../lib/template/components/motion";

const MCP_URL = process.env.MCP_URL ?? "http://localhost:3000/api/mcp";
const MCP_KEY = process.env.MCP_KEY ?? "";
const EDITOR_URL = process.env.EDITOR_URL ?? "http://localhost:3000/guest?site=action-editor";
const OUT = path.join(process.cwd(), "public", "graphics-previews");
const FORCE = process.env.FORCE === "1";
const PREVIEW_WIDTH = 320;
const PREVIEW_FPS = 12;
const MAX_PREVIEW_SEC = 6;
/** Kinds that need a clip under them (confetti, sparkle, smoke). */
const PARTICLE_KINDS = new Set(GRAPHIC_KIND_DEFS.filter((k) => k.group === "particle").map((k) => k.slug));
/** Two plain pictures, 16 by 9: grey and the "clean" Look's blue. */
const GREY = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAJCAIAAAC0SDtlAAAAEUlEQVR42mPQIhEwjGoYFBoAETxG4RfFmD4AAAAASUVORK5CYII=";
const BLUE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAJCAIAAAC0SDtlAAAAFElEQVR42mPw7/lPEmIY1TAoNAAAUvQKsF4/wssAAAAASUVORK5CYII=";
/** What a kind shows where the placeholder, its slot's name or the same grey plate twice, does not fit. */
const SAMPLE_VALUES: Record<string, Record<string, string | string[]>> = {
	sticker: { EMOJI: "★" },
	before_after: { MEDIA_LEFT: [GREY], MEDIA_RIGHT: [BLUE] },
};

interface GifRequest {
	startTime: number;
	endTime: number;
	width: number;
	frameRate: number;
}

/**
 * One editor the script can insert into, render from and put back.
 *
 * "Put back" is not one undo: a graphic insert lands many entries on the
 * editor's two history stacks (engine clips, keyframes, the SFX clip), so the
 * local driver restores a snapshot and the MCP driver undoes until the clip
 * count is back where it started.
 */
interface EditorDriver {
	insert(kind: string): Promise<{ ok: boolean; error?: string }>;
	renderGif(req: GifRequest): Promise<Buffer>;
	reset(): Promise<void>;
	close(): Promise<void>;
}

// ─── MCP driver ──────────────────────────────────────────────────────────────

async function rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
	const headers: Record<string, string> = { "Content-Type": "application/json" };
	if (MCP_KEY) headers.Authorization = `Bearer ${MCP_KEY}`;
	const res = await fetch(MCP_URL, {
		method: "POST",
		headers,
		body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params }),
	});
	const json = (await res.json()) as { result?: { content?: Array<{ text?: string }> }; error?: { message?: string } };
	if (json.error) throw new Error(json.error.message ?? "rpc error");
	const text = json.result?.content?.[0]?.text;
	return text ? JSON.parse(text) : json.result;
}

async function call(tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
	let out = (await rpc("tools/call", { name: tool, arguments: args })) as Record<string, unknown>;
	// Long-running tools answer with a job; poll it.
	while (out && out.status === "running" && typeof out.jobId === "string") {
		await new Promise((r) => setTimeout(r, 1500));
		out = (await rpc("tools/call", { name: "mcp_job_status", arguments: { jobId: out.jobId } })) as Record<string, unknown>;
		if (out.status === "done" && out.result) out = out.result as Record<string, unknown>;
		if (out.status === "error") throw new Error(String(out.error ?? "job failed"));
	}
	return out;
}

async function mcpClipCount(): Promise<number> {
	const state = await call("editor_state", {});
	const tracks = Array.isArray(state.tracks) ? (state.tracks as Array<{ clips?: unknown[] }>) : [];
	return tracks.reduce((n, t) => n + (t.clips?.length ?? 0), 0);
}

function mcpDriver(): EditorDriver {
	let baseline = 0;
	return {
		async insert(kind) {
			baseline = await mcpClipCount();
			const res = await call("template_component_insert", { kind, values: SAMPLE_VALUES[kind], atTime: 0 });
			return { ok: res.ok !== false, error: typeof res.error === "string" ? res.error : undefined };
		},
		async renderGif(req) {
			const gif = await call("editor_render_gif", {
				startTime: req.startTime,
				duration: req.endTime - req.startTime,
				width: req.width,
				frameRate: req.frameRate,
			});
			const url = typeof gif.gifUrl === "string" ? gif.gifUrl : typeof gif.url === "string" ? gif.url : typeof gif.dataUrl === "string" ? gif.dataUrl : "";
			if (!url) throw new Error("editor_render_gif returned no url");
			return url.startsWith("data:")
				? Buffer.from(url.split(",")[1] ?? "", "base64")
				: Buffer.from(await (await fetch(url)).arrayBuffer());
		},
		async reset() {
			for (let i = 0; i < 200; i += 1) {
				if ((await mcpClipCount()) <= baseline) return;
				const res = await call("editor_history", { op: "undo" }).catch(() => null);
				if (!res || res.ok === false) return;
			}
		},
		async close() {},
	};
}

// ─── Local driver (Playwright over the guest editor's dev hooks) ─────────────

async function localDriver(): Promise<EditorDriver> {
	const { chromium } = await import("@playwright/test");
	const browser = await chromium.launch({
		// The installed Chrome has the GPU paths the editor renders with; the
		// bundled Chromium falls back to software rendering on a Mac.
		channel: "chrome",
		headless: process.env.HEADLESS === "1",
		args: ["--ignore-gpu-blocklist", "--enable-gpu-rasterization"],
	});
	const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
	page.on("console", (msg) => {
		if (msg.type() === "error") console.error(`  [tab] ${msg.text().slice(0, 200)}`);
	});
	console.log(`open ${EDITOR_URL}`);
	await page.goto(EDITOR_URL, { waitUntil: "domcontentloaded" });
	await page.waitForFunction(() => typeof window.__openreelDev?.snapshot === "function", null, {
		timeout: 120_000,
	});
	// The guest project loads a moment after the host mounts; wait for it to
	// settle so the snapshot is the real baseline.
	await page.waitForTimeout(2_000);
	// The guest card sits over the editor; the hooks do not need it gone, but
	// a visible run reads better without it.
	await page.getByText("Continue as guest").click({ timeout: 5_000 }).catch(() => {});
	// As wide as the panel's tile, which cuts the top and bottom off a tall clip.
	await page.evaluate(async () => {
		const store = (await window.__openreelDev!.store()) as { getState(): { createNewProject(name: string, settings: object): void } };
		store.getState().createNewProject("Graphics", { width: 1920, height: 1080, frameRate: 30 });
	});

	return {
		async insert(kind) {
			await page.evaluate(() => window.__openreelDev!.snapshot());
			if (PARTICLE_KINDS.has(kind)) {
				// After the snapshot, so the restore takes the plate away again.
				const host = await page.evaluate((s) => window.__openreelDev!.addHostImage(s), MAX_PREVIEW_SEC + 1);
				if (!host) return { ok: false, error: "could not lay a host plate for the particles" };
			}
			const res = (await page.evaluate(
				(args) => window.__openreelDev!.runTool("template_component_insert", { ...args, atTime: 0 }),
				{ kind, values: SAMPLE_VALUES[kind] },
			)) as { ok?: boolean; error?: string };
			return { ok: res?.ok !== false, error: res?.error };
		},
		async renderGif(req) {
			const base64 = await page.evaluate(async (r) => {
				const info = await window.__openreelDev!.projectInfo();
				const height = Math.round((r.width * info.height) / info.width / 2) * 2;
				return window.__openreelDev!.renderGif({
					startTime: r.startTime,
					endTime: r.endTime,
					width: r.width,
					height,
					frameRate: r.frameRate,
				});
			}, req);
			return Buffer.from(base64, "base64");
		},
		async reset() {
			await page.evaluate(() => window.__openreelDev!.restore()).catch((err) => {
				console.warn(`  restore failed: ${err instanceof Error ? err.message : String(err)}`);
			});
			await page.waitForTimeout(300);
		},
		async close() {
			await browser.close();
		},
	};
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const local = argv.includes("--local");
	const wanted = new Set(argv.filter((a) => !a.startsWith("--")));
	mkdirSync(OUT, { recursive: true });
	const kinds = GRAPHIC_KIND_DEFS.filter((k) => wanted.size === 0 || wanted.has(k.slug));
	const driver = local ? await localDriver() : mcpDriver();
	let done = 0;
	const failed: string[] = [];
	try {
		for (const kind of kinds) {
			const file = path.join(OUT, `${kind.slug}.gif`);
			if (!FORCE && existsSync(file)) {
				console.log(`skip ${kind.slug} (exists)`);
				continue;
			}
			console.log(`render ${kind.slug}…`);
			const inserted = await driver.insert(kind.slug);
			if (!inserted.ok) {
				console.warn(`  insert failed: ${inserted.error ?? ""}`);
				failed.push(kind.slug);
				continue;
			}
			try {
				const bytes = await driver.renderGif({
					startTime: 0,
					endTime: Math.min(MAX_PREVIEW_SEC, kind.defaultSeconds + LEAD_IN_SEC),
					width: PREVIEW_WIDTH,
					frameRate: PREVIEW_FPS,
				});
				writeFileSync(file, bytes);
				done += 1;
				console.log(`  wrote ${path.relative(process.cwd(), file)} (${bytes.length} bytes)`);
			} catch (err) {
				console.warn(`  render failed: ${err instanceof Error ? err.message : String(err)}`);
				failed.push(kind.slug);
			} finally {
				// Put the timeline back for the next kind.
				await driver.reset();
			}
		}
	} finally {
		await driver.close();
	}
	console.log(`${done} preview(s) rendered into ${path.relative(process.cwd(), OUT)}`);
	if (failed.length) {
		console.log(`failed: ${failed.join(", ")}`);
		process.exitCode = 1;
	}
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exit(1);
});
