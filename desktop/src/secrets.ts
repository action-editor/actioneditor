/**
 * Keys the user types into the app (a plugin's webhook token, later a
 * provider's API key), kept encrypted in `<userData>/secrets.json`.
 *
 * The values are encrypted with Electron `safeStorage`: the macOS Keychain,
 * Windows DPAPI, or the desktop's keyring on Linux holds the key, so the file
 * is of no use on another computer or to another user of this one. Where the
 * system offers no such store the app refuses to keep a secret; it is never
 * written as plain text.
 *
 * For the main process only. Nothing here is registered on the bridge, and
 * `readSecret` must never be: a page, and a plugin, may learn that a secret is
 * set and may ask for it to be used (lib/desktop/secret-fill.ts), not what it
 * is. An owner is whoever the secret belongs to, such as
 * `plugin:com.example.webhook-export`.
 *
 * `safeStorage` works once the app is ready; call nothing here before that.
 */
import fs from "node:fs";
import path from "node:path";
import { app, safeStorage } from "electron";
import { log } from "./log";

export type SecretResult = { ok: true } | { ok: false; error: string };

const FILE_VERSION = 1;
const MAX_OWNER = 200;
const MAX_NAME = 64;
/** Room for a long token or a small key file; not a place for data. */
const MAX_VALUE_BYTES = 16 * 1024;

interface SecretsFile {
	version: number;
	/** owner → name → ciphertext (base64). */
	secrets: Record<string, Record<string, string>>;
}

function secretsPath(): string {
	return path.join(app.getPath("userData"), "secrets.json");
}

/** A record with no prototype: an owner or a name such as `__proto__` is only a key. */
function bare<T>(): Record<string, T> {
	return Object.create(null) as Record<string, T>;
}

function has(record: object, key: string): boolean {
	return Object.hasOwn(record, key);
}

function usable(text: unknown, max: number): text is string {
	if (typeof text !== "string" || text.length === 0 || text.length > max) return false;
	// No control characters: these go into log lines.
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 0x20) return false;
	return true;
}

/**
 * Why a secret cannot be kept on this computer, or null when it can.
 * On Linux `isEncryptionAvailable` is true even with no keyring: Chromium
 * then "encrypts" with a password that is in its source code (`basic_text`).
 */
export function secretsUnavailableReason(): string | null {
	try {
		if (typeof safeStorage?.isEncryptionAvailable !== "function" || !safeStorage.isEncryptionAvailable()) {
			return process.platform === "linux"
				? "This computer has no keyring to protect a saved key. Install and unlock GNOME Keyring or KWallet, then open Action Editor again."
				: "This computer cannot protect a saved key, so it was not saved.";
		}
		if (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text") {
			return "This computer has no keyring to protect a saved key. Install and unlock GNOME Keyring or KWallet, then open Action Editor again.";
		}
		return null;
	} catch {
		return "This computer cannot protect a saved key, so it was not saved.";
	}
}

/** The file as it is on disk; empty when there is none. A file that cannot be read is set aside, not overwritten. */
function load(): SecretsFile {
	const empty: SecretsFile = { version: FILE_VERSION, secrets: bare() };
	const file = secretsPath();
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return empty;
	}
	try {
		const parsed = JSON.parse(text) as Partial<SecretsFile> | null;
		if (!parsed || typeof parsed !== "object" || parsed.version !== FILE_VERSION || !parsed.secrets || typeof parsed.secrets !== "object") {
			throw new Error("not a secrets file of this version");
		}
		const secrets = bare<Record<string, string>>();
		for (const [owner, names] of Object.entries(parsed.secrets)) {
			if (!names || typeof names !== "object") continue;
			const kept = bare<string>();
			for (const [name, cipher] of Object.entries(names)) {
				if (typeof cipher === "string") kept[name] = cipher;
			}
			secrets[owner] = kept;
		}
		return { version: FILE_VERSION, secrets };
	} catch (err) {
		// Kept beside it (still mode 0600, still encrypted) so a later version or a person can look.
		try {
			fs.renameSync(file, `${file}.unreadable`);
		} catch {
			/* left where it is */
		}
		log("secrets", `the secrets file could not be read and was set aside: ${err instanceof Error ? err.message : String(err)}`);
		return empty;
	}
}

