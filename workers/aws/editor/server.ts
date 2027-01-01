/**
 * Action Editor on AWS: the desktop app's offline editor, served from the
 * buyer's own EC2 instance over HTTPS, with no part of it on actioneditor.com.
 *
 * Three servers in one process:
 *   - the TanStack Start build of the editor (PUBLIC_DESKTOP=1, the same
 *     copy the desktop app bundles), on 127.0.0.1:47615 (desktop/src/server.ts);
 *   - the desktop app's asset server on a loopback port: the project library,
 *     captions (whisper.cpp), conversions (FFmpeg), the language model
 *     (llama-server), model files and fonts (desktop/src/assets.ts);
 *   - this one, the only one reachable from outside: HTTPS on 443, a password
 *     sign-in, and in front of the two above.
 *
 * A page gets `window.actionEditorDesktop` from /__ae/bridge.js, put in every
 * HTML page this server passes on. Each call is a POST to /__ae/rpc/<name>
 * that runs the desktop app's own handler (workers/aws/editor/electron-shim.ts keeps
 * them), and every loopback address in an answer is rewritten to
 * https://<this host>/__ae/local, which this server passes on to the asset
 * server. So the editor's desktop code paths run as they do in the app.
 *
 * Not offered here: using a file where it is on the user's own computer (a
 * browser cannot name a path; the editor copies the file into the project
 * instead, as it does on the web), stream-out, and the agent endpoint.
 */
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { handlers } from "electron";
import { llmBaseUrl, mediaUrl, modelFileFor, localUrlFor, assetOrigin, startAssetServer, sttUrl } from "../../../desktop/src/assets";
import { registerLibraryIpc, saveWebMedia } from "../../../desktop/src/library";
import { initLog, log } from "../../../desktop/src/log";
import { hardwareReport } from "../../../desktop/src/native/hardware";
import { llmKey, startLlmForUrl, stopLlm } from "../../../desktop/src/native/helpers";
import { mediaOperations } from "../../../desktop/src/native/media";
import { ensureOpenH264 } from "../../../desktop/src/native/openh264";
import { sttKey, sttSetup } from "../../../desktop/src/native/stt";
import { LOCAL_PORT } from "../../../desktop/src/origins";
import { startServer } from "../../../desktop/src/server";
import { fetchPublicFeed, RssFetchError } from "../../../lib/rss/public-url";
// @ts-expect-error plain ESM module shared with the AI machine's panel
import { certDaysLeft, issueIpCertificate, LETSENCRYPT, LETSENCRYPT_STAGING, LETSENCRYPT_TERMS, needsRenewal, newAccountKeyPem } from "../../gpu-panel/acme-ip.mjs";
// @ts-expect-error plain ESM module shared with the AI machine's panel
import { ec2InstanceId, ec2PublicIp, instanceIdSignIn } from "../../gpu-panel/panel-host.mjs";
// @ts-expect-error plain ESM module shared with the AI machine's panel
import { createConnections } from "../../gpu-panel/connections.mjs";
import { BRIDGE_CHANNELS, bridgeScript, injectBridge, rewriteLoopback } from "./bridge";
import { loginPage, settingsPage } from "./pages";
import { pageLang } from "./page-text";

const DATA = process.env.AE_EDITOR_DATA || "/var/lib/ae-editor";
const PORT = Number(process.env.AE_EDITOR_PORT || 443);
const VERSION = process.env.AE_EDITOR_VERSION || "0.1.0";
const SESSION_COOKIE = "ae_session";
const SESSION_DAYS = 30;

fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });

/** HighLevel, S3 and an Action Editor account, as the owner connects them on /__ae/settings. */
const connections = createConnections(DATA, { log: (line: string) => log("connections", line) });

// ---------------------------------------------------------------- state files

function readJson<T>(name: string, fallback: T): T {
	try {
		return JSON.parse(fs.readFileSync(path.join(DATA, name), "utf8")) as T;
	} catch {
		return fallback;
	}
}

function writeJson(name: string, value: unknown): void {
	const file = path.join(DATA, name);
	fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2), { mode: 0o600 });
	fs.renameSync(`${file}.tmp`, file);
}

// ---------------------------------------------------------------- password

interface PasswordState {
	salt: string;
	hash: string;
	/** The first password, made at random on this instance, must be replaced at first sign-in. */
	mustChange: boolean;
}

const PASSWORD_FILE = path.join(DATA, "first-password.txt");

