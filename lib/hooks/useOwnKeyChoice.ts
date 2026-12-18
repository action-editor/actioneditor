/**
 * useOwnKeyChoice — which of a person's own AI keys answers a kind of work
 * in this tab, and where it is kept (the account or this device), or null.
 * Re-renders when the keys, their uses or the device vault's lock change. Null
 * on the server and until the first load (BrowserAiBoot starts it), so the
 * first client render matches the server's.
 */

"use client";

import { useCallback, useSyncExternalStore } from "react";
import type { LlmScope } from "../browser-ai/browser-ai-preference";
import { ownKeySyncChoice } from "../browser-ai/own-key-route";
import { subscribeOwnKeysHere } from "../llm/own-keys/here";
import type { OwnKeyAnswer } from "../llm/own-keys/uses";

const none = () => null;

export function useOwnKeyChoice(scope: LlmScope): OwnKeyAnswer | null {
	const now = useCallback(() => ownKeySyncChoice(scope), [scope]);
	return useSyncExternalStore(subscribeOwnKeysHere, now, none);
}
