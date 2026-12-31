/**
 * Compute connections kept on this device only: a
 * guest's always, and a signed-in person's when they pick "this device only".
 *
 * The secret lives in the browser vault (packages/actioneditor-editor/services/secure-storage.ts):
 * encrypted under the person's master password, readable only while it is unlocked, never sent
 * to our server. What is not secret (which providers, the account name, the non-secret fields)
 * is in localStorage, so Settings can list the connections while the vault is locked.
 *
 * Several keys of one provider: each entry has its `connection` (the vault record's name after "#"),
 * the name the person gave it, and `parked` while another is in use, as on the account
 * (lib/keys/named.ts). `listDeviceComputeConnections` gives the ones in use.
 *
 * Browser only.
 */
import { deviceKeyId } from "@/lib/keys/device-names";
import { NamedKeyError, nameFor, nameOfAdded, type SaveAs } from "@/lib/keys/key-names";
import { type HfTokens, refreshHfToken } from "./hf-oauth";
import { HF_KEEP_SCOPE } from "./hf-studio";
import { type ComputeAccount, type ComputeMethod, type ComputeProviderId, COMPUTE_PROVIDER_INFO, isComputeProviderId, keyHint } from "./providers";

/** The part of the vault used here. Tests put a stand-in here. */
export interface ComputeVault {
	saveSecret(id: string, label: string, value: string): Promise<void>;
	getSecret(id: string): Promise<string | null>;
	deleteSecret(id: string): Promise<void>;
	isSessionUnlocked(): boolean;
}

/** A device connection as Settings shows it. */
export interface DeviceComputeConnection {
	provider: ComputeProviderId;
	method: ComputeMethod;
	fields: Record<string, string>;
	hint: string;
	account: ComputeAccount | null;
	scopes: string[];
	expiresAt: number | null;
	createdAt: number;
	/** Absent for a provider's first key. */
	connection?: string;
	name?: string | null;
	parked?: boolean;
}

export const DEVICE_COMPUTE_STORAGE = "ec.deviceComputeConnections";
const SECRET_PREFIX = "compute:";

type Storage = Pick<globalThis.Storage, "getItem" | "setItem">;

function storage(): Storage | null {
	try {
		return typeof localStorage === "undefined" ? null : localStorage;
	} catch {
		return null;
	}
}

/** Every key kept here, in use or not. */
export function listAllDeviceComputeConnections(store: Storage | null = storage()): DeviceComputeConnection[] {
	try {
		const raw = JSON.parse(store?.getItem(DEVICE_COMPUTE_STORAGE) ?? "[]") as unknown;
		return Array.isArray(raw) ? (raw as DeviceComputeConnection[]).filter((c) => c && isComputeProviderId(c.provider)) : [];
	} catch {
		return [];
	}
}

/** The key in use at each provider. */
export function listDeviceComputeConnections(store: Storage | null = storage()): DeviceComputeConnection[] {
	return listAllDeviceComputeConnections(store).filter((c) => !c.parked);
}

const which = (c: { connection?: string }) => c.connection ?? "";
const secretId = (provider: ComputeProviderId, connection: string) => deviceKeyId(`${SECRET_PREFIX}${provider}`, connection);

/** Said on the page whenever the list changes (a renewal in a job, a sign-in), so Settings can show it at once. */
export const DEVICE_COMPUTE_CHANGED = "ec:device-compute-changed";

function writeList(list: DeviceComputeConnection[], store: Storage | null): void {
	store?.setItem(DEVICE_COMPUTE_STORAGE, JSON.stringify(list));
	if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") window.dispatchEvent(new Event(DEVICE_COMPUTE_CHANGED));
}

async function keep(
	vault: ComputeVault,
	entry: DeviceComputeConnection,
	secrets: Record<string, string>,
	store: Storage | null,
	as: SaveAs,
): Promise<DeviceComputeConnection> {
	if (!vault.isSessionUnlocked()) throw new Error("Unlock this device's key vault first (Settings → Keys sets its password).");
	const mine = listAllDeviceComputeConnections(store).filter((c) => c.provider === entry.provider);
	const adding = as.connection === undefined && as.name !== undefined;
	const there = adding ? undefined : mine.find((c) => (as.connection === undefined ? !c.parked : which(c) === as.connection));
	if (as.connection !== undefined && !there) throw new NamedKeyError("That key is not there any more. Reload the page.", 404);
	const name = there ? there.name : nameOfAdded(mine, as.name);
	const connection = there ? which(there) : mine.length ? crypto.randomUUID().replace(/-/g, "").slice(0, 10) : "";
	const use = there ? !there.parked : !mine.some((c) => !c.parked) || as.use !== false;
	const kept: DeviceComputeConnection = { ...entry, ...(connection ? { connection } : {}), ...(name ? { name } : {}), ...(use ? {} : { parked: true }) };
	await vault.saveSecret(secretId(entry.provider, connection), `${COMPUTE_PROVIDER_INFO[entry.provider].label} ${entry.hint}`.trim(), JSON.stringify(secrets));
	const others = listAllDeviceComputeConnections(store).filter((c) => c.provider !== entry.provider || which(c) !== connection);
	writeList([...(use ? others.map((c) => (c.provider === entry.provider ? { ...c, parked: true } : c)) : others), kept], store);
	return kept;
}