/** Through a temp file and a rename, so a crash leaves the old file or the new one, never half of one. */
function save(data: SecretsFile): void {
	const file = secretsPath();
	const owners = Object.keys(data.secrets).filter((owner) => Object.keys(data.secrets[owner]).length > 0);
	if (owners.length === 0) {
		fs.rmSync(file, { force: true });
		return;
	}
	const out: SecretsFile = { version: FILE_VERSION, secrets: bare() };
	for (const owner of owners) out.secrets[owner] = { ...data.secrets[owner] };
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	try {
		// `mode` only applies to a file this call creates; a left-over temp file is replaced first.
		fs.rmSync(temp, { force: true });
		fs.writeFileSync(temp, JSON.stringify(out, null, "\t"), { mode: 0o600, flag: "wx" });
		fs.renameSync(temp, file);
	} catch (err) {
		fs.rmSync(temp, { force: true });
		throw err;
	}
}

/** Keep `value` for `owner` under `name`, replacing what was there. */
export function setSecret(owner: string, name: string, value: string): SecretResult {
	if (!usable(owner, MAX_OWNER) || !usable(name, MAX_NAME)) return { ok: false, error: "That is not a name a key can be saved under." };
	if (typeof value !== "string" || value.length === 0) return { ok: false, error: "There is nothing to save." };
	if (Buffer.byteLength(value, "utf8") > MAX_VALUE_BYTES) return { ok: false, error: "That is too long to be saved as a key." };
	const unavailable = secretsUnavailableReason();
	if (unavailable) return { ok: false, error: unavailable };
	try {
		const cipher = safeStorage.encryptString(value).toString("base64");
		const data = load();
		const names = data.secrets[owner] ?? bare<string>();
		names[name] = cipher;
		data.secrets[owner] = names;
		save(data);
		// The owner and the name, never the value or its length.
		log("secrets", `saved "${name}" for ${owner}`);
		return { ok: true };
	} catch (err) {
		log("secrets", `could not save "${name}" for ${owner}: ${err instanceof Error ? err.message : String(err)}`);
		return { ok: false, error: "The key could not be saved on this computer." };
	}
}

/** Whether a value is kept for `owner` under `name`. Does not decrypt. */
export function hasSecret(owner: string, name: string): boolean {
	if (!usable(owner, MAX_OWNER) || !usable(name, MAX_NAME)) return false;
	const names = load().secrets[owner];
	return Boolean(names && has(names, name));
}

/**
 * The value itself, or null when there is none or it cannot be decrypted (the
 * keyring is locked or was replaced). Main process only: never hand the
 * result to a page, a plugin frame or the log.
 */
export function readSecret(owner: string, name: string): string | null {
	if (!usable(owner, MAX_OWNER) || !usable(name, MAX_NAME)) return null;
	const names = load().secrets[owner];
	if (!names || !has(names, name)) return null;
	if (secretsUnavailableReason()) return null;
	try {
		return safeStorage.decryptString(Buffer.from(names[name], "base64"));
	} catch (err) {
		log("secrets", `could not read "${name}" for ${owner}: ${err instanceof Error ? err.message : String(err)}`);
		return null;
	}
}

/** Forget one secret. True when there was one. */
export function deleteSecret(owner: string, name: string): boolean {
	if (!usable(owner, MAX_OWNER) || !usable(name, MAX_NAME)) return false;
	try {
		const data = load();
		const names = data.secrets[owner];
		if (!names || !has(names, name)) return false;
		delete names[name];
		save(data);
		log("secrets", `removed "${name}" for ${owner}`);
		return true;
	} catch (err) {
		log("secrets", `could not remove "${name}" for ${owner}: ${err instanceof Error ? err.message : String(err)}`);
		return false;
	}
}

/** Forget every secret of one owner (a plugin being removed). Returns how many there were. */
export function deleteSecretsOf(owner: string): number {
	if (!usable(owner, MAX_OWNER)) return 0;
	try {
		const data = load();
		const names = data.secrets[owner];
		if (!names) return 0;
		const count = Object.keys(names).length;
		delete data.secrets[owner];
		save(data);
		if (count) log("secrets", `removed ${count} for ${owner}`);
		return count;
	} catch (err) {
		log("secrets", `could not remove the secrets of ${owner}: ${err instanceof Error ? err.message : String(err)}`);
		return 0;
	}
}
