/**
 * Which of a person's own AI keys answers a kind of work on this page, and where it is kept.
 *
 * A key is kept in one of two places: sealed on the account (`./client.ts`; our server calls the
 * provider) or in this browser's vault (`./device.ts`; this tab calls the provider). The rest of
 * the code does not look at either. It asks here: `ownKeyHere(use)` from what is already loaded,
 * `resolveOwnKeyHere(use)` when it can wait, and `completeWithOwnKeyHere` for one answer.
 *
 * The rules:
 *  - A choice made on this device wins on this device, for work in this tab. The account's
 *    choice answers when the device has none (or its key was refused).
 *  - A guest has no account, so only a device key can answer, and nothing is asked of our server.
 *  - A device key needs its vault open. Work a person just started may ask for the master
 *    password (`ask`); if they close the question the work stops with a "locked" error. Work
 *    nobody is waiting on never asks: it goes on as if the device had no key.
 *  - Never on a worker box's page or in the AI window (`./page.ts`).
 *
 * Queued jobs another machine's page runs (`./job-pass.ts`, `./job-gate.ts`) do not come through
 * here: the server reads the account's choice itself and has never heard of a device key.
 *
 * Browser-safe: fetch only.
 */

import { completeViaJobKey, jobKeyFor } from "./job-key";
import { getEditorHost } from "@/packages/editor-host";
import { completeViaOwnKey, loadOwnKeys, OwnKeyError, ownKeysStateSync, subscribeOwnKeys } from "./client";
import {
	completeOnDevice,
	deviceChoiceIn,
	deviceKeysStateSync,
	deviceVaultUnlocked,
	loadDeviceKeys,
	primeDeviceKeys,
	subscribeDeviceKeys,
} from "./device";
import { ownKeyAllowedHere } from "./page";
import { askToUnlock, canAskToUnlock, subscribeUnlockAsks } from "./unlock";
import type {
	DeviceKeysState,
	OwnKeyAnswer,
	OwnKeyChoice,
	OwnKeyProviderId,
	OwnKeyRequest,
	OwnKeysState,
	OwnKeyUse,
} from "./uses";

export { ownKeyAllowedHere };

const NAMES: Record<OwnKeyProviderId, string> = { anthropic: "Claude", openai: "OpenAI", gemini: "Gemini" };

/** The account's choice for a use out of a loaded state. Null while the provider has refused the stored key. */
export function accountChoiceIn(account: OwnKeysState | null, use: OwnKeyUse): OwnKeyChoice | null {
	const choice = account?.uses[use];
	if (!account || !choice) return null;
	const provider = account.providers.find((p) => p.id === choice.provider);
	if (provider && (provider.status === "refused" || provider.connected === false)) return null;
	return choice;
}

/**
 * The answer out of two loaded states. `deviceUsable` says whether a device key can be reached
 * at all right now: its vault is open, or a person can be asked to open it.
 */
export function ownKeyAnswerIn(
	account: OwnKeysState | null,
	device: DeviceKeysState | null,
	use: OwnKeyUse,
	deviceUsable: boolean,
): OwnKeyAnswer | null {
	const onDevice = deviceUsable ? deviceChoiceIn(device, use) : null;
	if (onDevice) return { ...onDevice, place: "device" };
	const onAccount = accountChoiceIn(account, use);
	return onAccount ? { ...onAccount, place: "account" } : null;
}

const cache = new Map<OwnKeyUse, { key: string; answer: OwnKeyAnswer | null }>();

/**
 * The key that answers this kind of work on this page, from what is already loaded. Null
 * before the first load, on a page that may not use a key, and when no key answers. The same
 * object is returned until the answer changes, so a component can subscribe to it.
 */
export function ownKeyHere(use: OwnKeyUse): OwnKeyAnswer | null {
	const job = jobAnswer(use);
	if (job) return job;
	if (!ownKeyAllowedHere()) return null;
	const account = getEditorHost().libraries.account ? ownKeysStateSync() : null;
	const answer = ownKeyAnswerIn(account, deviceKeysStateSync(), use, deviceVaultUnlocked() || canAskToUnlock());
	const key = answer ? `${answer.place}:${answer.provider}:${answer.model}` : "";
	const kept = cache.get(use);
	if (kept && kept.key === key) return kept.answer;
	cache.set(use, { key, answer });
	return answer;
}

/**
 * Whether a key is chosen for this kind of work at all, on the device or the account, whatever
 * the vault's lock says right now. For noticing that a key was newly given to a use.
 */
export function ownKeyGivenHere(use: OwnKeyUse): boolean {
	if (!ownKeyAllowedHere()) return false;
	const account = getEditorHost().libraries.account ? ownKeysStateSync() : null;
	return ownKeyAnswerIn(account, deviceKeysStateSync(), use, true) !== null;
}

