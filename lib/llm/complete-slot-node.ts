import { AsyncLocalStorage } from "node:async_hooks";
import { installLlmSlotStore, type LlmSlot } from "./complete-slot";

/**
 * Server-only. Imported by the text-job route so overlapping llama-server
 * replays do not share one slot. Client pages must not import this file.
 */
const slot = new AsyncLocalStorage<LlmSlot>();

installLlmSlotStore({
	getStore: () => slot.getStore(),
	run: (value, fn) => slot.run(value, fn),
});
