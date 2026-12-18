/**
 * Help → Export Diagnostics: one text file a person can send with a problem
 * report. It holds what the app is, what the computer is, and the end of the
 * app's own log. Nothing from a project, no file names from the library, no
 * account details: the log lines are the app's own (start-up, the local
 * server, refused requests in the offline test).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { app, type BrowserWindow, dialog } from "electron";
import { log, logDir } from "./log";

const LOG_TAIL_BYTES = 200 * 1024;

function tail(file: string, bytes: number): string {
	try {
		const size = fs.statSync(file).size;
		const start = Math.max(0, size - bytes);
		const fd = fs.openSync(file, "r");
		try {
			const buf = Buffer.alloc(size - start);
			fs.readSync(fd, buf, 0, buf.length, start);
			return buf.toString("utf8");
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return "(no log file)";
	}
}

/** The home folder's path names the person; the report says "~" instead. */
function withoutHome(text: string): string {
	const home = os.homedir();
	return home ? text.split(home).join("~") : text;
}

export async function diagnosticsText(mode: string): Promise<string> {
	let gpu = "unknown";
	try {
		const info = (await app.getGPUInfo("basic")) as {
			gpuDevice?: Array<{ vendorId?: number; deviceId?: number; active?: boolean; driverVersion?: string }>;
		};
		gpu =
			(info.gpuDevice ?? [])
				.map(
					(d) =>
						`vendor 0x${(d.vendorId ?? 0).toString(16)} device 0x${(d.deviceId ?? 0).toString(16)}${d.driverVersion ? ` driver ${d.driverVersion}` : ""}${d.active ? " (active)" : ""}`,
				)
				.join("; ") || "none reported";
	} catch {
		/* left as unknown */
	}
	const cpus = os.cpus();
	const lines = [
		`Action Editor ${app.getVersion()} (${app.isPackaged ? "installed" : "from source"})`,
		`Written ${new Date().toISOString()}`,
		`Showing: ${mode}`,
		"",
		`System: ${process.platform} ${os.release()} ${process.arch}`,
		`Processor: ${cpus[0]?.model ?? "unknown"}, ${cpus.length} cores`,
		`Memory: ${(os.totalmem() / 2 ** 30).toFixed(1)} GB, ${(os.freemem() / 2 ** 30).toFixed(1)} GB free`,
		`Graphics: ${gpu}`,
		`Electron ${process.versions.electron}, Chromium ${process.versions.chrome}, Node ${process.versions.node}`,
		"",
		"---- end of the app's log ----",
		tail(path.join(logDir() ?? "", "app.log"), LOG_TAIL_BYTES),
	];
	return withoutHome(lines.join("\n"));
}

/** Ask where to save the report and write it there. */
export async function exportDiagnostics(window: BrowserWindow | null, mode: string): Promise<void> {
	const stamp = new Date().toISOString().slice(0, 10);
	const options = {
		title: "Export Diagnostics",
		defaultPath: path.join(app.getPath("desktop"), `action-editor-diagnostics-${stamp}.txt`),
		filters: [{ name: "Text", extensions: ["txt"] }],
	};
	const picked = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
	if (picked.canceled || !picked.filePath) return;
	try {
		fs.writeFileSync(picked.filePath, await diagnosticsText(mode), "utf8");
		log("diagnostics", "report written");
	} catch (err) {
		dialog.showErrorBox("The report could not be saved", err instanceof Error ? err.message : String(err));
	}
}
