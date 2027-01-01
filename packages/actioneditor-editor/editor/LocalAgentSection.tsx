"use client";

/**
 * LocalAgentSection — "An AI app on this computer", inside Settings → Connect AI apps.
 *
 * An AI client on the same computer (Claude Desktop, Claude Code, Cursor)
 * reaches this tab through a small program the person runs, with no key: for
 * a guest nothing goes through our servers, and a signed-in tab runs each call
 * as its own AI chat does. The line itself is lib/agent-bridge/local-link.ts;
 * this is its form. Shown to everyone when PUBLIC_AGENT_BRIDGE is on.
 *
 * Above it is the section of an AI in this same browser, which needs no program (PageAgent.tsx).
 *
 * In the desktop app the section is the app's own endpoint instead
 * (lib/agent-bridge/desktop-link.ts), whatever that variable says.
 */

import { Check, Copy, MonitorSmartphone } from "lucide-react";
import { useTranslations } from "use-intl";
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { agentBridgeEnabled } from "@/sites";
import { PageAgentSection } from "./PageAgent";
import {
	agentLinkState,
	connectAgentBridge,
	disconnectAgentBridge,
	PERMISSION_HINT_MS,
	setAgentToolSettings,
	subscribeAgentLink,
} from "@/lib/agent-bridge/local-link";
import { parsePairingCode } from "@/lib/agent-bridge/protocol";
import {
	desktopAgent,
	desktopAgentLinkState,
	newDesktopAgentAddress,
	setDesktopAgentEnabled,
	setDesktopAgentSettings,
	setDesktopAgentShared,
	startDesktopAgentLink,
	subscribeDesktopAgentLink,
} from "@/lib/agent-bridge/desktop-link";
import {
	appClaudeCodeCommand,
	appConfigJson,
	bridgeClaudeCodeCommand,
	bridgeConfigJson,
} from "@/lib/agent-bridge/setup-text";

/** The published name of the bridge program. */
const BRIDGE_PACKAGE = process.env.PUBLIC_AGENT_BRIDGE_PACKAGE ?? "";

/** A block of text to paste somewhere else, with a copy button. */
function CopyBlock({ text, label }: { text: string; label: string }) {
	const [copied, setCopied] = useState(false);
	const copy = () => {
		void navigator.clipboard
			?.writeText(text)
			.then(() => {
				setCopied(true);
				setTimeout(() => setCopied(false), 1500);
			})
			.catch(() => undefined);
	};
	return (
		<div className="mt-1 flex items-start gap-2">
			<pre className="min-w-0 flex-1 overflow-x-auto rounded-lg bg-background px-2.5 py-1.5 text-11px leading-snug text-text-primary">{text}</pre>
			<button
				type="button"
				onClick={copy}
				aria-label={label}
				className="p-1.5 rounded-lg border border-border text-text-muted hover:text-text-primary hover:bg-background-elevated"
			>
				{copied ? <Check size={12} /> : <Copy size={12} />}
			</button>
		</div>
	);
}

/** The published name of the bridge program, for the app as well: the bundled editor is built without the web's variable. */
const APP_BRIDGE_PACKAGE = BRIDGE_PACKAGE || "action-editor-mcp";

/**
 * In the desktop app the app itself is the MCP server (desktop/src/agent.ts):
 * a switch, the address, and a second switch that shares it with an AI on the
 * web through a Cloudflare quick tunnel.
 */
