/**
 * A person's own AI keys kept on this device only (Claude, OpenAI, Gemini).
 *
 * The key lives in this browser's vault (packages/actioneditor-editor/services/secure-storage.ts):
 * encrypted in IndexedDB under a master password, readable only while the vault is unlocked. It
 * is never sent to our server. The tab calls the provider itself, with the same adapters the
 * server uses (`./providers.ts`, `ownKeyProviderInBrowser`). There is no usage row and nothing
 * for our server to log. Anyone may keep a key this way; for a guest it is the only way.
 *
 * What is kept where:
 *  - the key: the vault, encrypted. Read from it for each request and never held here.
 *  - its last four characters: the vault record's label, so a locked row can say which key it is.
 *  - which kind of work uses which provider and model, and a provider's refusal: `localStorage`
 *    (`ec.deviceAiKeys`). Not secret, and needed while the vault is locked.
 *
 * A device key works in this browser, while this tab is open. Queued jobs another machine's page
 * runs (./job-pass.ts) never see it.
 *
 * Never on a worker box's page or in the AI window (`./page.ts`). Browser only.
 */

import { DEVICE_NAMES_STORAGE, deviceKeyId, deviceKeysAt, forgetDeviceKeyAt, placeDeviceKey, renameDeviceKeyAt, chooseDeviceKeyAt } from "@/lib/keys/device-names";
import type { SaveAs } from "@/lib/keys/key-names";
import { OwnKeyError } from "./client";
import { ownKeyAllowedHere } from "./page";
import { OwnKeyProviderError, vendorLine } from "./provider";
import { OWN_KEY_PROVIDERS, ownKeyProviderInBrowser } from "./providers";
import {
	type DeviceKeyInfo,
	type DeviceKeysState,
	emptyOwnKeyUses,
	isOwnKeyProviderId,
	normalizeOwnKeyUses,
	OWN_KEY_USES,
	type OwnKeyChoice,
	type OwnKeyModel,
	type OwnKeyProviderId,
	type OwnKeyRequest,
	type OwnKeyUse,
	type OwnKeyUses,
} from "./uses";

/** The part of the vault this module uses. Tests put a stand-in here. */
export type DeviceVault = Pick<
	typeof import("@/packages/actioneditor-editor/services/secure-storage"),
	| "isMasterPasswordSet"
	| "isSessionUnlocked"
	| "saveSecret"
	| "getSecret"
	| "deleteSecret"
	| "listSecrets"
	| "resetSecureStorage"
	| "holdSession"
	| "lockSession"
	| "onSessionChange"
>;

/** Where the device's choices are kept. Never the key. */
export const DEVICE_KEYS_STORAGE = "ec.deviceAiKeys";
const SECRET_PREFIX = "ai-key:";
/** Vault records other parts of the app keep: compute connections (lib/compute/device.ts), /admin's install keys (lib/setup/key-vault.ts), service keys (lib/keys/device-service-keys.ts). Never listed as left over. */
const OWNED_ELSEWHERE = ["compute:", "admin-env:", "service-key:"];
const MAX_KEY_CHARS = 400;

/** The first key's vault record; the others of a provider beside it are lib/keys/device-names.ts. */
const secretBase = (provider: OwnKeyProviderId): string => `${SECRET_PREFIX}${provider}`;
/** How a key's refusal is remembered: "anthropic", or "anthropic#<connection>" for one added beside the first. */
const refusedId = (provider: OwnKeyProviderId, connection: string): string => deviceKeyId(provider, connection);

type Stored = { uses: OwnKeyUses; refused: Record<string, string> };

let vaultOverride: DeviceVault | null = null;
let vaultLoaded: DeviceVault | null = null;
let watching = false;
let state: DeviceKeysState | null = null;
/** Keys an older version of the editor left in the vault (a retired service's). Shown so they can be removed. */
let others: Array<{ id: string; label: string }> = [];
let loading: Promise<DeviceKeysState> | null = null;
let loadTurn = 0;
const listeners = new Set<() => void>();

function emit(): void {
	for (const listener of [...listeners]) {
		try {
			listener();
		} catch {
			/* a listener's problem */
		}
	}
}

