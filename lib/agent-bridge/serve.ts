/**
 * The editor's answers to a bridge's messages, whatever carries them.
 *
 * The desktop app's window uses this over the app's own channel
 * (desktop-link.ts). The browser tab's line (local-link.ts) has the same steps
 * written into its connection state. Browser only; makes no request.
 */

import type { BridgeToTab, TabToBridge } from "./protocol";
import { type AgentToolSettings, answerAgentDownload, runGuestAgentTool } from "./run-tool";

export interface BridgeCallServerOptions {
	send: (message: TabToBridge) => void;
	settings: () => AgentToolSettings;
	/** A tool started (its name) or the last one ended (null, with how many have run). */
	onRunning?: (tool: string | null, callsDone: number) => void;
	onBye?: (reason: string) => void;
	runTool?: typeof runGuestAgentTool;
	answer?: typeof answerAgentDownload;
}

export interface BridgeCallServer {
	handle: (message: BridgeToTab) => void;
	/** Stop every call in flight (the line closed, or the person switched it off). */
	stopAll: () => void;
}

export function createBridgeCallServer(opts: BridgeCallServerOptions): BridgeCallServer {
	const runTool = opts.runTool ?? runGuestAgentTool;
	const answer = opts.answer ?? answerAgentDownload;
	const calls = new Map<string, AbortController>();
	let done = 0;
	let closed = false;

	return {
		stopAll: () => {
			closed = true;
			for (const c of calls.values()) c.abort();
			calls.clear();
		},
		handle: (message) => {
			if (message.type === "bye") {
				opts.onBye?.(message.reason || "The AI app closed the connection.");
				return;
			}
			if (message.type === "cancel") {
				calls.get(message.id)?.abort();
				return;
			}
			if (message.type === "answer") {
				answer(message.askId, message.yes);
				return;
			}
			if (message.type !== "call" || calls.has(message.id)) return;
			const stop = new AbortController();
			calls.set(message.id, stop);
			const { id, tool } = message;
			opts.onRunning?.(tool, done);
			void runTool(tool, message.args ?? {}, {
				settings: opts.settings(),
				...(message.allowDownload ? { allowDownload: message.allowDownload } : {}),
				signal: stop.signal,
				onProgress: (p) =>
					opts.send({
						type: "progress",
						id,
						...(p.message ? { message: p.message } : {}),
						...(typeof p.progress === "number" ? { progress: p.progress } : {}),
					}),
				onAsk: (askId, question) => opts.send({ type: "ask", id, askId, question }),
			}).then((outcome) => {
				calls.delete(id);
				if (closed) return;
				done += 1;
				opts.onRunning?.(null, done);
				opts.send(
					outcome.ok
						? { type: "result", id, ok: true, result: outcome.result }
						: { type: "result", id, ok: false, error: outcome.error, ...(outcome.download ? { download: outcome.download } : {}) },
				);
			});
		},
	};
}