function hashPassword(password: string, salt: string): string {
	return scryptSync(password, salt, 32).toString("hex");
}

/**
 * The password state. On first start: a random password for this instance,
 * written where the instance's owner can read it (the file below, and the
 * EC2 system log through ae-editor-first-password.service), and marked to be
 * replaced at first sign-in.
 */
function passwordState(): PasswordState {
	const saved = readJson<PasswordState | null>("password.json", null);
	if (saved?.hash) return saved;
	const first = randomBytes(15).toString("base64url");
	const salt = randomBytes(16).toString("hex");
	const state = { salt, hash: hashPassword(first, salt), mustChange: true };
	writeJson("password.json", state);
	fs.writeFileSync(PASSWORD_FILE, `${first}\n`, { mode: 0o600 });
	log("auth", `first password written to ${PASSWORD_FILE}`);
	return state;
}

function passwordMatches(given: string): boolean {
	const state = passwordState();
	const a = Buffer.from(hashPassword(given, state.salt), "hex");
	const b = Buffer.from(state.hash, "hex");
	return a.length === b.length && timingSafeEqual(a, b);
}

function setPassword(next: string): void {
	const salt = randomBytes(16).toString("hex");
	writeJson("password.json", { salt, hash: hashPassword(next, salt), mustChange: false });
	fs.rmSync(PASSWORD_FILE, { force: true });
}

// ---------------------------------------------------------------- sessions

let sessions: Record<string, number> = readJson("sessions.json", {});

function newSession(): string {
	const sid = randomBytes(32).toString("hex");
	const now = Date.now();
	for (const [id, expires] of Object.entries(sessions)) if (expires < now) delete sessions[id];
	sessions[sid] = now + SESSION_DAYS * 86_400_000;
	writeJson("sessions.json", sessions);
	return sid;
}

