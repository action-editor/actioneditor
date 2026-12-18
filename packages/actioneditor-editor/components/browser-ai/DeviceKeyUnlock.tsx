"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { answerUnlockAsk, registerUnlockAsker, subscribeUnlockAsks, unlockAskFor } from "@/lib/llm/own-keys/unlock";
import { DeviceVaultDialogs } from "../../editor/settings/DeviceVaultDialogs";

/**
 * The master password question that work raises when it needs a key kept on this device and
 * the vault is locked (lib/llm/own-keys/unlock.ts). Work that is not UI code (a lease, the AI
 * Director) asks there and waits; this draws the question, opens the vault with what the person
 * types, and answers. Closing it answers no. "Forgot the password?" leads to deleting the keys
 * and the password, which also answers no: the key the work wanted is gone.
 *
 * BrowserAiBoot mounts one per page, never in the AI window. A second copy stays empty.
 */
export function DeviceKeyUnlock() {
	const [askerId, setAskerId] = useState<number | null>(null);
	useEffect(() => {
		const handle = registerUnlockAsker();
		setAskerId(handle.id);
		return () => handle.unregister();
	}, []);
	const getAsk = useCallback(() => (askerId === null ? null : unlockAskFor(askerId)), [askerId]);
	const ask = useSyncExternalStore(subscribeUnlockAsks, getAsk, () => null);
	const askId = ask?.id ?? null;
	const done = useCallback(
		(opened: boolean) => {
			if (askId !== null) answerUnlockAsk(askId, opened);
		},
		[askId],
	);
	return <DeviceVaultDialogs mode={ask ? "unlock" : null} provider={ask?.provider ?? null} onDone={done} />;
}

export default DeviceKeyUnlock;