function DesktopAgentSection({ guest }: { guest: boolean }) {
	const link = useSyncExternalStore(subscribeDesktopAgentLink, desktopAgentLinkState, desktopAgentLinkState);
	useEffect(() => startDesktopAgentLink(), []);
	const status = link.status;
	const on = status?.enabled === true;
	const tunnel = status?.tunnel ?? { state: "off" as const };
	const sharing = tunnel.state === "on" || tunnel.state === "starting";
	// The setup steps are the English of lib/agent-bridge/setup-text.ts (APP_SETUP_STEPS), translated here.
	const t = useTranslations("apiKeys.localAgent");

	return (
		<section data-desktop-agent={on ? "on" : "off"} className="mx-5 mt-3 rounded-xl border border-border bg-background-elevated/40 p-4">
			<div className="flex items-center gap-2">
				<MonitorSmartphone size={14} className="text-primary" />
				<h3 className="text-1 font-bold text-text-primary">{t("desktop.title")}</h3>
				{on && status?.attached ? (
					<span className="text-10px font-semibold bg-primary/15 text-primary px-2 py-0.5 rounded-full">{t("desktop.ready")}</span>
				) : null}
			</div>
			<p className="mt-1.5 text-11px text-text-muted">
				{guest
					? t("desktop.introGuest")
					: t("desktop.introAccount")}
			</p>
			<label className="mt-3 flex items-start gap-2 text-11px text-text-secondary">
				<input type="checkbox" className="mt-0.5" checked={on} disabled={link.busy || !status} onChange={(e) => void setDesktopAgentEnabled(e.target.checked)} />
				<span>{t("desktop.enable")}</span>
			</label>

			{on && status?.url ? (
				<>
					{link.runningTool || link.callsDone > 0 ? (
						<p className="mt-2 text-11px text-text-secondary">
							{link.runningTool ? t("runningTool", { tool: link.runningTool }) : t("desktop.stepsRun", { count: link.callsDone })}
						</p>
					) : null}
					<p className="mt-3 text-11px font-semibold text-text-secondary">{t("desktop.addressTitle")}</p>
					<p className="mt-1 text-11px text-text-muted">{t("desktop.addressNote")}</p>
					<CopyBlock text={status.url} label={t("desktop.copyAddress")} />
					<p className="mt-1.5 text-11px text-text-muted">{t("setupSteps.app.claudeCode")}</p>
					<CopyBlock text={appClaudeCodeCommand(status.url)} label={t("copyCommand")} />
					<p className="mt-1.5 text-11px text-text-muted">{t("setupSteps.app.claudeDesktop")}</p>
					<CopyBlock text={appConfigJson(APP_BRIDGE_PACKAGE, status.url)} label={t("copyConfig")} />
					<button
						type="button"
						disabled={link.busy}
						onClick={() => void newDesktopAgentAddress()}
						className="mt-2 text-11px text-text-muted underline hover:text-text-primary disabled:opacity-50"
					>
						{t("desktop.newAddress")}
					</button>

					<div className="mt-3 border-t border-border pt-3">
						<label className="flex items-start gap-2 text-11px text-text-secondary">
							<input type="checkbox" className="mt-0.5" checked={sharing} disabled={link.busy} onChange={(e) => void setDesktopAgentShared(e.target.checked)} />
							<span>{t("desktop.share")}</span>
						</label>
						<p className="mt-1 text-11px text-text-muted">
							{t("desktop.shareNote")}
						</p>
						{tunnel.state === "starting" ? <p className="mt-2 text-11px text-text-secondary">{t("desktop.gettingAddress")}</p> : null}
						{tunnel.state === "error" ? <p className="mt-2 text-11px text-red-11">{tunnel.error}</p> : null}
						{status.publicUrl ? (
							<>
								<p className="mt-2 text-11px font-semibold text-text-secondary">{t("desktop.webAddressTitle")}</p>
								<CopyBlock text={status.publicUrl} label={t("desktop.copyPublicAddress")} />
								<p className="mt-1.5 text-11px text-text-muted">{t("desktop.newAddressDelay")}</p>
								<p className="mt-1.5 text-11px text-text-muted">{t("setupSteps.app.web")}</p>
							</>
						) : null}
					</div>
				</>
			) : null}

			<fieldset className="mt-3 space-y-1.5 border-t border-border pt-3">
				<legend className="sr-only">{t("desktop.legend")}</legend>
				<label className="flex items-start gap-2 text-11px text-text-muted">
					<input
						type="checkbox"
						className="mt-0.5"
						checked={!link.settings.aiMayApprove}
						onChange={(e) => setDesktopAgentSettings({ aiMayApprove: !e.target.checked })}
					/>
					<span>{t("desktop.onlyIApprove")}</span>
				</label>
				<label className="flex items-start gap-2 text-11px text-text-muted">
					<input type="checkbox" className="mt-0.5" checked={link.settings.network} onChange={(e) => setDesktopAgentSettings({ network: e.target.checked })} />
					<span>{t("desktop.network")}</span>
				</label>
			</fieldset>
		</section>
	);
}

/** Follows the app's switch from the moment the editor opens, so calls are taken with the panel closed. Nothing outside the app. */
export function DesktopAgentLink() {
	useEffect(() => startDesktopAgentLink(), []);
	return null;
}

export function LocalAgentSection({ guest }: { guest: boolean }) {
	// In the desktop app the app is the server; the browser's bridge program is not needed there.
	const [inApp, setInApp] = useState(false);
	useEffect(() => setInApp(desktopAgent() !== null), []);
	return inApp ? <DesktopAgentSection guest={guest} /> : <BrowserAgentSection guest={guest} />;
}