function sessionOf(req: IncomingMessage): string | null {
	const cookie = String(req.headers.cookie || "");
	const match = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([a-f0-9]{64})`).exec(cookie);
	if (!match) return null;
	const expires = sessions[match[1]];
	return expires && expires > Date.now() ? match[1] : null;
}

function sessionCookie(sid: string): string {
	return `${SESSION_COOKIE}=${sid}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`;
}

/** Ten wrong passwords in ten minutes from one address wait out the rest of the ten minutes. */
const failures = new Map<string, number[]>();
function tooManyFailures(ip: string): boolean {
	const now = Date.now();
	const recent = (failures.get(ip) || []).filter((t) => now - t < 600_000);
	failures.set(ip, recent);
	return recent.length >= 10;
}

// ---------------------------------------------------------------- TLS

const TLS_DIR = path.join(DATA, "tls");
const TRUSTED_DIR = path.join(TLS_DIR, "trusted");
const tlsState = { busy: false, error: "", step: "" };

function selfSignedPair(): { key: Buffer; cert: Buffer } {
	fs.mkdirSync(TLS_DIR, { recursive: true, mode: 0o700 });
	const key = path.join(TLS_DIR, "key.pem");
	const cert = path.join(TLS_DIR, "cert.pem");
	if (!fs.existsSync(key) || !fs.existsSync(cert)) {
		const made = spawnSync(
			"openssl",
			["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3650", "-subj", "/CN=action-editor", "-keyout", key, "-out", cert],
			{ stdio: "ignore" },
		);
		if (made.status !== 0) throw new Error("openssl could not make the certificate");
		fs.chmodSync(key, 0o600);
	}
	return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

function trustedConfig(): { enabled: boolean; ip?: string; staging?: boolean; kids?: Record<string, string> } {
	return readJson(path.join("tls", "trusted.json"), { enabled: false });
}

function trustedPair(): { key: Buffer; cert: Buffer } | null {
	const key = path.join(TRUSTED_DIR, "key.pem");
	const cert = path.join(TRUSTED_DIR, "cert.pem");
	if (!trustedConfig().enabled || !fs.existsSync(key) || !fs.existsSync(cert)) return null;
	const pair = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
	return certDaysLeft(pair.cert.toString()) > 0 ? pair : null;
}

function currentTls(): { key: Buffer; cert: Buffer } {
	return trustedPair() || selfSignedPair();
}

function tlsStatus() {
	const config = trustedConfig();
	const certFile = path.join(TRUSTED_DIR, "cert.pem");
	const cert = config.enabled && fs.existsSync(certFile) ? fs.readFileSync(certFile, "utf8") : "";
	return {
		trusted: Boolean(cert) && certDaysLeft(cert) > 0,
		staging: Boolean(config.staging),
		ip: config.ip || "",
		daysLeft: cert ? Math.max(0, Math.round(certDaysLeft(cert) * 10) / 10) : 0,
		busy: tlsState.busy,
		step: tlsState.step,
		error: tlsState.error,
		terms: LETSENCRYPT_TERMS,
	};
}

/** Answer only Let's Encrypt's check on port 80, only while a certificate is being issued. */
function serveChallenge(token: string, keyAuth: string): () => void {
	const server = http.createServer((req, res) => {
		if (req.method === "GET" && req.url === `/.well-known/acme-challenge/${token}`) {
			res.writeHead(200, { "Content-Type": "text/plain" });
			res.end(keyAuth);
			return;
		}
		res.writeHead(404);
		res.end();
	});
	server.on("error", (err) => {
		tlsState.error = `Port 80: ${err.message}`;
	});
	server.listen(80, "0.0.0.0");
	return () => server.close();
}

async function getTrustedCertificate(staging = false) {
	if (tlsState.busy) throw new Error("A certificate is already being requested.");
	tlsState.busy = true;
	tlsState.error = "";
	try {
		const ip = await ec2PublicIp();
		if (!ip) throw new Error("This instance has no public IPv4 address.");
		const config = trustedConfig();
		const directory = process.env.EC_ACME_DIRECTORY || (staging ? LETSENCRYPT_STAGING : LETSENCRYPT);
		fs.mkdirSync(TRUSTED_DIR, { recursive: true, mode: 0o700 });
		const accountFile = path.join(TRUSTED_DIR, `account-${staging ? "staging" : "production"}.pem`);
		if (!fs.existsSync(accountFile)) fs.writeFileSync(accountFile, newAccountKeyPem(), { mode: 0o600 });
		const kids = config.kids || {};
		const issued = await issueIpCertificate({
			ip,
			account: { keyPem: fs.readFileSync(accountFile, "utf8"), kid: kids[directory] || "" },
			directory,
			serveChallenge,
			log: (step: string) => {
				tlsState.step = step;
			},
		});
		fs.writeFileSync(path.join(TRUSTED_DIR, "key.pem"), issued.keyPem, { mode: 0o600 });
		fs.writeFileSync(path.join(TRUSTED_DIR, "cert.pem"), issued.certPem);
		writeJson(path.join("tls", "trusted.json"), { enabled: true, ip, staging: directory !== LETSENCRYPT, kids: { ...kids, [directory]: issued.account.kid } });
		front.setSecureContext({ key: issued.keyPem, cert: issued.certPem });
		return tlsStatus();
	} catch (err) {
		tlsState.error = err instanceof Error ? err.message : String(err);
		throw err;
	} finally {
		tlsState.busy = false;
		tlsState.step = "";
	}
}

async function renewTrusted(): Promise<void> {
	const config = trustedConfig();
	if (!config.enabled || tlsState.busy) return;
	const ip = await ec2PublicIp();
	const certFile = path.join(TRUSTED_DIR, "cert.pem");
	const cert = fs.existsSync(certFile) ? fs.readFileSync(certFile, "utf8") : "";
	if (!ip || !needsRenewal(cert, ip)) return;
	try {
		await getTrustedCertificate(Boolean(config.staging));
		log("tls", `trusted certificate renewed for ${ip}`);
	} catch (err) {
		log("tls", `renewal failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}

// ---------------------------------------------------------------- the bridge

const str = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * The bridge calls a page may make, each the desktop app's own handler. The
 * library's are the ones registerLibraryIpc put in the shim's table, except
 * `link` and `relink`: those take a path on the machine, which a page in a
 * browser must never name.
 */
