/**
 * One-shot public page render. Isolated Chromium, not an editor session.
 * Returns document HTML so the app can extract text and media URLs.
 */

import { lookup } from "node:dns/promises";
import { chromium } from "playwright";

const MAX_HTML = 5_000_000;

function fail(message, statusCode = 422) {
	const err = new Error(message);
	err.statusCode = statusCode;
	return err;
}

function isPrivateIp(ip) {
	const raw = String(ip || "").toLowerCase().replace(/^\[|\]$/g, "");
	if (raw === "::1" || raw.startsWith("fe80:") || raw.startsWith("fc") || raw.startsWith("fd")) {
		return true;
	}
	const mapped = raw.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(mapped?.[1] ?? raw);
	if (!m) return false;
	const a = Number(m[1]);
	const b = Number(m[2]);
	if (a === 10 || a === 127 || a === 0) return true;
	if (a === 169 && b === 254) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && b === 168) return true;
	if (a === 100 && b >= 64 && b <= 127) return true;
	return false;
}

async function assertPublic(raw) {
	let url;
	try {
		url = new URL(raw);
	} catch {
		throw fail("Not a valid URL");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw fail("URL must be http or https");
	}
	const host = url.hostname.toLowerCase();
	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host === "metadata.google.internal" ||
		isPrivateIp(host)
	) {
		throw fail("That host is not allowed");
	}
	const records = await lookup(host, { all: true, verbatim: true }).catch(() => {
		throw fail("Could not resolve the host");
	});
	for (const rec of records) {
		if (isPrivateIp(rec.address)) throw fail("That host is not allowed");
	}
	return url;
}

export async function renderPublicPage(rawUrl) {
	const start = await assertPublic(rawUrl);
	let browser;
	try {
		browser = await chromium.launch({
			headless: true,
			args: ["--no-sandbox", "--disable-dev-shm-usage"],
		});
		const page = await browser.newPage({
			userAgent:
				"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
		});
		await page.route("**/*", (route) => {
			const type = route.request().resourceType();
			if (type === "image" || type === "media" || type === "font") return route.abort();
			return route.continue();
		});
		await page.goto(start.toString(), { waitUntil: "domcontentloaded", timeout: 20_000 });
		await assertPublic(page.url());
		const html = await page.content();
		return html.slice(0, MAX_HTML);
	} finally {
		try {
			await browser?.close();
		} catch {
			try {
				browser?.process()?.kill("SIGKILL");
			} catch {
				// already gone
			}
		}
	}
}
