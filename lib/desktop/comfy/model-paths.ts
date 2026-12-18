/**
 * Our model folder, linked into a person's ComfyUI (plan decision D8): the
 * app downloads into a folder of its own and adds one entry to ComfyUI's
 * extra model paths file, so their folders stay theirs and an uninstall is
 * clean. Also where ComfyUI Desktop keeps its settings.
 *
 * Pure: paths and file text in, paths and file text out.
 */

/** The top-level key of our entry in the extra model paths file. */
export const MODEL_PATHS_KEY = "action_editor";

/**
 * Which extra model paths file this ComfyUI reads, from the command line it
 * was started with (`/system_stats` argv):
 *  1. `--extra-model-paths-config <file>` (ComfyUI Desktop starts it so; the last one given),
 *  2. `extra_model_paths.yaml` beside its main.py when argv[0] is a full path,
 *  3. beside main.py in a folder the person picked.
 * null: ask the person for their ComfyUI folder.
 */
export function modelPathsFileFor(argv: readonly string[], pickedFolder: string | null, sep: "/" | "\\" = "/"): string | null {
	let fromFlag: string | null = null;
	argv.forEach((arg, index) => {
		if (arg === "--extra-model-paths-config" && argv[index + 1] && !argv[index + 1].startsWith("--")) fromFlag = argv[index + 1];
	});
	if (fromFlag) return fromFlag;
	const main = argv[0] ?? "";
	const absolute = main.startsWith("/") || /^[A-Za-z]:[\\/]/.test(main);
	if (absolute && /[\\/]main\.py$/.test(main)) return main.replace(/main\.py$/, "extra_model_paths.yaml");
	if (pickedFolder) return `${pickedFolder.replace(/[\\/]+$/, "")}${sep}extra_model_paths.yaml`;
	return null;
}

/** A path as a single-quoted YAML scalar: backslashes are literal there, a quote is doubled. */
function yamlQuote(text: string): string {
	return `'${text.replace(/'/g, "''")}'`;
}

/** Our entry: the base folder and one line per model folder in it. */
export function modelPathsEntry(baseDir: string, folders: readonly string[]): string {
	const lines = [`${MODEL_PATHS_KEY}:`, `    base_path: ${yamlQuote(baseDir)}`];
	for (const folder of [...new Set(folders)].sort()) lines.push(`    ${folder}: ${folder}`);
	return `${lines.join("\n")}\n`;
}

/**
 * The file's text with our entry in it: an earlier one of ours is replaced
 * where it stood, and everything else (their own entries, comments) is kept
 * as it was. An empty or missing file becomes just our entry.
 */
export function withModelPathsEntry(existing: string | null, entry: string): string {
	const text = (existing ?? "").replace(/\r\n/g, "\n");
	const lines = text ? text.split("\n") : [];
	const start = lines.findIndex((line) => line.trimEnd() === `${MODEL_PATHS_KEY}:`);
	if (start < 0) {
		const body = text.replace(/\n*$/, "");
		return body ? `${body}\n\n${entry}` : entry;
	}
	let end = start + 1;
	// The entry runs while lines are indented, blank, or comments.
	while (end < lines.length && (lines[end] === "" || /^\s/.test(lines[end]) || lines[end].startsWith("#"))) end++;
	// Trailing blank lines belong to whatever follows.
	while (end > start + 1 && lines[end - 1] === "") end--;
	const before = lines.slice(0, start).join("\n");
	const after = lines.slice(end).join("\n");
	return [before, entry.replace(/\n$/, ""), after].filter((part) => part !== "").join("\n").replace(/\n*$/, "\n");
}

/** Our entry taken out again (Local AI removed); null when nothing else is left. */
export function withoutModelPathsEntry(existing: string): string | null {
	const replaced = withModelPathsEntry(existing, `${MODEL_PATHS_KEY}:\n`);
	const lines = replaced.split("\n");
	const at = lines.findIndex((line) => line.trimEnd() === `${MODEL_PATHS_KEY}:`);
	if (at >= 0) lines.splice(at, 1);
	const rest = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
	return rest ? `${rest}\n` : null;
}

/** ComfyUI Desktop's settings file (`config.json`) on each system, from its app data folder. */
export function comfyDesktopConfigPath(platform: string, home: string, env: Record<string, string | undefined>): string {
	if (platform === "darwin") return `${home}/Library/Application Support/ComfyUI/config.json`;
	if (platform === "win32") return `${env.APPDATA || `${home}\\AppData\\Roaming`}\\ComfyUI\\config.json`;
	return `${env.XDG_CONFIG_HOME || `${home}/.config`}/ComfyUI/config.json`;
}

/**
 * The base folder ComfyUI Desktop's settings name, or null. Only a hint: a
 * removed ComfyUI Desktop leaves its settings behind (seen on a Mac,
 * 2026-12-03), so the caller checks the folder exists before calling it found.
 */
export function comfyDesktopBasePath(configText: string | null): string | null {
	if (!configText) return null;
	try {
		const config = JSON.parse(configText) as { basePath?: unknown };
		return typeof config.basePath === "string" && config.basePath.trim() ? config.basePath.trim() : null;
	} catch {
		return null;
	}
}

/** The loopback addresses a ComfyUI is looked for at: the classic port, then ComfyUI Desktop's. */
export const COMFY_CANDIDATE_ORIGINS: readonly string[] = ["http://127.0.0.1:8188", "http://127.0.0.1:8000"];

/** A typed address, kept to this computer: http(s)://127.0.0.1|localhost[:port], nothing after the port. */
export function normalizeComfyOrigin(raw: string): string | null {
	let text = String(raw || "").trim();
	if (!text) return null;
	if (!/^[a-z]+:\/\//i.test(text)) text = `http://${text}`;
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return null;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost" && url.hostname !== "[::1]") return null;
	if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) return null;
	return `${url.protocol}//${url.host}`;
}
