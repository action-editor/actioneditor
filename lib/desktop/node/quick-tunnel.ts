/**
 * A public address for the desktop app's agent endpoint, while the person has
 * it switched on: Cloudflare's `cloudflared tunnel --url`, a "quick tunnel".
 * It needs no Cloudflare account and none of our servers. Cloudflare documents
 * quick tunnels as for testing and development: no uptime promise, a new
 * random address on every start, no Server-Sent Events, and 429 past 200
 * requests in flight. One person's AI app is well inside that.
 *
 * cloudflared is not in the installer. It is fetched from Cloudflare's own
 * release on GitHub the first time the option is switched on, and used only
 * when the file's SHA-256 is the one written here. Node only.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const CLOUDFLARED_VERSION = "2026.11.1";

interface Asset {
	file: string;
	sha256: string;
	bytes: number;
}

/** From the release's own asset list (api.github.com/repos/cloudflare/cloudflared/releases), read 2026-11-21. */
export const CLOUDFLARED_ASSETS: Record<string, Asset> = {
	"darwin-arm64": { file: "cloudflared-darwin-arm64.tgz", sha256: "02fe4bcf08f2c09699cff30658228a739a0c47fb75f3653d1b8772a27ade4462", bytes: 19898712 },
	"darwin-x64": { file: "cloudflared-darwin-amd64.tgz", sha256: "5e0403b188dfee71fbd9b995e7dc9910d61b661c52371935ab6475d41185632f", bytes: 21857340 },
	"linux-x64": { file: "cloudflared-linux-amd64", sha256: "97bb3b02d23a5980fc9c15a1a270e692da1923f103f920d5b16d4931d5ab55e7", bytes: 40346301 },
	"linux-arm64": { file: "cloudflared-linux-arm64", sha256: "b155cec3e48e489cfb8e5c602769fb8c771083018d8881d68b4d18a791567c5a", bytes: 37818397 },
	"win32-x64": { file: "cloudflared-windows-amd64.exe", sha256: "341deda3db5ec498a0482254d6c38c0b7cf01a30c37bb5dd95d2216d08955e35", bytes: 55483112 },
};

export function cloudflaredAsset(platform: string, arch: string): Asset | null {
	return CLOUDFLARED_ASSETS[`${platform}-${arch}`] ?? null;
}

export function cloudflaredUrl(asset: Asset): string {
	return `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/${asset.file}`;
}

export function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** The public address in a line cloudflared prints, or null. */
export function tunnelUrlIn(line: string): string | null {
	// api.trycloudflare.com is where the program asks for a tunnel; it shows up in its error lines.
	return /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/.exec(line)?.[0] ?? null;
}

function run(cmd: string, args: string[]): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, { stdio: "ignore" });
		child.once("error", reject);
		child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ended with code ${code}`))));
	});
}

export interface EnsureOptions {
	/** Where the program is kept between launches. */
	dir: string;
	platform?: string;
	arch?: string;
	fetch?: typeof fetch;
	log?: (line: string) => void;
}

/**
 * The path of a cloudflared whose download matched the checksum, fetching it
 * when it is not here yet. Throws with words for the person.
 */
export async function ensureCloudflared(opts: EnsureOptions): Promise<string> {
	const platform = opts.platform ?? process.platform;
	const arch = opts.arch ?? process.arch;
	const asset = cloudflaredAsset(platform, arch);
	if (!asset) throw new Error("Sharing with an AI on the web is not available for this kind of computer yet.");
	const home = path.join(opts.dir, CLOUDFLARED_VERSION);
	const program = path.join(home, platform === "win32" ? "cloudflared.exe" : "cloudflared");
	const stamp = path.join(home, "verified");
	// The stamp is written only after the download matched, and names the archive it matched.
	if (fs.existsSync(program) && fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8").trim() === asset.sha256) return program;

	const log = opts.log ?? (() => {});
	const url = cloudflaredUrl(asset);
	log(`fetching ${url}`);
	let bytes: Uint8Array;
	try {
		const res = await (opts.fetch ?? fetch)(url, { redirect: "follow" });
		if (!res.ok) throw new Error(`answered ${res.status}`);
		bytes = new Uint8Array(await res.arrayBuffer());
	} catch (err) {
		throw new Error(`Cloudflare's tunnel program could not be downloaded (${err instanceof Error ? err.message : String(err)}). Check the connection and try again.`);
	}
	const got = sha256Hex(bytes);
	if (got !== asset.sha256) {
		log(`checksum mismatch: wanted ${asset.sha256}, got ${got}`);
		throw new Error("The tunnel program that was downloaded is not the one this app expects, so it was not used.");
	}
	fs.rmSync(home, { recursive: true, force: true });
	fs.mkdirSync(home, { recursive: true });
	if (asset.file.endsWith(".tgz")) {
		const archive = path.join(home, asset.file);
		fs.writeFileSync(archive, bytes);
		await run("tar", ["-xzf", archive, "-C", home]);
		fs.rmSync(archive, { force: true });
	} else {
		fs.writeFileSync(program, bytes);
	}
	if (!fs.existsSync(program)) throw new Error("The tunnel program could not be unpacked.");
	if (platform !== "win32") fs.chmodSync(program, 0o755);
	fs.writeFileSync(stamp, `${asset.sha256}\n`);
	log(`cloudflared ${CLOUDFLARED_VERSION} is in ${home}`);
	return program;
}

