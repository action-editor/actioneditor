/**
 * The app's log: one text file in the data folder, replaced by a fresh one
 * when it passes 2 MB (the last is kept beside it). It holds what the app
 * did, never what a project contains.
 */
import fs from "node:fs";
import path from "node:path";

const MAX_BYTES = 2 * 1024 * 1024;

let logFile: string | null = null;

export function initLog(dir: string): string {
	fs.mkdirSync(dir, { recursive: true });
	logFile = path.join(dir, "app.log");
	try {
		if (fs.statSync(logFile).size > MAX_BYTES) fs.renameSync(logFile, path.join(dir, "app.previous.log"));
	} catch {
		/* no log yet */
	}
	return logFile;
}

export function logDir(): string | null {
	return logFile ? path.dirname(logFile) : null;
}

export function log(area: string, message: string): void {
	const line = `${new Date().toISOString()} [${area}] ${message}\n`;
	if (process.env.AE_DESKTOP_DEVTOOLS === "1" || !logFile) process.stdout.write(line);
	if (!logFile) return;
	try {
		fs.appendFileSync(logFile, line);
	} catch {
		/* a full disk must not stop the app */
	}
}