async function callBridge(name: string, args: unknown[]): Promise<unknown> {
	switch (name) {
		case "save-destinations":
			return (connections.summaries() as Array<{ provider: string; label: string; ready: boolean }>).filter((c) => c.ready).map(({ provider, label }) => ({ provider, label }));
		case "hardware":
			return hardwareReport();
		case "llm-start": {
			const modelUrl = args[0];
			if (typeof modelUrl !== "string" || !/\.gguf(\?|$)/i.test(modelUrl)) return { ok: false, error: "that model is not on this machine" };
			try {
				if (!(await startLlmForUrl(modelUrl, modelFileFor))) return { ok: false, error: "that model is not on this machine" };
				return { ok: true, baseUrl: llmBaseUrl(), key: llmKey };
			} catch (err) {
				return { ok: false, error: err instanceof Error ? err.message : String(err) };
			}
		}
		case "llm-stop":
			stopLlm();
			return true;
		case "stt-endpoint": {
			const setup = await sttSetup(modelFileFor);
			if ("error" in setup) return { ok: false, error: setup.error };
			return { ok: true, url: sttUrl(), key: sttKey, model: setup.modelName };
		}
		case "media-endpoint": {
			const operations = await mediaOperations();
			if (!operations.length) return { ok: false, error: "FFmpeg is not on this machine" };
			return { ok: true, url: mediaUrl(), key: sttKey, operations };
		}
		case "fetch-public": {
			const url = args[0];
			if (typeof url !== "string" || !url) return { ok: false, error: "Not a valid URL" };
			const held = (args[1] && typeof args[1] === "object" ? args[1] : {}) as { etag?: unknown; lastModified?: unknown; maxBytes?: unknown };
			const asked = typeof held.maxBytes === "number" && Number.isFinite(held.maxBytes) && held.maxBytes > 0 ? held.maxBytes : null;
			try {
				const res = await fetchPublicFeed({
					url,
					etag: typeof held.etag === "string" ? held.etag : null,
					lastModified: typeof held.lastModified === "string" ? held.lastModified : null,
					...(asked ? { maxBytes: asked } : {}),
				});
				return { ok: true, status: res.status, body: res.body, etag: res.etag, lastModified: res.lastModified, contentType: res.contentType, notModified: res.status === 304 };
			} catch (err) {
				return { ok: false, status: err instanceof RssFetchError ? err.status : undefined, error: err instanceof Error ? err.message : String(err) };
			}
		}
		case "save-web-media": {
			const url = args[0];
			if (typeof url !== "string" || !url) return { ok: false, error: "Not a valid URL" };
			const named = (args[1] && typeof args[1] === "object" ? args[1] : {}) as { name?: unknown; folder?: unknown };
			try {
				const link = await saveWebMedia(url, { name: str(named.name) || null, folder: str(named.folder) || null });
				return link ? { ok: true, link } : { ok: false, error: "The file could not be saved" };
			} catch (err) {
				return { ok: false, error: err instanceof Error ? err.message : String(err) };
			}
		}
		default: {
			if (!name.startsWith("library-")) throw new Error("unknown call");
			const channel = name.slice("library-".length);
			if (channel === "link" || channel === "relink") return null;
			const handler = handlers.get(`desktop:library-${channel}`);
			if (!handler) throw new Error("unknown call");
			return handler({ senderFrame: { url: "", parent: null } }, ...args);
		}
	}
}

// ---------------------------------------------------------------- HTTP helpers

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
	if (res.headersSent) return;
	const text = typeof body === "string" ? body : JSON.stringify(body);
	const type = typeof body === "string" && text.startsWith("<") ? "text/html; charset=utf-8" : "application/json";
	res.writeHead(status, {
		"Content-Type": type,
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
		...headers,
	});
	res.end(text);
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > limit) throw new Error("too large");
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks);
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
	return new URLSearchParams((await readBody(req, 20_000)).toString("utf8"));
}

function publicOrigin(req: IncomingMessage): string {
	const host = String(req.headers.host || "").replace(/[^A-Za-z0-9.:[\]-]/g, "");
	return `https://${host}`;
}

