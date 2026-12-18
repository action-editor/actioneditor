/**
 * The command lines of scripts/rebuild-source-store.ts and
 * scripts/export-source-records.ts, parsed. Pure: the tests read them.
 */

export class ArgsError extends Error {}

function reader(argv: readonly string[]) {
	const seen = new Set<string>();
	const value = (name: string): string | null => {
		const i = argv.indexOf(name);
		if (i < 0) return null;
		seen.add(name);
		const v = argv[i + 1];
		if (v === undefined || v.startsWith("--")) throw new ArgsError(`${name} needs a value`);
		return v;
	};
	const values = (name: string): string[] => {
		const out: string[] = [];
		argv.forEach((a, i) => {
			if (a !== name) return;
			seen.add(name);
			const v = argv[i + 1];
			if (v === undefined || v.startsWith("--")) throw new ArgsError(`${name} needs a value`);
			out.push(v);
		});
		return out;
	};
	const flag = (name: string): boolean => {
		if (!argv.includes(name)) return false;
		seen.add(name);
		return true;
	};
	/** An option this mode does not read is refused (a value never starts with "--"). */
	const rest = () => {
		const unknown = argv.filter((a) => a.startsWith("--") && !seen.has(a));
		if (unknown.length) throw new ArgsError(`${unknown[0]} is not an option here`);
	};
	return { value, values, flag, rest };
}

const positiveInt = (name: string, v: string | null): number | null => {
	if (v === null) return null;
	const n = Number(v);
	if (!Number.isInteger(n) || n <= 0) throw new ArgsError(`${name} takes a whole number above 0, not ${v}`);
	return n;
};

const positiveNumber = (name: string, v: string | null): number | null => {
	if (v === null) return null;
	const n = Number(v);
	if (!Number.isFinite(n) || n <= 0) throw new ArgsError(`${name} takes a number above 0, not ${v}`);
	return n;
};

// ─── rebuild ─────────────────────────────────────────────────────────────────

export type RebuildArgs =
	| { mode: "proof"; files: number; dir: string | null }
	| { mode: "delete-trial"; prefix: string }
	| {
			mode: "rebuild" | "verify";
			ids: string[] | "all";
			fromDir: string | null;
			into: string | null;
			production: boolean;
	  };

export function parseRebuildArgs(argv: readonly string[]): RebuildArgs {
	const r = reader(argv);
	if (r.flag("--proof")) {
		const files = positiveInt("--files", r.value("--files")) ?? 5;
		const dir = r.value("--dir");
		r.rest();
		if (files > 20) throw new ArgsError("--proof makes at most 20 synthetic files");
		return { mode: "proof", files, dir };
	}
	const trial = r.value("--delete-trial");
	if (trial !== null) {
		r.rest();
		return { mode: "delete-trial", prefix: trial };
	}
	const verify = r.flag("--verify");
	const one = r.values("--file");
	const list = r.value("--files");
	const all = r.flag("--all");
	const fromDir = r.value("--from-dir");
	const into = r.value("--into");
	const production = r.flag("--production");
	r.rest();
	const ids = [...one, ...(list ? list.split(",") : [])].map((s) => s.trim()).filter(Boolean);
	if (all && ids.length) throw new ArgsError("--all or --file/--files, not both");
	if (!all && !ids.length) throw new ArgsError("name the bundles: --file <canonical id>, --files <a,b,...> or --all");
	if (production && into) throw new ArgsError("--production is the live namespaces; it does not take --into");
	return { mode: verify ? "verify" : "rebuild", ids: all ? "all" : [...new Set(ids)], fromDir, into, production };
}

// ─── export ──────────────────────────────────────────────────────────────────

export interface ExportArgs {
	mode: "list" | "dry-run" | "go";
	limit: number | null;
	/** Files a minute. */
	pace: number;
	user: string | null;
	files: Array<{ provider: string; fileId: string }>;
	/** Write again files whose last export balanced. */
	redo: boolean;
	/** Only files whose last export did not balance. */
	retry: boolean;
	/** Stop starting files after this many minutes. */
	maxMinutes: number | null;
}

/** The pace an export runs at unless told: 4 files a minute (about 1,100 files in 4.6 hours). */
export const DEFAULT_PACE = 4;
/** The fastest pace allowed: the writer reads ~15 tables a file, four at a time. */
export const MAX_PACE = 30;

/** `provider:fileId`, the file id itself holding no further colon split. */
export function parseAddress(s: string): { provider: string; fileId: string } {
	const i = s.indexOf(":");
	const provider = i > 0 ? s.slice(0, i).trim() : "";
	const fileId = i > 0 ? s.slice(i + 1).trim() : "";
	if (!provider || !fileId) throw new ArgsError(`--file takes provider:fileId, not ${s}`);
	return { provider, fileId };
}

export function parseExportArgs(argv: readonly string[]): ExportArgs {
	const r = reader(argv);
	const list = r.flag("--list");
	const dry = r.flag("--dry-run");
	const go = r.flag("--go");
	const limit = positiveInt("--limit", r.value("--limit"));
	const pace = positiveNumber("--pace", r.value("--pace")) ?? DEFAULT_PACE;
	const user = r.value("--user");
	const files = r.values("--file").map(parseAddress);
	const redo = r.flag("--redo");
	const retry = r.flag("--retry");
	const maxMinutes = positiveNumber("--max-minutes", r.value("--max-minutes"));
	r.rest();
	const modes = [list, dry, go].filter(Boolean).length;
	if (modes !== 1) throw new ArgsError("one of --list, --dry-run or --go");
	if (go && limit === null) throw new ArgsError("--go needs --limit N: how many files this run may write");
	if (pace > MAX_PACE) throw new ArgsError(`--pace is at most ${MAX_PACE} files a minute`);
	if (redo && retry) throw new ArgsError("--redo or --retry, not both");
	if (user && files.length) throw new ArgsError("--user or --file, not both");
	return { mode: list ? "list" : dry ? "dry-run" : "go", limit, pace, user, files, redo, retry, maxMinutes };
}