/** Both places have been read at least once on this page (a guest has only the device). */
export function ownKeysHereLoaded(): boolean {
	return deviceKeysStateSync() !== null && (!getEditorHost().libraries.account || ownKeysStateSync() !== null);
}

/** Called when either place changes, the vault locks or opens, or the unlock dialog mounts. */
export function subscribeOwnKeysHere(listener: () => void): () => void {
	const stops = [subscribeOwnKeys(listener), subscribeDeviceKeys(listener), subscribeUnlockAsks(listener)];
	return () => {
		for (const stop of stops) stop();
	};
}

/** Read both places once, early, so `ownKeyHere` knows. Nothing on a box page; a guest's account is not asked for. */
export function primeOwnKeysHere(): void {
	if (!ownKeyAllowedHere()) return;
	primeDeviceKeys();
	void loadOwnKeys();
}

/** "Claude", "OpenAI" or "Gemini": the provider's own label where its place has loaded one. */
export function ownKeyProviderName(choice: Pick<OwnKeyChoice, "provider"> & { place?: OwnKeyAnswer["place"] }): string {
	const known =
		choice.place === "device"
			? deviceKeysStateSync()?.providers.find((p) => p.id === choice.provider)?.label
			: ownKeysStateSync()?.providers.find((p) => p.id === choice.provider)?.label;
	return known?.trim() || NAMES[choice.provider] || "AI";
}

/** The error for a device key whose vault stayed locked. */
function stillLocked(choice: OwnKeyChoice): OwnKeyError {
	return new OwnKeyError(
		`Your ${NAMES[choice.provider]} key on this device is locked, so this did not start. Unlock it with your master password, or turn the key off for this work in Settings.`,
		"locked",
		423,
	);
}

/**
 * The key that answers this kind of work, after loading what is not loaded yet.
 *
 * `ask`: a person just started this work, so when the device's key is locked they are asked
 * for the master password, once. If they close the question this throws an `OwnKeyError` with
 * code "locked". Without `ask`, or where nobody can be asked, a locked device key is passed
 * over: the account's key answers if there is one, otherwise null.
 */
export async function resolveOwnKeyHere(
	use: OwnKeyUse,
	opts: { ask?: boolean; signal?: AbortSignal } = {},
): Promise<OwnKeyAnswer | null> {
	const job = jobAnswer(use);
	if (job) return job;
	if (!ownKeyAllowedHere()) return null;
	const [account, device] = await Promise.all([getEditorHost().libraries.account ? loadOwnKeys() : null, loadDeviceKeys()]);
	const onDevice = deviceChoiceIn(device, use);
	if (onDevice) {
		if (deviceVaultUnlocked()) return { ...onDevice, place: "device" };
		if (opts.ask && canAskToUnlock()) {
			const opened = await askToUnlock({ provider: NAMES[onDevice.provider], signal: opts.signal });
			if (opts.signal?.aborted) throw new Error("Stopped");
			// Read again: the dialog may have reset the vault instead of opening it.
			const now = deviceChoiceIn(await loadDeviceKeys(true), use);
			if (opened && now && deviceVaultUnlocked()) return { ...now, place: "device" };
			if (now) throw stillLocked(now);
		}
	}
	const onAccount = accountChoiceIn(account, use);
	return onAccount ? { ...onAccount, place: "account" } : null;
}

/**
 * One answer through the key that `answer` names: from this tab for a device key, through our
 * server for an account key. Throws `OwnKeyError` (codes "no_key", "key_refused", "locked" and
 * the provider's failures) and `Error("Stopped")` when the signal aborts.
 */
export function completeWithOwnKeyHere(
	answer: Pick<OwnKeyAnswer, "place">,
	use: OwnKeyUse,
	request: OwnKeyRequest,
	signal?: AbortSignal,
): Promise<string> {
	if (answer.place === "job") {
		const key = jobKeyFor(use);
		if (!key) return Promise.reject(new OwnKeyError("This job's AI key is no longer open here.", "no_key", 409));
		return completeViaJobKey(key, request, signal);
	}
	return answer.place === "device" ? completeOnDevice(use, request, signal) : completeViaOwnKey(use, request, signal);
}

/**
 * A queued job's key, while that job runs on this page (./job-key.ts). It comes first: the job
 * is someone's (on a box page, maybe not this page's person), so its own choice answers it.
 */
function jobAnswer(use: OwnKeyUse): OwnKeyAnswer | null {
	const key = jobKeyFor(use);
	return key
		? { provider: key.provider, model: key.model, place: "job", ...(key.workflow ? { workflow: true as const } : {}), ...(key.house ? { house: true as const } : {}) }
		: null;
}

export function _resetOwnKeysHereForTests(): void {
	cache.clear();
}