/** Forward a request to a loopback server and stream the answer back. `rewrite` edits text answers (JSON, CSS, HTML). */
function forward(
	req: IncomingMessage,
	res: ServerResponse,
	target: { port: number; path: string },
	rewrite?: (text: string, type: string) => string,
): void {
	const headers = { ...req.headers, host: `127.0.0.1:${target.port}`, "accept-encoding": "identity" };
	delete headers.origin;
	delete headers.cookie;
	const upstream = http.request({ host: "127.0.0.1", port: target.port, method: req.method, path: target.path, headers }, (answer) => {
		const type = String(answer.headers["content-type"] || "");
		const out: Record<string, string | string[]> = {};
		for (const [key, value] of Object.entries(answer.headers)) {
			if (value === undefined || key.startsWith("access-control-") || key === "content-length" || key === "transfer-encoding") continue;
			out[key] = value;
		}
		const textual = rewrite && /^(text\/html|text\/css|application\/json)/.test(type);
		if (!textual) {
			if (answer.headers["content-length"]) out["content-length"] = String(answer.headers["content-length"]);
			res.writeHead(answer.statusCode ?? 502, out);
			answer.pipe(res);
			return;
		}
		const chunks: Buffer[] = [];
		answer.on("data", (chunk: Buffer) => chunks.push(chunk));
		answer.on("end", () => {
			const body = Buffer.from(rewrite(Buffer.concat(chunks).toString("utf8"), type), "utf8");
			out["content-length"] = String(body.length);
			res.writeHead(answer.statusCode ?? 502, out);
			res.end(body);
		});
		answer.on("error", () => res.destroy());
	});
	upstream.on("error", () => {
		if (!res.headersSent) send(res, 502, { error: "that part of the editor is not answering" });
		else res.destroy();
	});
	res.on("close", () => upstream.destroy());
	req.pipe(upstream);
}

function assetPort(): number {
	return Number(new URL(assetOrigin()).port);
}

