"use client";

/**
 * agent-connect.tsx — "Connect an AI agent" for the guest editor.
 *
 * A guest has no account, so an AI client reaches this tab through a small
 * program on the person's own computer (bridge/), never through our servers.
 * That program opens actioneditor.com/#agent=<code>; this asks the person once,
 * then holds the line (lib/agent-bridge/local-link.ts). While an agent is
 * connected the chip says so and names the tool it is running.
 *
 * AgentConnect is mounted by the guest editor page only. The same connection
 * is offered to everyone under Settings → Connect AI apps
 * (packages/actioneditor-editor/editor/LocalAgentSection.tsx), and a signed-in editor
 * mounts AgentPairingAsk from its toolbar. All behind PUBLIC_AGENT_BRIDGE.
 */

import { useTranslations } from "use-intl";
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import {
	agentLinkState,
	connectAgentBridge,
	declineAgentPairing,
	disconnectAgentBridge,
	offerAgentPairing,
	PERMISSION_HINT_MS,
	setAgentToolSettings,
	subscribeAgentLink,
} from "@/lib/agent-bridge/local-link";
import { AGENT_HASH_PREFIX, parsePairingCode } from "@/lib/agent-bridge/protocol";
import { bridgeClaudeCodeCommand, bridgeConfigJson } from "@/lib/agent-bridge/setup-text";
import { registerWebMcpTools, webMcpSupported } from "@/lib/agent-bridge/web-mcp";
import { requestSignup } from "@/lib/plan/upgrade-offers";
import { getEditorHost } from "@/packages/editor-host";

/** The published name of the bridge program, once the owner has published it. */
const BRIDGE_PACKAGE = process.env.PUBLIC_AGENT_BRIDGE_PACKAGE ?? "";

/** Reads a pairing code out of the address and takes it out again, so a reload or a shared link does not carry it. */
function takeCodeFromAddress(): ReturnType<typeof parsePairingCode> {
	if (typeof window === "undefined" || !window.location.hash.startsWith(AGENT_HASH_PREFIX)) return null;
	const code = parsePairingCode(window.location.hash);
	try {
		window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
	} catch {
		// The code stays in the address; nothing else depends on it.
	}
	return code;
}

/**
 * Reads a pairing link's code and asks the person once. On the page itself,
 * not inside the editor: on a guest's first visit the editor sits in a frame
 * further down the landing page, and the question must be where the person is
 * looking. One per page: the guest page has it through AgentConnect, a
 * signed-in editor through its toolbar.
 */
export function AgentPairingAsk() {
	const link = useSyncExternalStore(subscribeAgentLink, agentLinkState, agentLinkState);
	const askTitleId = useId();
	const noAccount = getEditorHost().identity.promptForAccount;
	const t = useTranslations("apiKeys.agentConnect.ask");

	useEffect(() => {
		const read = () => {
			const code = takeCodeFromAddress();
			if (code) offerAgentPairing(code);
		};
		read();
		window.addEventListener("hashchange", read);
		return () => window.removeEventListener("hashchange", read);
	}, []);

	if (link.status !== "asking" || !link.code || typeof document === "undefined") return null;
	return createPortal(
		<div className="fixed inset-0 z-(--layer-agent) flex items-center justify-center bg-black/50 px-4">
			<div role="dialog" aria-modal="true" aria-labelledby={askTitleId} className="w-full max-w-md rounded-2xl bg-gray-1 p-6 text-left shadow-2xl ring-1 ring-black/10">
				<h2 id={askTitleId} className="text-4 font-semibold text-gray-12">
					{t("title")}
				</h2>
				<p className="mt-2 text-2 text-gray-11">
					{noAccount
						? t("bodyGuest")
						: t("bodyAccount")}
				</p>
				<p className="mt-2 text-2 text-gray-11">
					{t("localNetwork")}
				</p>
				<p className="mt-2 text-1 text-gray-11">{t("onlyIf")}</p>
				<div className="mt-5 flex justify-end gap-2">
					<button type="button" onClick={declineAgentPairing} className="rounded-lg border border-gray-6 px-4 py-2 text-2 font-medium text-gray-12 hover:bg-gray-3">
						{t("notNow")}
					</button>
					<button
						type="button"
						onClick={() => {
							const code = link.code;
							if (code) void connectAgentBridge(code);
						}}
						className="rounded-lg bg-indigo-9 px-4 py-2 text-2 font-semibold text-white hover:bg-indigo-10"
					>
						{t("allow")}
					</button>
				</div>
			</div>
		</div>,
		document.body,
	);
}

