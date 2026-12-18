/**
 * Chrome browsers left running on a pool profile after the pool let go of them.
 *
 * A context whose close() threw or hung is dropped from the pool, but its
 * browser keeps its GPU memory. On the vision 3060 one such browser held 8 GB
 * after a 1080p render, and every Qwen3-VL start after it failed to load.
 * Read /proc rather than `pkill -f`, which also matches the shell that runs it.
 */

import { readFileSync, readdirSync } from "node:fs";

/** Browser processes (not renderers or the GPU process) on a profile under `root`. */
export function profileBrowsers(root, procRoot = "/proc") {
	const out = [];
	let names = [];
	try {
		names = readdirSync(procRoot);
	} catch {
		return out;
	}
	for (const name of names) {
		if (!/^\d+$/.test(name)) continue;
		let argv;
		try {
			argv = readFileSync(`${procRoot}/${name}/cmdline`, "utf8").split("\0");
		} catch {
			continue;
		}
		if (!/chrom/i.test(argv[0] ?? "")) continue;
		if (argv.some((arg) => arg.startsWith("--type="))) continue;
		const flag = argv.find((arg) => arg.startsWith("--user-data-dir="));
		if (!flag) continue;
		const dir = flag.slice("--user-data-dir=".length);
		if (!dir.startsWith(root)) continue;
		out.push({ pid: Number(name), dir });
	}
	return out;
}

/** Kill every pool-profile browser whose profile is not in `keepDirs`. Children exit with it. */
export function killProfileBrowsers(root, keepDirs, opts = {}) {
	const kill = opts.kill ?? ((pid, sig) => process.kill(pid, sig));
	const killed = [];
	for (const browser of profileBrowsers(root, opts.procRoot)) {
		if (keepDirs.has(browser.dir)) continue;
		try {
			kill(browser.pid, "SIGKILL");
			killed.push(browser);
		} catch {
			// already gone
		}
	}
	return killed;
}
