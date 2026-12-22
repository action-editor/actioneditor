/**
 * The keys the setup page stores (`database` mode, lib/settings/setup.ts):
 * encrypted in `integration_settings`, and applied to `process.env` so a
 * provider reads them exactly as it reads an environment variable. Server
 * only.
 *
 *   - Only names a payment or email provider's manifest lists (and core's
 *     few selectors) are stored or applied: `storableSettingNames()`. The
 *     page can never set a database key, a session secret or anything else.
 *   - A value is encrypted with AES-256-GCM under a key derived from
 *     `SETTINGS_ENCRYPTION_KEY`, with the setting's name as associated data,
 *     so a row copied onto another name does not decrypt. The key is never in
 *     the database: losing it loses the stored values, and changing it means
 *     entering them again.
 *   - An environment variable wins: a stored value fills only a name the
 *     environment leaves empty.
 *   - Each server instance reads the table when it starts (src/server.ts)
 *     and again at most every {@link REFRESH_MS}, on whichever request
 *     finds them that old ({@link refreshStoredSettings}) and where money or
 *     email is about to move ({@link applyStoredSettings}), so a change
 *     reaches every instance within that time.
 *   - `PUBLIC_*` values are built into the bundle, so code reads those
 *     through `publicSetting()` (lib/settings/public.ts).
 */

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { publicSettingNames, SETTINGS_KEY_ENV, settingsMode, storableSettingNames } from "@/lib/settings/setup";
import { getServiceSupabase } from "@/lib/supabase/service";

export const SETTINGS_TABLE = "integration_settings";
const REFRESH_MS = 30_000;
const VERSION = "v1";
const MAX_VALUE_LENGTH = 4096;

function cipherKey(secret: string): Buffer {
	return Buffer.from(hkdfSync("sha256", secret, "integration_settings", "aes-256-gcm", 32));
}