export interface QuickTunnel {
	/** https://<random>.trycloudflare.com */
	url: string;
	stop: () => void;
}

export interface StartOptions {
	program: string;
	/** The loopback port the tunnel leads to. */
	port: number;
	/** An empty folder used as the program's home, so a tunnel set-up of the person's own is never read or changed. */
	home: string;
	startTimeoutMs?: number;
	/** The tunnel ended by itself (the program stopped, the network went). */
	onExit?: (reason: string) => void;
	log?: (line: string) => void;
	spawn?: typeof spawn;
	/** Waits before asking again when Cloudflare turns the request away as too many (429). */
	busyRetryMs?: number[];
}

/** Cloudflare turned the quick tunnel request away as too many (seen 2026-12-15: a 429, then the program stops). */
class TunnelBusyError extends Error {}
const BUSY_RETRY_MS = [5_000, 20_000];

/** Cloudflare's answer when it is handing out too many quick tunnels at once. */
export function tunnelBusyIn(line: string): boolean {
	return /status 429|Too Many Requests/i.test(line);
}

/** The arguments: one tunnel to one loopback port, and never an update of itself. */
export function tunnelArgs(port: number): string[] {
	return ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`];
}

/**
 * One quick tunnel. Cloudflare sometimes turns a request away as one too
 * many (a 429): that passes in seconds, so the request is made again a
 * couple of times before the person is told.
 */
export async function startQuickTunnel(opts: StartOptions): Promise<QuickTunnel> {
	const waits = opts.busyRetryMs ?? BUSY_RETRY_MS;
	for (let i = 0; ; i++) {
		try {
			return await startOnce(opts);
		} catch (err) {
			if (!(err instanceof TunnelBusyError)) throw err;
			if (i >= waits.length) throw new Error("Cloudflare is turning away new tunnels just now (too many requests). Try again in a few minutes.");
			opts.log?.(`Cloudflare said too many requests; asking again in ${Math.round(waits[i] / 1000)} s`);
			await new Promise((r) => setTimeout(r, waits[i]));
		}
	}
}

function startOnce(opts: StartOptions): Promise<QuickTunnel> {
	const log = opts.log ?? (() => {});
	fs.mkdirSync(opts.home, { recursive: true });
	const child: ChildProcess = (opts.spawn ?? spawn)(opts.program, tunnelArgs(opts.port), {
		stdio: ["ignore", "pipe", "pipe"],
		// Its own home: no config, credentials or certificate of the person's are in reach.
		env: { HOME: opts.home, USERPROFILE: opts.home, PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "" } as unknown as NodeJS.ProcessEnv,
		windowsHide: true,
	});
	return new Promise((resolve, reject) => {
		let url: string | null = null;
		let stopped = false;
		let busy = false;
		const stop = () => {
			stopped = true;
			child.kill();
		};
		const timer = setTimeout(() => {
			if (url) return;
			stop();
			reject(new Error("Cloudflare did not give an address within a minute. Try again in a moment."));
		}, opts.startTimeoutMs ?? 60_000);
		const read = (chunk: Buffer) => {
			for (const line of chunk.toString().split("\n")) {
				if (!line.trim()) continue;
				log(line.trim().slice(0, 300));
				if (url) continue;
				if (tunnelBusyIn(line)) busy = true;
				const found = tunnelUrlIn(line);
				if (found) {
					url = found;
					clearTimeout(timer);
					resolve({ url: found, stop });
				}
			}
		};
		child.stdout?.on("data", read);
		child.stderr?.on("data", read);
		child.once("error", (err) => {
			clearTimeout(timer);
			if (!url) reject(new Error(`The tunnel program could not start (${err.message}).`));
		});
		child.once("exit", (code) => {
			clearTimeout(timer);
			if (!url) reject(busy ? new TunnelBusyError("busy") : new Error(`The tunnel program stopped before giving an address (code ${code}).`));
			else if (!stopped) opts.onExit?.(`The tunnel program stopped (code ${code}).`);
		});
	});
}
