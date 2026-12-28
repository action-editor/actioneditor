/**
 * Service keys (./service-keys.ts) kept in this browser only: in the vault, encrypted under the
 * person's master password, and never sent to our server. The record's label is the key's last four
 * characters, so a locked vault can still list what it holds. Browser only.
 */
import { ownKeyAllowedHere } from "@/lib/llm/own-keys/page";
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

export async function listDeviceServiceKeys(vault: ServiceKeyVault): Promise<Array<{ provider: string; hint: string }>> {
	if (!(await vault.isMasterPasswordSet())) return [];
	const kept = await vault.listSecrets();
	return SERVICE_KEYS.flatMap((s) => {
		const record = kept.find((k) => k.id === PREFIX + s.id);
		return record ? [{ provider: s.id, hint: record.label }] : [];
	});
}

/** Checks the key with the service from this tab, then keeps it. The vault must be open. */
export async function saveDeviceServiceKey(vault: ServiceKeyVault, service: ServiceKey, typed: string): Promise<void> {
	if (!ownKeyAllowedHere()) throw new Error("A key cannot be kept on this page.");
	if (!vault.isSessionUnlocked()) throw new Error("Unlock this browser's keys first.");
	const key = typed.trim();
	await service.check(key);
	await vault.saveSecret(PREFIX + service.id, key.slice(-4), key);
}

/** The key, for work this tab does; null when none is kept here or the vault is locked. */
export async function getDeviceServiceKey(vault: ServiceKeyVault, provider: string): Promise<string | null> {
	return vault.isSessionUnlocked() ? vault.getSecret(PREFIX + provider) : null;
}

export async function deleteDeviceServiceKey(vault: ServiceKeyVault, provider: string): Promise<void> {
	await vault.deleteSecret(PREFIX + provider);
}
