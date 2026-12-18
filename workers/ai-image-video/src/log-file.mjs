/**
 * Keep the controller's console output in a file as well as the container tty.
 *
 * On a Clore box the controller's stdout goes to the container's tty, which
 * nothing can read back: not SSH, not the Clore order log (startup output
 * only), not strace (not installed, no ptrace). That hid why the editor boxes
 * dropped a Chrome page seconds after it claimed a transcription
 * (2026-11-19). Every console line now also goes to
 * `/data/logs/controller.log` (WORKER_LOG_FILE overrides; "off" disables),
 * timestamped, rotated to `.1` past WORKER_LOG_MAX_BYTES (20 MB). Read it over
 * SSH: `tail -n 300 /data/logs/controller.log`.
 *
 * A write that fails (full disk, read-only mount) turns the file off for the
 * rest of the run; the tty output is never affected.
 */

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { format } from "node:util";

export const DEFAULT_LOG_FILE = "/data/logs/controller.log";
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const METHODS = ["log", "info", "warn", "error"];

let installed = null;

/** One file line: ISO time, level, the console arguments formatted as console does. */
export function formatLogLine(level, args, now = new Date()) {
	const text = format(...args).replace(/\n(?=.)/g, "\n    ");
	return `${now.toISOString()} ${level.toUpperCase()} ${text}\n`;
}

/**
 * Tee console.log/info/warn/error into `path`. Returns the path in use, or
 * null when disabled. Idempotent.
 */
export function installLogFile({
	path = process.env.WORKER_LOG_FILE || DEFAULT_LOG_FILE,
	maxBytes = Number(process.env.WORKER_LOG_MAX_BYTES) || DEFAULT_MAX_BYTES,
	target = console,
} = {}) {
	if (installed) return installed.path;
	if (!path || path === "off") return null;
	try {
		mkdirSync(dirname(path), { recursive: true });
	} catch {
		return null;
	}
	let size = 0;
	try {
		size = statSync(path).size;
	} catch {
		size = 0;
	}
	let broken = false;
	const write = (line) => {
		if (broken) return;
		try {
			if (size + line.length > maxBytes) {
				try {
					renameSync(path, `${path}.1`);
				} catch {
					// No old file to move: start fresh anyway.
				}
				size = 0;
			}
			appendFileSync(path, line);
			size += Buffer.byteLength(line);
		} catch {
			broken = true;
		}
	};
	const originals = {};
	for (const m of METHODS) {
		const orig = target[m].bind(target);
		originals[m] = orig;
		target[m] = (...args) => {
			orig(...args);
			write(formatLogLine(m, args));
		};
	}
	installed = {
		path,
		restore: () => {
			for (const m of METHODS) target[m] = originals[m];
			installed = null;
		},
	};
	write(formatLogLine("info", [`[log-file] controller pid ${process.pid} logging to ${path}`]));
	return path;
}

/** Undo installLogFile (tests). */
export function uninstallLogFile() {
	installed?.restore();
}