function storage(): Storage | null {
	try {
		return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
	} catch {
		// A private window with storage closed: choices last for this page only.
		return null;
	}
}

let memory: Stored | null = null;

function readStored(): Stored {
	const empty: Stored = { uses: emptyOwnKeyUses(), refused: {} };
	const store = storage();
	if (!store) return memory ?? empty;
	try {
		const raw = store.getItem(DEVICE_KEYS_STORAGE);
		if (!raw) return empty;
		const body = JSON.parse(raw) as { uses?: unknown; refused?: unknown };
		const refused: Stored["refused"] = {};
		if (body.refused && typeof body.refused === "object") {
			for (const [id, line] of Object.entries(body.refused as Record<string, unknown>)) {
				if (isOwnKeyProviderId(id.split("#")[0]) && typeof line === "string") refused[id] = vendorLine(line);
			}
		}
		return { uses: normalizeOwnKeyUses(body.uses), refused };
	} catch {
		return empty;
	}
}

function writeStored(next: Stored): void {
	memory = next;
	const store = storage();
	if (!store) return;
	try {
		const nothing = OWN_KEY_USES.every((use) => !next.uses[use]) && Object.keys(next.refused).length === 0;
		if (nothing) store.removeItem(DEVICE_KEYS_STORAGE);
		else store.setItem(DEVICE_KEYS_STORAGE, JSON.stringify(next));
	} catch {
		/* storage is full or closed: the choice lasts for this page */
	}
}

async function vault(): Promise<DeviceVault> {
	const v = vaultOverride ?? vaultLoaded ?? (vaultLoaded = await import("@/packages/actioneditor-editor/services/secure-storage"));
	if (!watching) {
		watching = true;
		// Locked, unlocked, set up or reset, here or by the inactivity timer: say so to whoever draws it.
		v.onSessionChange(() => void loadDeviceKeys(true));
		if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
			// Another tab of this browser changed a choice.
			window.addEventListener("storage", (event) => {
				if (event.key === DEVICE_KEYS_STORAGE || event.key === DEVICE_NAMES_STORAGE || event.key === null) void loadDeviceKeys(true);
			});
		}
	}
	return v;
}

function emptyState(stored: Stored): DeviceKeysState {
	return {
		passwordSet: false,
		unlocked: false,
		providers: OWN_KEY_PROVIDERS.map((p) => ({
			id: p.id,
			label: p.label,
			keyUrl: p.keyUrl,
			connected: false,
			hint: null,
			status: "ok" as const,
			lastError: null,
		})),
		uses: stored.uses,
	};
}

async function read(): Promise<DeviceKeysState> {
	const stored = readStored();
	if (typeof window === "undefined" || !ownKeyAllowedHere()) return emptyState(stored);
	try {
		const v = await vault();
		const passwordSet = await v.isMasterPasswordSet();
		const secrets = passwordSet ? await v.listSecrets() : [];
		others = secrets.filter((s) => !s.id.startsWith(SECRET_PREFIX) && !OWNED_ELSEWHERE.some((p) => s.id.startsWith(p))).map((s) => ({ id: s.id, label: s.label }));
		const providers: DeviceKeyInfo[] = OWN_KEY_PROVIDERS.map((p) => {
			const keys = deviceKeysAt(secretBase(p.id), secrets).map((k) => {
				const line = stored.refused[refusedId(p.id, k.connection)] ?? null;
				return {
					connection: k.connection,
					name: k.name,
					hint: /^[\x21-\x7e]{4}$/.test(k.label) ? k.label : null,
					status: line !== null ? ("refused" as const) : ("ok" as const),
					lastError: line,
					inUse: k.inUse,
				};
			});
			const used = keys.find((k) => k.inUse);
			return {
				id: p.id,
				label: p.label,
				keyUrl: p.keyUrl,
				connected: Boolean(used),
				hint: used?.hint ?? null,
				status: used?.status ?? "ok",
				lastError: used?.lastError ?? null,
				keys,
			};
		});
		return { passwordSet, unlocked: v.isSessionUnlocked(), providers, uses: stored.uses };
	} catch {
		// No IndexedDB here (some private windows): no key can be kept, so none answers.
		others = [];
		return emptyState(stored);
	}
}