// ---------------------------------------------------------------- the front server

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
	const url = new URL(req.url || "/", "https://editor.invalid");
	const p = url.pathname;
	const ip = String(req.socket.remoteAddress || "");

	if (p === "/__ae/login" && req.method === "GET") return send(res, 200, loginPage({ lang: pageLang(req.headers["accept-language"], req.headers.cookie), error: "", firstPasswordFile: fs.existsSync(PASSWORD_FILE) }));
	if (p === "/__ae/login" && req.method === "POST") {
		if (tooManyFailures(ip)) return send(res, 429, loginPage({ lang: pageLang(req.headers["accept-language"], req.headers.cookie), error: "Too many tries. Wait ten minutes.", firstPasswordFile: false }));
		const form = await readForm(req);
		const given = form.get("password") || "";
		// Until the first password is replaced, this instance's ID signs in too.
		const byInstanceId = passwordState().mustChange && instanceIdSignIn(given, await ec2InstanceId());
		if (!byInstanceId && !passwordMatches(given)) {
			failures.get(ip)?.push(Date.now());
			return send(res, 401, loginPage({ lang: pageLang(req.headers["accept-language"], req.headers.cookie), error: "That password is not right.", firstPasswordFile: fs.existsSync(PASSWORD_FILE) }));
		}
		const sid = newSession();
		return send(res, 303, "", { Location: passwordState().mustChange ? "/__ae/settings" : "/guest", "Set-Cookie": sessionCookie(sid) });
	}

	const sid = sessionOf(req);
	if (!sid) {
		if (p.startsWith("/__ae/rpc/") || p.startsWith("/__ae/local/") || req.method !== "GET") return send(res, 401, { error: "sign in" });
		return send(res, 303, "", { Location: "/__ae/login" });
	}
	const mustChange = passwordState().mustChange;

	if (p === "/__ae/settings" && req.method === "GET") {
		const ipNow = await ec2PublicIp();
		return send(
			res,
			200,
			settingsPage({
				lang: pageLang(req.headers["accept-language"], req.headers.cookie),
				mustChange,
				tls: tlsStatus(),
				address: ipNow ? `https://${ipNow}` : publicOrigin(req),
				message: url.searchParams.get("m") || "",
				connections: connections.summaries(),
			}),
		);
	}
	if (p === "/__ae/password" && req.method === "POST") {
		const form = await readForm(req);
		const next = form.get("next") || "";
		// The first change follows a sign-in moments ago (instance ID or first password): it asks only for the new one.
		if (!mustChange && !passwordMatches(form.get("current") || "")) return send(res, 303, "", { Location: "/__ae/settings?m=The+current+password+is+not+right." });
		if (next.length < 12) return send(res, 303, "", { Location: "/__ae/settings?m=Use+at+least+12+characters." });
		if (next !== form.get("confirm")) return send(res, 303, "", { Location: "/__ae/settings?m=The+two+new+passwords+differ." });
		setPassword(next);
		sessions = {};
		const fresh = newSession();
		return send(res, 303, "", { Location: "/guest", "Set-Cookie": sessionCookie(fresh) });
	}
	if (p === "/__ae/logout" && req.method === "POST") {
		delete sessions[sid];
		writeJson("sessions.json", sessions);
		return send(res, 303, "", { Location: "/__ae/login", "Set-Cookie": `${SESSION_COOKIE}=; Path=/; Max-Age=0; Secure` });
	}
	if (mustChange) {
		if (req.method === "GET" && !p.startsWith("/__ae/")) return send(res, 303, "", { Location: "/__ae/settings" });
		return send(res, 403, { error: "Set a new password first." });
	}

	if (p === "/__ae/tls" && req.method === "GET") return send(res, 200, tlsStatus());
	if (p === "/__ae/tls/trusted" && req.method === "POST") {
		const form = await readForm(req);
		if (form.get("acceptTerms") !== "yes") return send(res, 303, "", { Location: "/__ae/settings?m=Accept+the+Let%E2%80%99s+Encrypt+Subscriber+Agreement+first." });
		try {
			await getTrustedCertificate(form.get("staging") === "yes");
			return send(res, 303, "", { Location: "/__ae/settings?m=Trusted+certificate+in+place.+Reload+the+page." });
		} catch (err) {
			return send(res, 303, "", { Location: `/__ae/settings?m=${encodeURIComponent(err instanceof Error ? err.message : String(err))}` });
		}
	}
	if (p === "/__ae/tls/self-signed" && req.method === "POST") {
		writeJson(path.join("tls", "trusted.json"), { ...trustedConfig(), enabled: false });
		front.setSecureContext(selfSignedPair());
		return send(res, 303, "", { Location: "/__ae/settings?m=Back+to+the+self-signed+certificate." });
	}

	const connect = await handleConnections(req, res, url);
	if (connect !== false) return;

	if (p === "/__ae/bridge.js" && req.method === "GET") {
		return send(res, 200, bridgeScript({ version: VERSION, platform: process.platform, arch: process.arch }), {
			"Content-Type": "text/javascript; charset=utf-8",
		});
	}
	const rpc = /^\/__ae\/rpc\/([a-z-]+)$/.exec(p);
	if (rpc && req.method === "POST") {
		if (!BRIDGE_CHANNELS.has(rpc[1])) return send(res, 404, { error: "unknown call" });
		let args: unknown[] = [];
		try {
			const body = JSON.parse((await readBody(req, 2_000_000)).toString("utf8") || "{}") as { args?: unknown };
			args = Array.isArray(body.args) ? body.args : [];
		} catch {
			return send(res, 400, { error: "bad request" });
		}
		try {
			const result = await callBridge(rpc[1], args);
			const text = rewriteLoopback(JSON.stringify({ result: result ?? null }), assetOrigin(), `${publicOrigin(req)}/__ae/local`);
			return send(res, 200, text, { "Content-Type": "application/json" });
		} catch (err) {
			return send(res, 500, { error: err instanceof Error ? err.message : String(err) });
		}
	}
	if (p === "/__ae/mirror" && req.method === "GET") {
		// A model or font the machine holds, for a page's fetch of the network address (bridge.js).
		const asked = url.searchParams.get("u") || "";
		const local = localUrlFor(asked);
		if (!local) return send(res, 404, { error: "not on this machine" });
		const target = new URL(local);
		return forward(req, res, { port: Number(target.port), path: target.pathname + target.search }, (text) =>
			rewriteLoopback(text, assetOrigin(), `${publicOrigin(req)}/__ae/local`),
		);
	}
	if (p.startsWith("/__ae/local/")) {
		return forward(req, res, { port: assetPort(), path: p.slice("/__ae/local".length) + url.search }, (text) =>
			rewriteLoopback(text, assetOrigin(), `${publicOrigin(req)}/__ae/local`),
		);
	}
	if (p === "/" || p === "/app") return send(res, 303, "", { Location: "/guest" });

	// Everything else is the editor itself.
	return forward(req, res, { port: LOCAL_PORT, path: p + url.search }, (text, type) => (type.startsWith("text/html") ? injectBridge(text) : text));
}

function back(res: ServerResponse, message: string): void {
	send(res, 303, "", { Location: `/__ae/settings?m=${encodeURIComponent(message)}#connections` });
}

