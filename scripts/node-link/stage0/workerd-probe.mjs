// Can a Worker hold a long poll (waiting on a timer, no CPU),
// stream a response, and accept a WebSocket? Local wrangler dev only: production CPU and duration
// limits are Cloudflare's and AI Studio's, and are not measured here.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nl-workerd-"));
fs.writeFileSync(path.join(dir, "index.js"), `
export default {
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/hold") {
      const s = Number(u.searchParams.get("s") || "1");
      await new Promise((r) => setTimeout(r, s * 1000));
      return Response.json({ held: s });
    }
    if (u.pathname === "/stream") {
      const { readable, writable } = new TransformStream();
      const w = writable.getWriter();
      (async () => { for (let i = 0; i < 5; i++) { await w.write(new TextEncoder().encode(i + "\\n")); await new Promise((r) => setTimeout(r, 1000)); } await w.close(); })();
      return new Response(readable, { headers: { "content-type": "text/plain" } });
    }
    if (u.pathname === "/ws") {
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      server.addEventListener("message", (e) => server.send("echo:" + e.data));
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response("no", { status: 404 });
  },
};`);
fs.writeFileSync(path.join(dir, "wrangler.toml"), `name = "nl-probe"\nmain = "index.js"\ncompatibility_date = "2026-11-01"\n`);
const port = 8890 + Math.floor(Math.random() * 100);
const child = spawn(path.join(root, "node_modules/.bin/wrangler"), ["dev", "--port", String(port), "--ip", "127.0.0.1"], { cwd: dir, stdio: "ignore", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
const base = `http://127.0.0.1:${port}`;
const out = {};
try {
	for (let i = 0; i < 60; i++) { await new Promise((r) => setTimeout(r, 1000)); try { if ((await fetch(`${base}/hold?s=0`)).ok) break; } catch {} }
	out.holds = await Promise.all([25, 60].map(async (s) => { const t = Date.now(); const r = await fetch(`${base}/hold?s=${s}`); return { s, status: r.status, ms: Date.now() - t }; }));
	{ const t = Date.now(); const r = await fetch(`${base}/stream`); const reader = r.body.getReader(); const at = []; for (;;) { const { done } = await reader.read(); if (done) break; at.push(Date.now() - t); } out.stream = { chunkArrivalsMs: at, streamed: at.length > 2 }; }
	out.websocket = await new Promise((resolve) => {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
		const timer = setTimeout(() => resolve("FAIL timeout"), 10000);
		ws.onopen = () => ws.send("ping");
		ws.onmessage = (e) => { clearTimeout(timer); resolve(e.data === "echo:ping" ? "ok" : `FAIL ${e.data}`); ws.close(); };
		ws.onerror = (e) => { clearTimeout(timer); resolve(`FAIL ${e.message ?? "error"}`); };
	});
} finally { child.kill("SIGTERM"); fs.rmSync(dir, { recursive: true, force: true }); }
console.log(JSON.stringify(out, null, 2));
