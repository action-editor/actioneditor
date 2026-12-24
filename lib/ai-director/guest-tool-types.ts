/**
 * The shape of a tool a guest's tab runs over what this browser holds. Its own
 * file so the tool lists beside guest-tools.ts (guest-pipeline-tools.ts,
 * guest-template-tools.ts, guest-review-tools.ts) share it without importing
 * that file, which imports them.
 */

import type { DirectorToolDescriptor } from "./catalog-format";

/** `signal` aborts when the guest cancels the job from the work list (lib/browser-ai/work-gate.ts), or the caller stops the call. */
export type GuestToolRun = (args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;

/** What a long call says while it runs, for a caller that reports on it (an AI app through the bridge). */
export type GuestToolProgress = (update: { phase?: string; message?: string; progress?: number }) => void;

export interface GuestLocalTool extends DirectorToolDescriptor {
	run: GuestToolRun;
}