/** A pasted key, already shape-checked and (where the tab can) asked of the provider. */
export function saveDeviceComputeKey(
	vault: ComputeVault,
	provider: ComputeProviderId,
	values: Record<string, string>,
	account: ComputeAccount | null,
	store: Storage | null = storage(),
	now = Date.now(),
	as: SaveAs = {},
): Promise<DeviceComputeConnection> {
	const secrets: Record<string, string> = {};
	const fields: Record<string, string> = {};
	for (const f of COMPUTE_PROVIDER_INFO[provider].keyFields) {
		const v = values[f.name];
		if (v !== undefined) (f.secret ? secrets : fields)[f.name] = v;
	}
	return keep(vault, { provider, method: "key", fields, hint: keyHint(provider, values), account, scopes: [], expiresAt: null, createdAt: now }, secrets, store, as);
}

/** Hugging Face tokens from the tab's sign-in, kept on this device: over the sign-in of the same account, else beside the others. */
export function saveDeviceHuggingFaceOAuth(
	vault: ComputeVault,
	tokens: HfTokens,
	account: ComputeAccount | null,
	store: Storage | null = storage(),
	now = Date.now(),
	as: SaveAs = {},
): Promise<DeviceComputeConnection> {
	const secrets: Record<string, string> = { accessToken: tokens.accessToken };
	if (tokens.refreshToken) secrets.refreshToken = tokens.refreshToken;
	// Signing in again as the same account keeps its bucket, and keeping copies when the sign-in still may.
	const mine = listAllDeviceComputeConnections(store).filter((c) => c.provider === "huggingface");
	const same = mine.filter((c) => account?.name && c.account?.name === account.name && (as.connection === undefined || which(c) === as.connection));
	const before = same.find((c) => !c.parked) ?? same[0];
	const place: SaveAs = as.connection !== undefined ? as : before ? { connection: which(before) } : mine.length ? { name: as.name || account?.name || "", use: as.use } : as.name ? as : {};
	const fields: Record<string, string> = {};
	if (before) {
		if (before.fields.bucket) fields.bucket = before.fields.bucket;
		if (before.fields.keepCopy === "1" && tokens.scopes.includes(HF_KEEP_SCOPE)) fields.keepCopy = "1";
	}
	return keep(
		vault,
		{ provider: "huggingface", method: "oauth", fields, hint: "", account, scopes: tokens.scopes, expiresAt: tokens.expiresAt, createdAt: now },
		secrets,
		store,
		place,
	).then((made) => {
		// Signed in again from the form that adds a key: it is meant to be used.
		if (!before || as.connection !== undefined || as.use === false || !made.parked) return made;
		chooseDeviceComputeConnection("huggingface", which(made), store);
		return { ...made, parked: undefined };
	});
}

/** Runs this browser's work at a provider on this key. */
export function chooseDeviceComputeConnection(provider: ComputeProviderId, connection: string, store: Storage | null = storage()): void {
	const list = listAllDeviceComputeConnections(store);
	if (!list.some((c) => c.provider === provider && which(c) === connection)) throw new NamedKeyError("That key is not there any more. Reload the page.", 404);
	writeList(list.map((c) => (c.provider === provider ? { ...c, parked: which(c) === connection ? undefined : true } : c)), store);
}

export function renameDeviceComputeConnection(provider: ComputeProviderId, connection: string, raw: string, store: Storage | null = storage()): void {
	const list = listAllDeviceComputeConnections(store);
	const name = nameFor(list.filter((c) => c.provider === provider), raw, connection);
	writeList(list.map((c) => (c.provider === provider && which(c) === connection ? { ...c, name } : c)), store);
}

/** Changes a device connection's fields that are not secret (null removes one); false when there is none. */
export function setDeviceComputeFields(provider: ComputeProviderId, patch: Record<string, string | null>, store: Storage | null = storage()): boolean {
	const list = listAllDeviceComputeConnections(store);
	const found = list.find((c) => c.provider === provider && !c.parked);
	if (!found) return false;
	const fields = { ...found.fields };
	for (const [k, v] of Object.entries(patch)) {
		if (v === null) delete fields[k];
		else fields[k] = v;
	}
	writeList(list.map((c) => (c === found ? { ...c, fields } : c)), store);
	return true;
}

