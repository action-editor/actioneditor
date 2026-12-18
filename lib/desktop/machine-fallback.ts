/**
 * Inside the desktop app or the AWS editor, captions (whisper.cpp) and the
 * language model (llama-server) run on the machine. When the machine cannot
 * take the work (its program or the model's file is missing, the program
 * failed), the browser used to carry on in silence, downloading its own copy
 * of the model. Now that is the person's call (Settings → AI Models, "When
 * this machine can't run it", `browserAi.machineFallback`):
 *
 *   "stop"    (default) the work stops with the machine's reason: MachineUnavailableError.
 *   "browser" the browser carries on, and a notice says so and why.
 *
 * A "Run in this browser" button on the error retries one run with
 * `withBrowserAllowed`, whatever the setting.
 *
 * The page's settings store keeps the setting here (`setMachineFallback`);
 * nothing in this file reads React.
 */

export type MachineFallback = "stop" | "browser";
export type MachineWork = "captions" | "language";

const WORK_NAME: Record<MachineWork, string> = {
	captions: "Captions",
	language: "The language model",
};

let setting: MachineFallback = "stop";
let allowedRuns = 0;

export function setMachineFallback(value: MachineFallback | undefined | null): void {
	setting = value === "browser" ? "browser" : "stop";
}

export function machineFallbackSetting(): MachineFallback {
	return setting;
}

/** Whether work the machine could not take may run in the browser now. */
export function browserFallbackAllowed(): boolean {
	return setting === "browser" || allowedRuns > 0;
}

/** Run `fn` with the browser allowed to take over, for a "Run in this browser" retry. */
export async function withBrowserAllowed<T>(fn: () => Promise<T>): Promise<T> {
	allowedRuns++;
	try {
		return await fn();
	} finally {
		allowedRuns--;
	}
}

/** The machine could not run this, and the browser was not allowed to take it. */
export class MachineUnavailableError extends Error {
	readonly work: MachineWork;
	readonly reason: string;
	constructor(work: MachineWork, reason: string) {
		super(machineUnavailableMessage(work, reason));
		this.name = "MachineUnavailableError";
		this.work = work;
		this.reason = reason;
	}
}

export function isMachineUnavailable(err: unknown): err is MachineUnavailableError {
	return err instanceof Error && err.name === "MachineUnavailableError";
}

function cleanReason(reason: string): string {
	const r = String(reason || "").trim().replace(/\.$/, "");
	return r || "it gave no reason";
}

export function machineUnavailableMessage(work: MachineWork, reason: string): string {
	return `${WORK_NAME[work]} could not run on this machine: ${cleanReason(reason)}. Nothing was run in the browser instead.`;
}

export function machineFallbackNotice(work: MachineWork, reason: string): string {
	return `${WORK_NAME[work]} ran in this browser, not on this machine: ${cleanReason(reason)}.`;
}

/**
 * The machine could not take this work. Throws MachineUnavailableError when
 * the browser may not take over; otherwise says so in a notice and returns,
 * and the caller carries on in the browser.
 */
export function machineCouldNot(work: MachineWork, reason: string): void {
	if (!browserFallbackAllowed()) throw new MachineUnavailableError(work, reason);
	console.info(`[machine] ${work} runs in the browser instead:`, reason);
	void import("@/lib/browser-ai/model-manager")
		.then((m) => m._noticeFromOutside({ kind: "machine-fallback", message: machineFallbackNotice(work, reason) }))
		.catch(() => {});
}
