/**
 * The bundled copy of the editor: a Node server, run as a child of the app on
 * a fixed loopback port. The port never changes, because the browser keys
 * everything a page stores to its address: a different port would look like
 * an empty app.
 *
 * The copy is built by scripts/desktop/build-web.mjs: the TanStack Start
 * server (Nitro's node-server) in .output-desktop/, started from
 * server/index.mjs.
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { app, utilityProcess, type UtilityProcess } from "electron";
import { log } from "./log";
import { LOCAL_ORIGIN, LOCAL_PORT } from "./origins";

let child: UtilityProcess | null = null;

type BundledServer = {
	/** The folder that holds the whole server: resources/server in the packaged app. */
	dir: string;
	entry: string;
};

/**
 * The server to start: in resources/server in the packaged app
 * (scripts/after-pack.cjs), and in the repo's build output (.output-desktop)
 * when run from source.
 */
export function bundledServer(): BundledServer {
	const dir = app.isPackaged ? path.join(process.resourcesPath, "server") : path.resolve(__dirname, "..", "..", ".output-desktop");
	return { dir, entry: path.join(dir, "server", "index.mjs") };
}

/** Where the server is: inside the packaged app, or in the repo's build output when run from source. */
export function serverDir(): string {
	return bundledServer().dir;
}

/**
 * The public switches the build was made with (desktop-env.json beside
 * the server, written by scripts/desktop/build-web.mjs). The browser's chunks
 * have them written in, and the server reads its environment when it runs, so
 * it is given the same ones: a page is then rendered on the server as the
 * browser will render it.
 */
function builtPublicEnv(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	try {
		const read = JSON.parse(fs.readFileSync(path.join(dir, "desktop-env.json"), "utf8")) as Record<string, unknown>;
		for (const [key, value] of Object.entries(read)) {
			if (key.startsWith("PUBLIC_") && typeof value === "string") out[key] = value;
		}
	} catch {
		// No file: the two switches named below are enough to serve the editor.
	}
	return out;
}

/** Whether something already listens on the port (another program, since a second copy of the app never starts). */
export function portInUse(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = net.connect({ port, host: "127.0.0.1" });
		socket.once("connect", () => {
			socket.destroy();
			resolve(true);
		});
		socket.once("error", () => resolve(false));
		socket.setTimeout(1500, () => {
			socket.destroy();
			resolve(false);
		});
	});
}

async function answers(url: string): Promise<boolean> {
	try {
		const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(3000) });
		return res.status > 0 && res.status < 500;
	} catch {
		return false;
	}
}

/**
 * Starts the server and resolves once it answers. The child gets a short,
 * explicit environment: nothing from the shell the app was started in.
 */
export async function startServer(): Promise<void> {
	const { dir, entry } = bundledServer();
	if (!fs.existsSync(entry)) {
		throw new Error(`The editor's local server is missing (${entry}).`);
	}
	log("server", `starting ${entry}`);
	child = utilityProcess.fork(entry, [], {
		cwd: dir,
		stdio: "pipe",
		serviceName: "Action Editor server",
		env: {
			...builtPublicEnv(dir),
			NODE_ENV: "production",
			PORT: String(LOCAL_PORT),
			// This computer only: Nitro reads HOST, and without it would listen
			// on every network the computer is on.
			HOST: "127.0.0.1",
			NITRO_HOST: "127.0.0.1",
			NITRO_PORT: String(LOCAL_PORT),
			PUBLIC_DESKTOP: "1",
			PUBLIC_GUEST_EDITOR: "1",
		},
	});
	child.stdout?.on("data", (chunk: Buffer) => log("server", chunk.toString().trimEnd()));
	child.stderr?.on("data", (chunk: Buffer) => log("server", chunk.toString().trimEnd()));
	child.once("exit", (code) => {
		log("server", `exited with code ${code}`);
		child = null;
	});

	const deadline = Date.now() + 60_000;
	while (Date.now() < deadline) {
		if (!child) throw new Error("The editor's local server stopped while starting.");
		if (await answers(`${LOCAL_ORIGIN}/guest`)) {
			log("server", "ready");
			return;
		}
		await new Promise((r) => setTimeout(r, 250));
	}
	throw new Error("The editor's local server did not start within a minute.");
}

export function stopServer(): void {
	child?.kill();
	child = null;
}