/** The connection routes; false when the request is not one of them. */
async function handleConnections(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void | false> {
	const p = url.pathname;
	if (!p.startsWith("/__ae/connect/") && p !== "/__ae/save" && p !== "/__ae/review") return false;
	const origin = publicOrigin(req);
	try {
		if (p === "/__ae/connect/actioneditor" && req.method === "POST") {
			return send(res, 303, "", { Location: await connections.actionEditorStart(`${origin}/__ae/connect/actioneditor/callback`) });
		}
		if (p === "/__ae/connect/actioneditor/callback" && req.method === "GET") {
			await connections.actionEditorFinish(url.searchParams);
			return back(res, "Signed in to your Action Editor account.");
		}
		if (p === "/__ae/connect/highlevel" && req.method === "POST") {
			const form = await readForm(req);
			connections.setHighLevel({ token: form.get("token") || "", locationId: form.get("locationId") || "", folderId: form.get("folderId") || "" });
			return back(res, "HighLevel connected.");
		}
		if (p === "/__ae/connect/s3" && req.method === "POST") {
			const form = await readForm(req);
			connections.setS3({
				bucket: form.get("bucket") || "",
				region: form.get("region") || "",
				prefix: form.get("prefix") || "",
				accessKeyId: form.get("accessKeyId") || "",
				secretAccessKey: form.get("secretAccessKey") || "",
			});
			return back(res, "S3 bucket connected.");
		}
		if (p === "/__ae/connect/disconnect" && req.method === "POST") {
			const form = await readForm(req);
			connections.disconnect(form.get("provider") || "");
			return back(res, "Disconnected.");
		}
		if (p === "/__ae/save" && req.method === "POST") {
			// One file from the page (an export) to a connected service, through a temporary file here.
			const provider = url.searchParams.get("provider") || "";
			const name = url.searchParams.get("name") || "file";
			const dir = fs.mkdtempSync(path.join(DATA, "save-"));
			const file = path.join(dir, "upload");
			try {
				await pipeline(req, fs.createWriteStream(file));
				const saved = await connections.saveFile(provider, { filePath: file, name, type: String(req.headers["content-type"] || "") });
				return send(res, 200, { ok: true, url: saved.url });
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		}
		if (p === "/__ae/review" && req.method === "POST") {
			// A To review video into the signed-in account's review queue, with its copy in ?copy= (JSON).
			let copy: Record<string, unknown> = {};
			try {
				copy = JSON.parse(url.searchParams.get("copy") || "{}") as Record<string, unknown>;
			} catch {
				return send(res, 400, { error: "copy is not JSON" });
			}
			const dir = fs.mkdtempSync(path.join(DATA, "review-"));
			const file = path.join(dir, "upload");
			try {
				await pipeline(req, fs.createWriteStream(file));
				const sent = await connections.sendToReview({
					filePath: file,
					name: url.searchParams.get("name") || "video.mp4",
					type: String(req.headers["content-type"] || "video/mp4"),
					title: str(copy.title),
					description: str(copy.description),
					hashtags: Array.isArray(copy.hashtags) ? copy.hashtags.filter((t): t is string => typeof t === "string") : [],
					durationSec: typeof copy.durationSec === "number" ? copy.durationSec : undefined,
					ratioId: str(copy.ratioId) || undefined,
					pipelineId: str(copy.pipelineId) || undefined,
					footageGaps: Array.isArray(copy.footageGaps) ? copy.footageGaps : undefined,
				});
				return send(res, 200, { ok: true, ...sent });
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (p === "/__ae/save" || p === "/__ae/review") return send(res, 502, { error: message });
		return back(res, message);
	}
	return send(res, 404, { error: "not found" });
}

const front = https.createServer(currentTls(), (req, res) => {
	handle(req, res).catch((err) => {
		log("front", `error on ${req.method} ${req.url}: ${err instanceof Error ? err.message : String(err)}`);
		if (!res.headersSent) send(res, 500, { error: "something went wrong" });
		else res.destroy();
	});
});

async function main(): Promise<void> {
	initLog(path.join(DATA, "logs"));
	log("app", `Action Editor server ${VERSION}, instance ${(await ec2InstanceId()) || "unknown"}`);
	passwordState();
	await startAssetServer();
	registerLibraryIpc(() => true);
	// The H.264 encoder: Cisco's OpenH264, downloaded onto this machine as the desktop app does on Linux.
	void ensureOpenH264().catch((err: unknown) => log("media", `OpenH264: ${err instanceof Error ? err.message : String(err)}`));
	await startServer();
	front.listen(PORT, "0.0.0.0", () => log("front", `https on ${PORT}`));
	setTimeout(() => void renewTrusted(), 60_000);
	setInterval(() => void renewTrusted(), 6 * 3600_000);
}

main().catch((err) => {
	log("app", `could not start: ${err instanceof Error ? err.stack || err.message : String(err)}`);
	process.exit(1);
});