function BrowserAgentSection({ guest }: { guest: boolean }) {
	const link = useSyncExternalStore(subscribeAgentLink, agentLinkState, agentLinkState);
	const [pasted, setPasted] = useState("");
	const [pasteError, setPasteError] = useState<string | null>(null);
	const [slow, setSlow] = useState(false);
	const codeFieldId = useId();
	// The setup steps are the English of lib/agent-bridge/setup-text.ts (BRIDGE_SETUP_STEPS), translated here.
	const t = useTranslations("apiKeys.localAgent");

	// A connect that has not answered after a moment is most likely the
	// browser's own question, which this page cannot see.
	useEffect(() => {
		setSlow(false);
		if (link.status !== "waiting-permission") return;
		const timer = setTimeout(() => setSlow(true), PERMISSION_HINT_MS);
		return () => clearTimeout(timer);
	}, [link.status]);

	if (!agentBridgeEnabled()) return null;

	const connectPasted = () => {
		const code = parsePairingCode(pasted);
		if (!code) {
			setPasteError(t("browser.notPairingCode"));
			return;
		}
		setPasteError(null);
		setPasted("");
		void connectAgentBridge(code);
	};
	const connected = link.status === "connected";

	return (
		<>
		<PageAgentSection className="mx-5 mt-3 rounded-xl border border-border bg-background-elevated/40 p-4" />
		<section data-local-agent={link.status} className="mx-5 mt-3 rounded-xl border border-border bg-background-elevated/40 p-4">
			<div className="flex items-center gap-2">
				<MonitorSmartphone size={14} className="text-primary" />
				<h3 className="text-1 font-bold text-text-primary">{t("browser.title")}</h3>
				{connected ? (
					<span className="text-10px font-semibold bg-primary/15 text-primary px-2 py-0.5 rounded-full">{t("browser.connected")}</span>
				) : null}
			</div>
			<p className="mt-1.5 text-11px text-text-muted">
				{guest
					? t("browser.introGuest")
					: t("browser.introAccount")}
			</p>

			{connected ? (
				<div className="mt-3 flex items-center justify-between gap-3">
					<p className="text-11px text-text-secondary">
						{link.runningTool ? t("runningTool", { tool: link.runningTool }) : t("browser.stepsRun", { count: link.callsDone })}
					</p>
					<button
						type="button"
						onClick={() => disconnectAgentBridge()}
						className="px-3 py-1.5 text-11px font-semibold rounded-lg border border-border text-text-primary hover:bg-background-elevated"
					>
						{t("browser.disconnect")}
					</button>
				</div>
			) : (
				<>
					{BRIDGE_PACKAGE ? (
						<>
							<p className="mt-3 text-11px font-semibold text-text-secondary">{t("browser.step1")}</p>
							<p className="mt-1 text-11px text-text-muted">{t("setupSteps.bridge.claudeDesktop")}</p>
							<CopyBlock text={bridgeConfigJson(BRIDGE_PACKAGE, window.location.origin)} label={t("copyConfig")} />
							<p className="mt-1.5 text-11px text-text-muted">{t("setupSteps.bridge.cursor")}</p>
							<p className="mt-1.5 text-11px text-text-muted">{t("setupSteps.bridge.claudeCode")}</p>
							<CopyBlock text={bridgeClaudeCodeCommand(BRIDGE_PACKAGE, window.location.origin)} label={t("copyCommand")} />
							<p className="mt-3 text-11px font-semibold text-text-secondary">{t("browser.step2")}</p>
							<p className="mt-1 text-11px text-text-muted">
								{t("browser.sayConnect")}
							</p>
						</>
					) : null}
					<label className="mt-3 block text-11px text-text-secondary" htmlFor={codeFieldId}>
						{BRIDGE_PACKAGE ? t("browser.orPaste") : t("browser.paste")}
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
							className="min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 py-1.5 text-11px text-text-primary"
						/>
						<button
							type="button"
							onClick={connectPasted}
							className="px-3 py-1.5 text-11px font-semibold rounded-lg bg-primary text-primary-foreground hover:opacity-90"
						>
							{t("browser.connect")}
						</button>
					</div>
					{pasteError ? <p className="mt-1 text-11px text-red-11">{pasteError}</p> : null}
					{link.status === "waiting-permission" ? (
						<p className="mt-2 text-11px text-text-secondary">
							{slow
								? t("browser.waitingBrowser")
								: t("browser.connecting")}
						</p>
					) : null}
					{link.status === "ended" && link.message ? <p className="mt-2 text-11px text-text-secondary">{link.message}</p> : null}
				</>
			)}

			<fieldset className="mt-3 space-y-1.5 border-t border-border pt-3">
				<legend className="sr-only">{t("browser.legend")}</legend>
				<label className="flex items-start gap-2 text-11px text-text-muted">
					<input
						type="checkbox"
						className="mt-0.5"
						checked={!link.settings.aiMayApprove}
						onChange={(e) => setAgentToolSettings({ aiMayApprove: !e.target.checked })}
					/>
					<span>{t("onlyIApproveTab")}</span>
				</label>
				<label className="flex items-start gap-2 text-11px text-text-muted">
					<input
						type="checkbox"
						className="mt-0.5"
						checked={link.settings.network}
						onChange={(e) => setAgentToolSettings({ network: e.target.checked })}
					/>
					<span>{t("browser.network")}</span>
				</label>
			</fieldset>
		</section>
		</>
	);
}

export default LocalAgentSection;
