// Usage: node scripts/node-link/stage0/crypto-probe.mjs [node|chromium|electron|workerd|all]
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const body = fs.readFileSync(path.join(here, "crypto-body.js"), "utf8");
const which = process.argv[2] ?? "all";
const results = {};

async function inNode() {
	const fn = new Function(`${body}; return nodeLinkCryptoProbe();`);
	return { version: process.version, ...(await fn()) };
}

async function inChromium() {
	const { chromium } = await import("@playwright/test");
	const browser = await chromium.launch();
	const page = await browser.newPage();
	await page.goto("https://example.com/").catch(() => page.setContent("<p>secure?</p>"));
	const r = await page.evaluate(`(async () => { ${body}; return nodeLinkCryptoProbe(); })()`);
	const version = browser.version();
	await browser.close();
	return { version, ...r };
}

function inElectron() {
	const bin = path.join(root, "desktop/node_modules/.bin/electron");
	if (!fs.existsSync(bin)) return { skipped: "no desktop/node_modules electron" };
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nl-electron-"));
	fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "nl-probe", main: "main.js" }));
	fs.writeFileSync(path.join(dir, "main.js"), `
const { app, BrowserWindow } = require("electron");
const body = ${JSON.stringify(body)};
app.whenReady().then(async () => {
  const main = await new Function(body + "; return nodeLinkCryptoProbe();")();
  const w = new BrowserWindow({ show: false });
  const http = require("http");
  const srv = http.createServer((q, r) => { r.end("<p>x</p>"); }).listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  await w.loadURL("http://127.0.0.1:" + srv.address().port + "/");
  let renderer;
  try { renderer = await w.webContents.executeJavaScript("(async () => {" + body + "; return nodeLinkCryptoProbe(); })()"); }
  catch (e) { renderer = "renderer FAIL " + e.message; }
  process.stdout.write("RESULT " + JSON.stringify({ electron: process.versions.electron, node: process.versions.node, main, renderer }) + "\\n");
  srv.close();
  app.quit();
});`);
	const r = spawnSync(bin, [dir], { encoding: "utf8", timeout: 60000 });
	fs.rmSync(dir, { recursive: true, force: true });
	const line = (r.stdout ?? "").split("\n").find((l) => l.startsWith("RESULT "));
	return line ? JSON.parse(line.slice(7)) : { error: (r.stderr || r.stdout || String(r.error)).slice(-800) };
}

async function inWorkerd() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nl-workerd-"));
	fs.writeFileSync(path.join(dir, "index.js"), `${body}\nexport default { async fetch() { return Response.json(await nodeLinkCryptoProbe()); } };`);
	fs.writeFileSync(path.join(dir, "wrangler.toml"), `name = "nl-probe"\nmain = "index.js"\ncompatibility_date = "2026-11-01"\ncompatibility_flags = ["nodejs_compat"]\n`);
	const port = 8790 + Math.floor(Math.random() * 100);
	const child = spawn(path.join(root, "node_modules/.bin/wrangler"), ["dev", "--port", String(port), "--ip", "127.0.0.1"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
	let log = "";
	child.stdout.on("data", (d) => { log += d; });
	child.stderr.on("data", (d) => { log += d; });
	try {
		for (let i = 0; i < 60; i++) {
			await new Promise((r) => setTimeout(r, 1000));
			try {
				const res = await fetch(`http://127.0.0.1:${port}/`);
				if (res.ok) return { wrangler: (log.match(/wrangler\s+([\d.]+)/) ?? [])[1] ?? "?", ...(await res.json()) };
			} catch {}
		}
		return { error: log.slice(-800) };
	} finally {
		child.kill("SIGTERM");
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

const runs = { node: inNode, chromium: inChromium, electron: inElectron, workerd: inWorkerd };
for (const [name, fn] of Object.entries(runs)) {
	if (which !== "all" && which !== name) continue;
	try { results[name] = await fn(); } catch (e) { results[name] = { error: String(e?.stack ?? e).slice(0, 800) }; }
}
console.log(JSON.stringify(results, null, 2));