export function AgentConnect() {
	const link = useSyncExternalStore(subscribeAgentLink, agentLinkState, agentLinkState);
	const [open, setOpen] = useState(false);
	const [pasted, setPasted] = useState("");
	const [pasteError, setPasteError] = useState<string | null>(null);
	const [slow, setSlow] = useState(false);
	// An agent in this same browser (WebMCP): on where the browser has it, until switched off here.
	const [inBrowser, setInBrowser] = useState(true);
	const [inBrowserTools, setInBrowserTools] = useState(0);
	const canInBrowser = webMcpSupported();
	const codeFieldId = useId();
	const t = useTranslations("apiKeys.agentConnect");
	// The setup steps are the English of lib/agent-bridge/setup-text.ts (BRIDGE_SETUP_STEPS), translated here.
	const tSteps = useTranslations("apiKeys.localAgent.setupSteps.bridge");

	// The tool list an in-browser agent sees follows the switches below. `network` is read through
	// the dependency so the tools are registered again when it changes.
	const networkOn = link.settings.network;
	useEffect(() => {
		if (!canInBrowser || !inBrowser) {
			setInBrowserTools(0);
			return;
		}
		let stop: (() => void) | null = null;
		let gone = false;
		void registerWebMcpTools(() => ({ ...agentLinkState().settings, network: networkOn })).then((r) => {
			if (gone) r.stop();
			else {
				stop = r.stop;
				setInBrowserTools(r.count);
			}
		});
		return () => {
			gone = true;
			stop?.();
		};
	}, [canInBrowser, inBrowser, networkOn]);

	// A connect that has not answered after a moment is most likely the
	// browser's own question, which this page cannot see.
	useEffect(() => {
		setSlow(false);
		if (link.status !== "waiting-permission") return;
		const timer = setTimeout(() => setSlow(true), PERMISSION_HINT_MS);
		return () => clearTimeout(timer);
	}, [link.status]);

	const connectPasted = () => {
		const code = parsePairingCode(pasted);
		if (!code) {
			setPasteError(t("notPairingCode"));
			return;
		}
		setPasteError(null);
		setPasted("");
		void connectAgentBridge(code);
	};

	const connected = link.status === "connected";
	const chip = connected
		? link.runningTool
			? t("chipRunning", { tool: link.runningTool })
			: t("chipConnected")
		: link.status === "waiting-permission"
			? t("chipConnecting")
			: t("title");

	return (
		<>
			<AgentPairingAsk />

			<div data-agent-connect={link.status} className="fixed bottom-6 left-4 z-(--layer-bar) hidden min-[640px]:block">
				{open ? (
					<div className="mb-2 max-h-[calc(100vh-6rem)] w-96 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-lg border border-gray-a5 bg-gray-1 p-4 text-2 shadow-lg">
						<div className="flex items-start justify-between gap-2">
							<h2 className="font-semibold text-gray-12">{t("title")}</h2>
							<button type="button" onClick={() => setOpen(false)} aria-label={t("close")} className="text-gray-11 hover:text-gray-12">
								×
							</button>
						</div>

						{connected ? (
							<>
								<p className="mt-2 text-gray-11">
									{t("connectedBody")}{" "}
									{link.runningTool ? t("runningTool", { tool: link.runningTool }) : t("stepsRun", { count: link.callsDone })}
								</p>
								<button type="button" onClick={() => disconnectAgentBridge()} className="mt-3 rounded-md border border-gray-a6 px-3 py-1.5 text-gray-12 hover:bg-gray-a3">
									{t("disconnect")}
								</button>
							</>
						) : (
							<>
								<p className="mt-2 text-gray-11">
									{t("intro")}
								</p>
								{BRIDGE_PACKAGE ? (
									<>
										<p className="mt-3 font-medium text-gray-12">{t("step1")}</p>
										<p className="mt-1 text-1 text-gray-11">{tSteps("claudeDesktop")}</p>
										<pre className="mt-1 overflow-x-auto rounded-md bg-gray-a3 p-2 text-1 text-gray-12">{bridgeConfigJson(BRIDGE_PACKAGE, window.location.origin)}</pre>
										<p className="mt-1 text-1 text-gray-11">{tSteps("cursor")}</p>
										<p className="mt-1 text-1 text-gray-11">{tSteps("claudeCode")}</p>
										<pre className="mt-1 overflow-x-auto rounded-md bg-gray-a3 p-2 text-1 text-gray-12">{bridgeClaudeCodeCommand(BRIDGE_PACKAGE, window.location.origin)}</pre>
										<p className="mt-3 font-medium text-gray-12">{t("step2")}</p>
										<p className="mt-1 text-1 text-gray-11">{t("opensWithCode")}</p>
									</>
								) : null}
								<label className="mt-3 block text-gray-11" htmlFor={codeFieldId}>
									{t("orPaste")}
								</label>
								<div className="mt-1 flex gap-2">
									<input
										id={codeFieldId}
										value={pasted}
										onChange={(e) => setPasted(e.target.value)}
										onKeyDown={(e) => {
											if (e.key === "Enter") connectPasted();
										}}
										autoComplete="off"
										spellCheck={false}
										className="min-w-0 flex-1 rounded-md border border-gray-a6 bg-transparent px-2 py-1.5 text-gray-12"
									/>
									<button type="button" onClick={connectPasted} className="rounded-md bg-indigo-9 px-3 py-1.5 font-medium text-white hover:bg-indigo-10">
										{t("connect")}
									</button>
								</div>
								{pasteError ? <p className="mt-1 text-1 text-red-11">{pasteError}</p> : null}
								{link.status === "waiting-permission" ? (
									<p className="mt-2 text-gray-11">
										{slow
											? t("waitingBrowser")
											: t("connecting")}
									</p>
								) : null}
								{link.status === "ended" && link.message ? <p className="mt-2 text-gray-11">{link.message}</p> : null}
							</>
						)}

						<fieldset className="mt-4 space-y-2 border-t border-gray-a5 pt-3">
							<legend className="sr-only">{t("legend")}</legend>
							<label className="flex items-start gap-2 text-gray-11">
								<input
									type="checkbox"
									className="mt-0.5"
									checked={!link.settings.aiMayApprove}
									onChange={(e) => setAgentToolSettings({ aiMayApprove: !e.target.checked })}
								/>
								<span>{t("onlyIApprove")}</span>
							</label>
							<label className="flex items-start gap-2 text-gray-11">
								<input
									type="checkbox"
									className="mt-0.5"
									checked={link.settings.network}
									onChange={(e) => setAgentToolSettings({ network: e.target.checked })}
								/>
								<span>{t("network")}</span>
							</label>
							{canInBrowser ? (
								<label className="flex items-start gap-2 text-gray-11">
									<input type="checkbox" className="mt-0.5" checked={inBrowser} onChange={(e) => setInBrowser(e.target.checked)} />
									<span>
										{t("browserAi")}
										{inBrowser && inBrowserTools > 0 ? ` ${t("toolsOffered", { count: inBrowserTools })}` : ""}
									</span>
								</label>
							) : null}
						</fieldset>

						<p className="mt-3 border-t border-gray-a5 pt-3 text-1 text-gray-11">
							{t.rich("webNote", {
								signup: (chunks) => (
									<button
										type="button"
										className="underline hover:text-gray-12"
										onClick={() => requestSignup("cloud_compute", "cloud", t("signupDetail"), t("signupTitle"))}
									>
										{chunks}
									</button>
								),
							})}
						</p>
					</div>
				) : null}

				<button
					type="button"
					onClick={() => setOpen((v) => !v)}
					aria-expanded={open}
					className="flex max-w-[18rem] items-center gap-2 rounded-lg border border-gray-a5 bg-gray-1 px-3 py-2 text-2 text-gray-12 shadow-lg hover:bg-gray-2"
				>
					<span className={`size-2 shrink-0 rounded-full ${connected ? `bg-green-9 ${link.runningTool ? "animate-pulse" : ""}` : "bg-gray-8"}`} />
					<span className="truncate">{chip}</span>
				</button>
			</div>
		</>
	);
}

export default AgentConnect;
