/**
 * The install's keys typed on /admin → Keys, kept in this browser's vault
 * (packages/actioneditor-editor/services/secure-storage.ts, the same vault and
 * master password as the editor's own AI keys), so the admin can build the
 * value of a grouped secret (lib/env/groups.ts) without writing JSON by hand,
 * then paste it into AI Studio → Secrets.
 *
 *   - Everything is one vault record, {@link INSTALL_KEYS_SECRET}: a JSON
 *     object of variable name → value, encrypted under the master password.
 *     None of these are ever sent to the server; the page only copies them to the
 *     clipboard when the admin presses Copy.
 *   - A group's value is a one-line JSON object of the names it holds that
 *     have a value, in the order /admin lists them: exactly what
 *     `expandEnvGroups` reads.
 *
 *   - SETUP_TOKEN has a record of its own, {@link SETUP_TOKEN_SECRET}, so the
 *     /admin sign-in can see that it is saved while the vault is still locked
 *     and sign in with the master password (src/screens/admin-token-vault.tsx).
 *     It is the one value here the page sends: to this site's own sign-in.
 *
 * Pure apart from the vault calls, which the caller hands in.
 */

/** The vault record that holds the install's keys. Not one of the editor's own keys (lib/llm/own-keys/device.ts). */
export const INSTALL_KEYS_SECRET = "admin-env:keys";
/** Vault ids starting with this belong to /admin, not to the editor. */
export const INSTALL_KEYS_PREFIX = "admin-env:";
const LABEL = "Install keys (/admin)";
/** The variable that signs an admin in. */
export const SETUP_TOKEN_NAME = "SETUP_TOKEN";
/** The vault record that holds this site's setup token. */
export const SETUP_TOKEN_SECRET = "admin-env:setup-token";
const SETUP_TOKEN_LABEL = "Setup token (/admin)";
/** One value's cap: a secret in AI Studio is a short string, and a pasted file by mistake should not fill the vault. */
export const MAX_INSTALL_KEY_CHARS = 8192;

export type InstallKeyValues = Readonly<Record<string, string>>;

/** The part of the vault used here. Tests put a stand-in here. */
export interface InstallKeyVault {
	getSecret(id: string): Promise<string | null>;
	saveSecret(id: string, label: string, value: string): Promise<void>;
	deleteSecret(id: string): Promise<void>;
}

/** Pure: the stored record read back; anything that is not an object of strings is dropped. */
export function parseInstallKeys(raw: string | null | undefined): Record<string, string> {
	if (!raw) return {};
	try {
		const body = JSON.parse(raw) as unknown;
		if (!body || typeof body !== "object" || Array.isArray(body)) return {};
		const out: Record<string, string> = {};
		for (const [name, value] of Object.entries(body as Record<string, unknown>)) {
			if (typeof value === "string" && value !== "") out[name] = value;
		}
		return out;
	} catch {
		return {};
	}
}

/** Pure: `values` with `name` set to `value` (trimmed), or taken out when it is empty. */
export function withInstallKey(values: InstallKeyValues, name: string, value: string): Record<string, string> {
	const next = { ...values };
	const v = value.trim().slice(0, MAX_INSTALL_KEY_CHARS);
	if (v) next[name] = v;
	else delete next[name];
	return next;
}

/** Pure: the names of `names` that have a value. */
export function filledNames(names: readonly string[], values: InstallKeyValues): string[] {
	return names.filter((name) => Boolean(values[name]));
}

/**
 * Pure: the value to paste as the group's secret, a one-line JSON object of
 * the group's names that have a value, in `names` order. Null when none has.
 */
export function groupSecretValue(names: readonly string[], values: InstallKeyValues): string | null {
	const filled = filledNames(names, values);
	if (!filled.length) return null;
	const body: Record<string, string> = {};
	for (const name of filled) body[name] = values[name] as string;
	return JSON.stringify(body);
}

/** Pure: the last four characters of a secret, the rest hidden, for a preview on screen. */
export function maskSecret(value: string): string {
	return value.length <= 4 ? "••••" : `••••${value.slice(-4)}`;
}

/**
 * Pure: {@link groupSecretValue} with each secret value masked, to show what
 * Copy will put on the clipboard without showing the keys. `secret(name)`
 * says whether a name's value is a secret; other values are shown as they are.
 */
export function maskedGroupPreview(names: readonly string[], values: InstallKeyValues, secret: (name: string) => boolean): string | null {
	const filled = filledNames(names, values);
	if (!filled.length) return null;
	const body: Record<string, string> = {};
	for (const name of filled) {
		const value = values[name] as string;
		body[name] = secret(name) ? maskSecret(value) : value;
	}
	return JSON.stringify(body);
}

/** Read the install's keys, the setup token among them. The vault must be unlocked. */
export async function readInstallKeys(vault: InstallKeyVault): Promise<Record<string, string>> {
	const { [SETUP_TOKEN_NAME]: older, ...keys } = parseInstallKeys(await vault.getSecret(INSTALL_KEYS_SECRET));
	let token = await readSetupToken(vault);
	if (older) {
		// Typed on /admin → Keys before the token had its own record: move it there.
		if (!token) {
			await writeSetupToken(vault, older);
			token = older;
		}
		await writeInstallKeys(vault, keys);
	}
	return token ? { [SETUP_TOKEN_NAME]: token, ...keys } : keys;
}

/**
 * Save the install's keys; an empty set removes the record. The setup token is left out: it is
 * saved by {@link writeSetupToken} alone, so a tab with older values never removes it. The vault
 * must be unlocked.
 */
export async function writeInstallKeys(vault: InstallKeyVault, values: InstallKeyValues): Promise<void> {
	const { [SETUP_TOKEN_NAME]: _token, ...kept } = parseInstallKeys(JSON.stringify(values));
	if (Object.keys(kept).length === 0) await vault.deleteSecret(INSTALL_KEYS_SECRET);
	else await vault.saveSecret(INSTALL_KEYS_SECRET, LABEL, JSON.stringify(kept));
}

/** The saved setup token, or null. The vault must be unlocked. */
export async function readSetupToken(vault: InstallKeyVault): Promise<string | null> {
	return (await vault.getSecret(SETUP_TOKEN_SECRET)) || null;
}

/** Save the setup token; an empty one removes it. The vault must be unlocked. */
export async function writeSetupToken(vault: InstallKeyVault, token: string): Promise<void> {
	const value = token.trim().slice(0, MAX_INSTALL_KEY_CHARS);
	if (value) await vault.saveSecret(SETUP_TOKEN_SECRET, SETUP_TOKEN_LABEL, value);
	else await vault.deleteSecret(SETUP_TOKEN_SECRET);
}
