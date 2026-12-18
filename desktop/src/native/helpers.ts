/**
 * The native programs that ship with the app (scripts/desktop/fetch-binaries.mjs)
 * and the one that runs as a service: llama-server, the local language model.
 *
 * It is started when a page first asks for a model, on a loopback port of its
 * own, with a key made for this launch, and stopped after ten minutes with no
 * request. One model at a time: asking for another stops the first.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { app } from "electron";
import { log } from "../log";
import { hardwareReport } from "./hardware";
import { directorModelUrl } from "../../../lib/llm/backends/director-9b";

const IDLE_STOP_MS = 10 * 60 * 1000;
/**
 * How long a model may take to load. Two minutes on a computer; the AWS editor
 * sets AE_LLM_START_TIMEOUT_MS higher, since a new EC2 disk reads each file
 * from the image's snapshot slowly the first time (a 2.7 GB model can take
 * minutes before ae-warm has read it).
 */
const START_TIMEOUT_MS = Number(process.env.AE_LLM_START_TIMEOUT_MS) > 0 ? Number(process.env.AE_LLM_START_TIMEOUT_MS) : 120 * 1000;
/**
 * Read the model file straight through instead of mapping it (llama.cpp's
 * `--load-mode none`; this build has no `--no-mmap`). On a new EC2 disk a
 * mapped file is fetched in small scattered pieces, each a slow trip to the
 * snapshot (the 9B took over 15 minutes); one pass is many times faster.
 * The AWS editor sets AE_LLM_NO_MMAP=1.
 */
const NO_MMAP = process.env.AE_LLM_NO_MMAP === "1";

/** Where a shipped program's folder is: inside the app, or in the repo when run from source. */
export function programDir(name: string): string {
	const target = `${process.platform}-${process.arch}`;
	if (app.isPackaged) return path.join(process.resourcesPath, "bin", name);
	return path.resolve(__dirname, "..", "resources", "bin", target, name);
}

export function programPath(name: string, program: string): string | null {
	const file = path.join(programDir(name), process.platform === "win32" ? `${program}.exe` : program);
	return fs.existsSync(file) ? file : null;
}

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as net.AddressInfo;
			server.close(() => resolve(port));
		});
	});
}

interface Running {
	child: ChildProcess;
	modelFile: string;
	/** The vision projector it was started with, when any. */
	mmproj: string | null;
	port: number;
	ready: Promise<void>;
}

/** The key llama-server asks for, new on every launch of the app. */
export const llmKey = randomBytes(24).toString("hex");

let running: Running | null = null;
let idleTimer: NodeJS.Timeout | null = null;

function touch(): void {
	if (idleTimer) clearTimeout(idleTimer);
	idleTimer = setTimeout(() => {
		log("llm", "idle for ten minutes: stopping");
		stopLlm();
	}, IDLE_STOP_MS);
}

export function stopLlm(): void {
	if (idleTimer) clearTimeout(idleTimer);
	idleTimer = null;
	const was = running;
	running = null;
	if (was && was.child.exitCode === null) was.child.kill();
}

/** The port of the running server, for the proxy; null when none is up. Counts as use. */
export function llmPort(): number | null {
	if (!running) return null;
	touch();
	return running.port;
}

/** The same port, asked without counting as use: for refusing a plugin's request to it. */
export function llmPortIfRunning(): number | null {
	return running?.port ?? null;
}

async function waitHealthy(port: number, child: ChildProcess): Promise<void> {
	const deadline = Date.now() + START_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if (child.exitCode !== null) throw new Error(`the language model program stopped (code ${child.exitCode})`);
		try {
			const res = await fetch(`http://127.0.0.1:${port}/health`);
			if (res.ok) return;
		} catch {
			/* not listening yet */
		}
		await new Promise((r) => setTimeout(r, 300));
	}
	const minutes = Math.round(START_TIMEOUT_MS / 60_000);
	throw new Error(`the language model did not load in ${minutes === 2 ? "two" : minutes} minutes`);
}

/**
 * Start the server for a model the page named by its address. The AI Director's
 * 4B becomes the 9B on a machine with a 10 GB+ card that holds the 9B's file
 * (lib/llm/backends/director-9b.ts); if the 9B will not start, the 4B does.
 * False when this machine has no file for the address.
 */
export async function startLlmForUrl(modelUrl: string, modelFileFor: (url: string) => string | null): Promise<boolean> {
	const { facts } = await hardwareReport();
	const nineUrl = directorModelUrl(modelUrl, facts);
	const nineFile = nineUrl !== modelUrl ? modelFileFor(nineUrl) : null;
	if (nineFile) {
		try {
			await startLlm(nineFile);
			return true;
		} catch (err) {
			log("llm", `the 9B did not start (${err instanceof Error ? err.message : String(err)}): starting the 4B`);
		}
	}
	const file = modelFileFor(modelUrl);
	if (!file) return false;
	await startLlm(file);
	return true;
}

/** The model file the server is running now, or null. */
export function llmRunningFile(): string | null {
	return running && running.child.exitCode === null ? running.modelFile : null;
}

/**
 * Start the server on a model file (or keep the one already up for that file).
 * `mmproj` adds a vision projector; `args` are more llama-server flags (the job
 * host's vision model takes the boxes' context and cache settings).
 */
export async function startLlm(modelFile: string, opts: { mmproj?: string; args?: string[] } = {}): Promise<void> {
	const mmproj = opts.mmproj ?? null;
	if (running && running.modelFile === modelFile && running.mmproj === mmproj && running.child.exitCode === null) {
		touch();
		return running.ready;
	}
	stopLlm();
	const program = programPath("llama", "llama-server");
	if (!program) throw new Error("this copy of the app has no language model program");
	const { plan } = await hardwareReport();
	const port = await freePort();
	const args = [
		"--model", modelFile,
		"--host", "127.0.0.1",
		"--port", String(port),
		"--api-key", llmKey,
		"--threads", String(plan.threads),
		"--gpu-layers", plan.useGpu ? "999" : "0",
		"--parallel", "1",
		"--no-webui",
		"--offline",
		...(NO_MMAP ? ["--load-mode", "none"] : []),
		...(mmproj ? ["--mmproj", mmproj] : []),
		...(opts.args ?? []),
	];
	log("llm", `starting on ${path.basename(modelFile)} (threads ${plan.threads}, graphics ${plan.useGpu ? "on" : "off"})`);
	const child = spawn(program, args, { cwd: path.dirname(program), stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
	let lastLines = "";
	child.stderr?.on("data", (chunk: Buffer) => {
		lastLines = (lastLines + chunk.toString("utf8")).slice(-2000);
	});
	child.once("exit", (code) => {
		if (running?.child === child) running = null;
		if (code) log("llm", `stopped with code ${code}: ${lastLines.split("\n").slice(-4).join(" | ")}`);
	});
	const ready = waitHealthy(port, child).then(
		() => log("llm", "ready"),
		(err) => {
			if (child.exitCode === null) child.kill();
			throw err;
		},
	);
	running = { child, modelFile, mmproj, port, ready };
	touch();
	return ready;
}

app.on("will-quit", stopLlm);