/** Called when the device's keys, choices or lock change. */
export function subscribeDeviceKeys(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** What is known now, without waiting. Null until the first load has finished. */
export function deviceKeysStateSync(): DeviceKeysState | null {
	return state;
}

/** Keys in the vault that are not one of the three providers' (left by an older version). */
export function otherDeviceSecrets(): ReadonlyArray<{ id: string; label: string }> {
	return others;
}

/** The device's keys and choices, read from the vault and this browser's storage. `force` reads again. */
export function loadDeviceKeys(force = false): Promise<DeviceKeysState> {
	if (state && !force) return Promise.resolve(state);
	if (loading && !force) return loading;
	const turn = ++loadTurn;
	const request = read().then((next) => {
		// A slower, older read must not replace a newer one.
		if (turn !== loadTurn) return state ?? next;
		loading = null;
		state = next;
		emit();
		return next;
	});
	loading = request;
	return request;
}

/**
 * Read the device's keys early, so the gates that ask "does a key answer this work?" know.
 * A browser with no choice stored has no device key in use, so its vault is not opened (or
 * created) just for loading a page.
 */
export function primeDeviceKeys(): void {
	if (typeof window === "undefined" || !ownKeyAllowedHere() || state || loading) return;
	const stored = readStored();
	if (OWN_KEY_USES.some((use) => stored.uses[use])) {
		void loadDeviceKeys();
		return;
	}
	state = emptyState(stored);
	emit();
}

/**
 * The device's choice for one kind of work out of a loaded state. Null when nothing is chosen,
 * the chosen provider has no key here any more, or the provider refused the key.
 */
export function deviceChoiceIn(s: DeviceKeysState | null, use: OwnKeyUse): OwnKeyChoice | null {
	const choice = s?.uses[use];
	if (!s || !choice) return null;
	const provider = s.providers.find((p) => p.id === choice.provider);
	if (!provider?.connected || provider.status === "refused") return null;
	return choice;
}

/** The vault is open on this page right now. False until the device's keys have loaded. */
export function deviceVaultUnlocked(): boolean {
	const v = vaultOverride ?? vaultLoaded;
	return v ? v.isSessionUnlocked() : false;
}

/** Lock the vault now: the keys stay, and need the master password again. */
export function lockDeviceVault(): void {
	(vaultOverride ?? vaultLoaded)?.lockSession();
}

/**
 * Keep the vault from locking for inactivity while a job uses a device key. It opens nothing.
 * Call the returned function when the job ends.
 */
export function holdDeviceVault(): () => void {
	const v = vaultOverride ?? vaultLoaded;
	return v ? v.holdSession() : () => {};
}

const LABELS: Record<OwnKeyProviderId, string> = { anthropic: "Claude", openai: "OpenAI", gemini: "Gemini" };

function lockedError(provider: OwnKeyProviderId): OwnKeyError {
	return new OwnKeyError(
		`Your ${LABELS[provider]} key on this device is locked. Unlock it with your master password, then try again.`,
		"locked",
		423,
	);
}

/** A provider's failure as the tab's own error. The message is one short line and never holds the key. */
function failure(err: unknown, provider: OwnKeyProviderId, key: string): OwnKeyError {
	if (err instanceof OwnKeyProviderError) {
		let message = vendorLine(err.message, key) || `${LABELS[provider]} did not answer.`;
		// An organization that takes no requests from a browser (zero data retention): the key is good, only not here.
		if (/CORS requests are not allowed/i.test(message)) {
			message = `${LABELS[provider]} does not take requests from a browser for this organization. Save the key to your account instead.`;
		}
		return new OwnKeyError(message, err.kind, err.status);
	}
	return new OwnKeyError(`${LABELS[provider]} could not be reached. Check your connection and try again.`, "unavailable", 0);
}

const keysOf = async (v: DeviceVault, provider: OwnKeyProviderId) => deviceKeysAt(secretBase(provider), await v.listSecrets());

async function openKey(v: DeviceVault, provider: OwnKeyProviderId): Promise<{ key: string; connection: string }> {
	if (!v.isSessionUnlocked()) throw lockedError(provider);
	let key: string | null;
	let connection = "";
	try {
		const used = (await keysOf(v, provider)).find((k) => k.inUse);
		connection = used?.connection ?? "";
		key = used ? await v.getSecret(used.id) : null;
	} catch {
		// Locked between the check and the read (the timer, or Lock in another panel).
		throw lockedError(provider);
	}
	if (!key) {
		void loadDeviceKeys(true);
		throw new OwnKeyError(`There is no ${LABELS[provider]} key on this device any more.`, "no_key", 409);
	}
	return { key, connection };
}

function markRefused(provider: OwnKeyProviderId, connection: string, line: string | null): void {
	const stored = readStored();
	const refused = { ...stored.refused };
	const id = refusedId(provider, connection);
	if (line === null) delete refused[id];
	else refused[id] = vendorLine(line) || "The provider did not accept this key.";
	writeStored({ ...stored, refused });
}

/**
 * One answer through the device's key for this kind of work, asked of the provider from this
 * tab. Nothing goes to our server. Throws `OwnKeyError`: "locked" when the vault is locked (the
 * caller decides whether a person may be asked to unlock, `./unlock.ts`), "no_key" when the use
 * has no device key, "key_refused" when the provider rejected it (work then falls back until the
 * key is replaced), and the provider's own failures. `Error("Stopped")` when the signal aborts.
 */
export async function completeOnDevice(use: OwnKeyUse, request: OwnKeyRequest, signal?: AbortSignal): Promise<string> {
	if (signal?.aborted) throw new Error("Stopped");
	if (!ownKeyAllowedHere()) throw new OwnKeyError("An AI key cannot answer on this page.", "no_key", 409);
	const choice = deviceChoiceIn(await loadDeviceKeys(), use);
	if (!choice) throw new OwnKeyError("No key on this device is chosen for this work.", "no_key", 409);
	const v = await vault();
	// The key is read for this one request and dropped with it.
	const { key, connection } = await openKey(v, choice.provider);
	try {
		const answer = await ownKeyProviderInBrowser(choice.provider).complete(key, choice.model, request, signal);
		return answer.text;
	} catch (err) {
		if (signal?.aborted) throw new Error("Stopped");
		const failed = failure(err, choice.provider, key);
		if (failed.code === "key_refused") {
			markRefused(choice.provider, connection, failed.message);
			void loadDeviceKeys(true);
		}
		throw failed;
	}
}

/** The models the device's key can use at one provider, read from the provider by this tab. The vault must be open. */
export async function listDeviceKeyModels(provider: OwnKeyProviderId, signal?: AbortSignal): Promise<OwnKeyModel[]> {
	const v = await vault();
	const { key } = await openKey(v, provider);
	try {
		return await ownKeyProviderInBrowser(provider).listModels(key, signal);
	} catch (err) {
		throw failure(err, provider, key);
	}
}

/**
 * Keep a key on this device. The vault must be open (the panel sets a master password or
 * unlocks first). The key is checked with the provider from this tab before it is stored, so a
 * refused key is never kept. `as`: which key it replaces, or the name it is added with; left out, it
 * replaces the one in use. Returns the new state.
 */
export async function saveDeviceKey(provider: OwnKeyProviderId, typed: string, as: SaveAs = {}): Promise<DeviceKeysState> {
	if (!ownKeyAllowedHere()) throw new OwnKeyError("A key cannot be kept on this page.", "invalid", 400);
	const key = typed.trim();
	const adapter = ownKeyProviderInBrowser(provider);
	if (!key || key.length > MAX_KEY_CHARS || !adapter.looksLikeKey(key)) {
		throw new OwnKeyError(`That does not look like a ${adapter.label} key. Copy it again from ${adapter.keyUrl}`, "invalid", 400);
	}
	const v = await vault();
	if (!v.isSessionUnlocked()) throw lockedError(provider);
	const place = placeDeviceKey(secretBase(provider), await keysOf(v, provider), as);
	try {
		await adapter.listModels(key);
	} catch (err) {
		throw failure(err, provider, key);
	}
	try {
		await v.saveSecret(place.id, key.slice(-4), key);
	} catch {
		throw lockedError(provider);
	}
	place.done();
	markRefused(provider, place.connection, null);
	return loadDeviceKeys(true);
}

/** Run this device's work at a provider on another of its keys here. Needs no password. */
export async function chooseDeviceKey(provider: OwnKeyProviderId, connection: string): Promise<DeviceKeysState> {
	chooseDeviceKeyAt(secretBase(provider), await keysOf(await vault(), provider), connection);
	return loadDeviceKeys(true);
}

export async function renameDeviceKey(provider: OwnKeyProviderId, connection: string, name: string): Promise<DeviceKeysState> {
	renameDeviceKeyAt(secretBase(provider), await keysOf(await vault(), provider), connection, name);
	return loadDeviceKeys(true);
}

/**
 * Remove a device key (left out: the one in use). With a provider's last one, uses on this device
 * that pointed at it go back to the default. The vault must be open.
 */
export async function removeDeviceKey(provider: OwnKeyProviderId, connection?: string): Promise<DeviceKeysState> {
	const v = await vault();
	if (!v.isSessionUnlocked()) throw lockedError(provider);
	const keys = await keysOf(v, provider);
	const gone = keys.find((k) => (connection === undefined ? k.inUse : k.connection === connection));
	if (!gone) return loadDeviceKeys(true);
	await v.deleteSecret(gone.id);
	forgetDeviceKeyAt(secretBase(provider), keys, gone.connection);
	const stored = readStored();
	const uses = { ...stored.uses };
	if (keys.length === 1) for (const use of OWN_KEY_USES) if (uses[use]?.provider === provider) uses[use] = null;
	const refused = { ...stored.refused };
	delete refused[refusedId(provider, gone.connection)];
	writeStored({ uses, refused });
	return loadDeviceKeys(true);
}

/** Remove a key an older version left in the vault. The vault must be open. */
export async function removeOtherDeviceSecret(id: string): Promise<DeviceKeysState> {
	const v = await vault();
	if (id.startsWith(SECRET_PREFIX) || OWNED_ELSEWHERE.some((p) => id.startsWith(p)) || !v.isSessionUnlocked()) throw new OwnKeyError("Unlock the keys on this device first.", "locked", 423);
	await v.deleteSecret(id);
	return loadDeviceKeys(true);
}

/**
 * Change which kinds of work use a device key, on this device. Uses left out are unchanged;
 * null clears one. Needs no password: which provider and model a use points at is not secret.
 */
export async function saveDeviceKeyUses(uses: Partial<OwnKeyUses>): Promise<DeviceKeysState> {
	const now = await loadDeviceKeys(true);
	const stored = readStored();
	const next = { ...stored.uses };
	for (const use of OWN_KEY_USES) {
		if (!(use in uses)) continue;
		const choice = normalizeOwnKeyUses({ [use]: uses[use] })[use];
		if (choice && !now.providers.find((p) => p.id === choice.provider)?.connected) {
			throw new OwnKeyError(`Add a ${LABELS[choice.provider]} key on this device first.`, "no_key", 409);
		}
		next[use] = choice;
	}
	writeStored({ ...stored, uses: next });
	return loadDeviceKeys(true);
}

/**
 * Forgot the password: delete every key kept in this browser, the master password, and the
 * device's choices. Needs no password, and cannot be undone. Keys on an account are not touched.
 * Afterwards a new password can be set and keys added again.
 */
export async function resetDeviceKeys(): Promise<DeviceKeysState> {
	const v = await vault();
	await v.resetSecureStorage();
	writeStored({ uses: emptyOwnKeyUses(), refused: {} });
	return loadDeviceKeys(true);
}

/** Tests: a stand-in vault (null puts the real one back), and a clean slate. */
export function _setDeviceVaultForTests(next: DeviceVault | null): void {
	vaultOverride = next;
	vaultLoaded = null;
	watching = false;
	state = null;
	loading = null;
	loadTurn++;
	memory = null;
	others = [];
	listeners.clear();
}