/** Pure: `v1.<iv>.<tag>.<ciphertext>`, each part base64url. */
export function encryptSetting(name: string, value: string, secret: string): string {
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", cipherKey(secret), iv);
	cipher.setAAD(Buffer.from(name, "utf8"));
	const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
	return [VERSION, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}

/** Pure: the value, or null when it was not encrypted for this name with this key. */
export function decryptSetting(name: string, stored: string, secret: string): string | null {
	const [version, iv, tag, body] = stored.split(".");
	if (version !== VERSION || !iv || !tag || body === undefined) return null;
	try {
		const decipher = createDecipheriv("aes-256-gcm", cipherKey(secret), Buffer.from(iv, "base64url"));
		decipher.setAAD(Buffer.from(name, "utf8"));
		decipher.setAuthTag(Buffer.from(tag, "base64url"));
		return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
	} catch {
		return null;
	}
}

/** The names this instance has filled from the store (their value in `process.env` is the stored one). */
const applied = new Set<string>();
/** Every name the store held at the last read, used or not. */
let storedNames = new Set<string>();
let lastRead = 0;
let reading: Promise<void> | null = null;

/**
 * Pure: put stored values into `env`. A name the environment already sets
 * (not from the store) is left alone; a name the store no longer holds is
 * taken out again. `mine` is the set of names this function has filled.
 */
export function applySettingsTo(
	env: Record<string, string | undefined>,
	values: ReadonlyMap<string, string>,
	mine: Set<string>,
	allowed: ReadonlySet<string> = storableSettingNames(),
): void {
	for (const name of [...mine]) {
		if (values.has(name) && allowed.has(name)) continue;
		delete env[name];
		mine.delete(name);
	}
	for (const [name, value] of values) {
		if (!allowed.has(name) || !value.trim()) continue;
		if (env[name]?.trim() && !mine.has(name)) continue;
		env[name] = value;
		mine.add(name);
	}
}

async function readStore(supabase: SupabaseClient): Promise<void> {
	const secret = process.env[SETTINGS_KEY_ENV]?.trim() ?? "";
	const { data, error } = await supabase.from(SETTINGS_TABLE).select("name, value");
	if (error) throw new Error(error.message);
	const values = new Map<string, string>();
	const names = new Set<string>();
	for (const row of (data ?? []) as { name: string; value: string }[]) {
		names.add(row.name);
		const value = decryptSetting(row.name, row.value, secret);
		if (value === null) {
			console.warn(`[settings] ${row.name} could not be decrypted (was ${SETTINGS_KEY_ENV} changed?); ignoring it`);
			continue;
		}
		values.set(row.name, value);
	}
	applySettingsTo(process.env, values, applied);
	storedNames = names;
	lastRead = Date.now();
}

/**
 * Make this instance's environment hold the stored settings. Does nothing in
 * `environment` mode, and nothing when it read the table in the last
 * {@link REFRESH_MS} (unless `force`). Never throws: a database that cannot
 * be reached leaves the settings as they were.
 */
export async function applyStoredSettings(opts: { force?: boolean; supabase?: SupabaseClient } = {}): Promise<void> {
	if (settingsMode() !== "database") return;
	if (!opts.force && Date.now() - lastRead < REFRESH_MS) return;
	reading ??= readStore(opts.supabase ?? getServiceSupabase())
		.catch((err) => {
			// Wait a full interval before asking again, so a database that is down is not asked on every request.
			lastRead = Date.now();
			console.warn("[settings] stored settings could not be read:", err instanceof Error ? err.message : err);
		})
		.finally(() => {
			reading = null;
		});
	await reading;
}

/**
 * The same, for every request (src/server.ts): a key changed on the setup
 * page reaches each running instance within {@link REFRESH_MS}, whatever the
 * request is for (the search store reads its key on every call, and no
 * request of its own passes through a payment or email route). The request
 * that finds the settings old reads them itself and marks the time first, so
 * requests arriving meanwhile go on with what is there and none waits on
 * another's read (on Workers such a wait never ends). Never throws.
 */
export async function refreshStoredSettings(opts: { supabase?: SupabaseClient; now?: () => number } = {}): Promise<void> {
	if (settingsMode() !== "database") return;
	const now = (opts.now ?? Date.now)();
	if (now - lastRead < REFRESH_MS) return;
	lastRead = now;
	try {
		await readStore(opts.supabase ?? getServiceSupabase());
	} catch (err) {
		console.warn("[settings] stored settings could not be read:", err instanceof Error ? err.message : err);
	}
}

/** What the store holds, for the setup page: every stored name, and the ones in use here. */
export function storedSettingState(): { stored: ReadonlySet<string>; applied: ReadonlySet<string> } {
	return { stored: storedNames, applied };
}

/** The stored public settings a browser needs (`PUBLIC_*` of payment and email providers) that the build does not hold. */
export function storedPublicSettings(): Record<string, string> {
	const out: Record<string, string> = {};
	for (const name of publicSettingNames()) {
		if (!applied.has(name)) continue;
		const value = process.env[name]?.trim();
		if (value) out[name] = value;
	}
	return out;
}

/**
 * Why a setting could not be stored. `code` names the sentence under
 * setup.errors in lib/i18n/messages, so the page shows it in the reader's language.
 */
export class SetupSettingError extends Error {
	constructor(
		message: string,
		readonly code: "needsEncryptionKey" | "notStorable" | "tooLong",
		readonly values?: Record<string, string>,
	) {
		super(message);
		this.name = "SetupSettingError";
	}
}

/**
 * Store one setting (`value` null or empty removes it), then apply the store
 * to this instance. Throws with a message for the page when it cannot.
 */
export async function saveStoredSetting(
	name: string,
	value: string | null,
	opts: { userId: string; supabase?: SupabaseClient },
): Promise<void> {
	if (settingsMode() !== "database") throw new SetupSettingError(`Set ${SETTINGS_KEY_ENV} to store keys here.`, "needsEncryptionKey");
	if (!storableSettingNames().has(name)) throw new SetupSettingError(`${name} is not a setting this page stores.`, "notStorable", { name });
	const supabase = opts.supabase ?? getServiceSupabase();
	const trimmed = value?.trim() ?? "";
	if (trimmed.length > MAX_VALUE_LENGTH) throw new SetupSettingError("That value is too long.", "tooLong");
	if (!trimmed) {
		const { error } = await supabase.from(SETTINGS_TABLE).delete().eq("name", name);
		if (error) throw new Error(error.message);
	} else {
		const secret = process.env[SETTINGS_KEY_ENV]?.trim() ?? "";
		const { error } = await supabase
			.from(SETTINGS_TABLE)
			.upsert({ name, value: encryptSetting(name, trimmed, secret), updated_by: opts.userId, updated_at: new Date().toISOString() });
		if (error) throw new Error(error.message);
	}
	await applyStoredSettings({ force: true, supabase });
}