/** The secrets for a job started in this tab, or null when not connected here or the vault is locked. */
export async function getDeviceComputeSecrets(vault: ComputeVault, provider: ComputeProviderId, connection?: string): Promise<Record<string, string> | null> {
	if (!vault.isSessionUnlocked()) return null;
	const used = listDeviceComputeConnections().find((c) => c.provider === provider);
	// A list that was cleared: the first key's record is still where it was.
	const raw = await vault.getSecret(secretId(provider, connection ?? (used ? which(used) : "")));
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === "string"));
	} catch {
		return null;
	}
}

/** `connection` left out: the one in use. The others stay out of use until one is chosen. */
export async function deleteDeviceComputeConnection(vault: ComputeVault, provider: ComputeProviderId, store: Storage | null = storage(), connection?: string): Promise<void> {
	const list = listAllDeviceComputeConnections(store);
	const gone = list.find((c) => c.provider === provider && (connection === undefined ? !c.parked : which(c) === connection));
	if (!gone) return;
	await vault.deleteSecret(secretId(provider, which(gone))).catch(() => undefined);
	writeList(list.filter((c) => c !== gone), store);
}

/** Renew this long before the sign-in runs out, so a job that starts now does not lose it midway. */
const HF_RENEW_EARLY_MS = 5 * 60 * 1000;

export type DeviceHfToken = { ok: true; token: string } | { ok: false; code: "not_connected" | "locked" | "ended"; message: string };

let renewing: Promise<DeviceHfToken> | null = null;

/**
 * The Hugging Face token kept in this browser, renewed with its refresh token when the sign-in has
 * run out or is about to (as lib/compute/store.ts does for one kept on the account). One renewal at
 * a time: Hugging Face may hand out a new refresh token and retire the old one. A sign-in that
 * cannot be renewed (no refresh token, no client id, or Hugging Face refuses) is "ended": the
 * person signs in again.
 */
export function deviceHuggingFaceToken(
	vault: ComputeVault,
	opts: { hfClientId: () => Promise<string | null> },
	fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
	store: Storage | null = storage(),
	now: () => number = Date.now,
): Promise<DeviceHfToken> {
	if (renewing) return renewing;
	const work = (async (): Promise<DeviceHfToken> => {
		const entry = listDeviceComputeConnections(store).find((c) => c.provider === "huggingface");
		if (!entry) return { ok: false, code: "not_connected", message: "Connect Hugging Face in Settings → My GPU → Connections." };
		if (!vault.isSessionUnlocked()) return { ok: false, code: "locked", message: "Unlock your key vault to use your Hugging Face (Settings → My GPU → Connections)." };
		const connection = which(entry);
		const secrets = await getDeviceComputeSecrets(vault, "huggingface", connection);
		const token = secrets?.accessToken ?? secrets?.token;
		if (!secrets || !token) return { ok: false, code: "not_connected", message: "Connect Hugging Face in Settings → My GPU → Connections." };
		if (entry.method !== "oauth" || !entry.expiresAt || entry.expiresAt - HF_RENEW_EARLY_MS > now()) return { ok: true, token };
		const ended: DeviceHfToken = {
			ok: false,
			code: "ended",
			message: "Your Hugging Face sign-in on this device ended. Sign in again in Settings → My GPU → Connections.",
		};
		const clientId = secrets.refreshToken ? await opts.hfClientId().catch(() => null) : null;
		if (!secrets.refreshToken || !clientId) return entry.expiresAt > now() ? { ok: true, token } : ended;
		let fresh: HfTokens;
		try {
			fresh = await refreshHfToken({ clientId, refreshToken: secrets.refreshToken }, fetchImpl as typeof fetch);
		} catch {
			return entry.expiresAt > now() ? { ok: true, token } : ended;
		}
		const kept = { accessToken: fresh.accessToken, refreshToken: fresh.refreshToken ?? secrets.refreshToken };
		await vault.saveSecret(secretId("huggingface", connection), `${COMPUTE_PROVIDER_INFO.huggingface.label} ${entry.hint}`.trim(), JSON.stringify(kept));
		writeList(
			listAllDeviceComputeConnections(store).map((c) =>
				c.provider === "huggingface" && which(c) === connection ? { ...c, expiresAt: fresh.expiresAt, scopes: fresh.scopes.length ? fresh.scopes : c.scopes } : c,
			),
			store,
		);
		return { ok: true, token: fresh.accessToken };
	})();
	renewing = work;
	return work.finally(() => {
		renewing = null;
	});
}

/** Whether a sign-in kept here has run out (it may still renew on next use). */
export function deviceConnectionExpired(c: Pick<DeviceComputeConnection, "method" | "expiresAt">, now = Date.now()): boolean {
	return c.method === "oauth" && c.expiresAt != null && c.expiresAt <= now;
}
