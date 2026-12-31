/**
 * Service keys (./service-keys.ts) kept in this browser only: in the vault, encrypted under the
 * person's master password, and never sent to our server. The record's label is the key's last four
 * characters, so a locked vault can still list what it holds. Several of one service: ./device-names.ts.
 * Browser only.
 */
import { ownKeyAllowedHere } from "@/lib/llm/own-keys/page";
import { deviceKeysAt, forgetDeviceKeyAt, placeDeviceKey, renameDeviceKeyAt, chooseDeviceKeyAt } from "./device-names";
import type { SaveAs } from "./key-names";
import { SERVICE_KEYS, type ServiceKey } from "./service-keys";

/** The part of the vault used here (packages/actioneditor-editor/services/secure-storage.ts). */
export interface ServiceKeyVault {
	isMasterPasswordSet(): Promise<boolean>;
	listSecrets(): Promise<ReadonlyArray<{ id: string; label: string }>>;
	saveSecret(id: string, label: string, value: string): Promise<void>;
	getSecret(id: string): Promise<string | null>;
	deleteSecret(id: string): Promise<void>;
	isSessionUnlocked(): boolean;
}

/** Also named in OWNED_ELSEWHERE (lib/llm/own-keys/device.ts), so these are not listed there as left over. */
const PREFIX = "service-key:";

export async function listDeviceServiceKeys(vault: ServiceKeyVault): Promise<Array<{ provider: string; hint: string; connection: string; name: string | null; inUse: boolean }>> {
	if (!(await vault.isMasterPasswordSet())) return [];
	const kept = await vault.listSecrets();
	return SERVICE_KEYS.flatMap((s) => deviceKeysAt(PREFIX + s.id, kept).map((k) => ({ provider: s.id, hint: k.label, connection: k.connection, name: k.name, inUse: k.inUse })));
}

const keysOf = async (vault: ServiceKeyVault, provider: string) => deviceKeysAt(PREFIX + provider, await vault.listSecrets());

/** Checks the key with the service from this tab, then keeps it. The vault must be open. */
export async function saveDeviceServiceKey(vault: ServiceKeyVault, service: ServiceKey, typed: string, as: SaveAs = {}): Promise<void> {
	if (!ownKeyAllowedHere()) throw new Error("A key cannot be kept on this page.");
	if (!vault.isSessionUnlocked()) throw new Error("Unlock this browser's keys first.");
	const key = typed.trim();
	const place = placeDeviceKey(PREFIX + service.id, await keysOf(vault, service.id), as);
	await service.check(key);
	await vault.saveSecret(place.id, key.slice(-4), key);
	place.done();
}

/** The key, for work this tab does; null when none is kept here or the vault is locked. */
export async function getDeviceServiceKey(vault: ServiceKeyVault, provider: string): Promise<string | null> {
	if (!vault.isSessionUnlocked()) return null;
	const used = (await keysOf(vault, provider)).find((k) => k.inUse);
	return used ? vault.getSecret(used.id) : null;
}

export async function chooseDeviceServiceKey(vault: ServiceKeyVault, provider: string, connection: string): Promise<void> {
	chooseDeviceKeyAt(PREFIX + provider, await keysOf(vault, provider), connection);
}

export async function renameDeviceServiceKey(vault: ServiceKeyVault, provider: string, connection: string, name: string): Promise<void> {
	renameDeviceKeyAt(PREFIX + provider, await keysOf(vault, provider), connection, name);
}

/** `connection` left out: the one in use. */
export async function deleteDeviceServiceKey(vault: ServiceKeyVault, provider: string, connection?: string): Promise<void> {
	const keys = await keysOf(vault, provider);
	const gone = keys.find((k) => (connection === undefined ? k.inUse : k.connection === connection));
	if (!gone) return;
	await vault.deleteSecret(gone.id);
	forgetDeviceKeyAt(PREFIX + provider, keys, gone.connection);
}
