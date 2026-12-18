/**
 * Keep a headless Chrome page on /worker/authorize so template renders run
 * in this studio. The page's own relay drains generate_run and the editor tools.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const HOME = homedir();
const PORT = 9222;
const PROFILE = join(HOME, "ec-studio", "chrome-profile");
const TEXT_MODEL = "qwen3-1.7b";

let chrome = null;
let socket = null;
const pages = new Map();

function chromeBin() {
	const candidates = [
		join(HOME, ".cache/ms-playwright/chromium-1243/chrome-linux64/chrome"),
		join(HOME, ".cache/ms-playwright/chromium-1243/chrome-linux/chrome"),
		"/usr/bin/google-chrome",
		"/usr/bin/chromium",
		"/usr/bin/chromium-browser",
	];
	for (const path of candidates) {
		if (existsSync(path)) return path;
	}
	return null;
}

async function ensureChrome() {
	if (chrome && socket) return;
	const bin = chromeBin();
	if (!bin) throw new Error("Chrome was not found on this studio");
	chrome = spawn(
		bin,
		[
			"--headless=new",
			"--disable-gpu",
			"--no-sandbox",
			"--disable-dev-shm-usage",
			`--user-data-dir=${PROFILE}`,
			`--remote-debugging-port=${PORT}`,
			"--no-first-run",
			"--no-default-browser-check",
		],
		{ stdio: "ignore" },
	);
	const deadline = Date.now() + 20_000;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
			if (res.ok) {
				const body = await res.json();
				socket = body.webSocketDebuggerUrl;
				return;
			}
		} catch {
			// still starting
		}
		await new Promise((r) => setTimeout(r, 200));
	}
	throw new Error("Chrome did not open a debugging port");
}

function cdp(ws) {
	let seq = 0;
	const pending = new Map();
	ws.addEventListener("message", (ev) => {
		const msg = JSON.parse(String(ev.data));
		if (msg.id && pending.has(msg.id)) {
			pending.get(msg.id)(msg);
			pending.delete(msg.id);
		}
	});
	function send(method, params = {}, timeoutMs = 30_000) {
		const id = ++seq;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				pending.delete(id);
				reject(new Error(`${method} timed out`));
			}, timeoutMs);
			pending.set(id, (msg) => {
				clearTimeout(timer);
				if (msg.error) reject(new Error(msg.error.message || method));
				else resolve(msg.result);
			});
			ws.send(JSON.stringify({ id, method, params }));
		});
	}
	return { send };
}

export async function ensureWorkerPage(user) {
	const url = user?.authorizeUrl;
	const userId = user?.userId;
	if (!url || !userId || pages.has(userId)) return;
	await ensureChrome();
	const browser = new WebSocket(socket);
	await new Promise((resolve, reject) => {
		browser.addEventListener("open", resolve);
		browser.addEventListener("error", () => reject(new Error("Chrome socket failed")));
	});
	const browserCdp = cdp(browser);
	const created = await browserCdp.send("Target.createTarget", { url: "about:blank" });
	browser.close();
	const targets = await fetch(`http://127.0.0.1:${PORT}/json/list`);
	const tabs = await targets.json();
	const tab = (Array.isArray(tabs) ? tabs : []).find((item) => item.id === created?.targetId);
	if (!tab?.webSocketDebuggerUrl) throw new Error("Chrome tab was not created");
	const ws = new WebSocket(tab.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		ws.addEventListener("open", resolve);
		ws.addEventListener("error", () => reject(new Error("Chrome socket failed")));
	});
	const { send } = cdp(ws);
	await send("Page.enable");
	await send("Runtime.enable");
	await send("Page.addScriptToEvaluateOnNewDocument", {
		source: `window.__workerTextModelId=${JSON.stringify(TEXT_MODEL)};`,
	});
	await send("Page.navigate", { url });
	const deadline = Date.now() + 90_000;
	while (Date.now() < deadline) {
		const ready = await send("Runtime.evaluate", {
			expression: "Boolean(window.__workerReady)",
			returnByValue: true,
		});
		if (ready?.result?.value === true) {
			pages.set(userId, ws);
			console.log("[ec] chrome worker ready", userId);
			return;
		}
		await new Promise((r) => setTimeout(r, 500));
	}
	console.warn("[ec] chrome worker did not become ready", userId);
}
