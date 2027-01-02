"use client";

/**
 * PageAgent — "An AI in this browser": Claude in Chrome and others like it, editing in this tab.
 *
 * The tools themselves are on the page under one name (lib/agent-bridge/page-tools.ts). This is what the person sees
 * of them: the question before the first step, what runs now, and a switch that ends it. The section also says in
 * plain sight how an AI uses the tools, and has a box for one that can type into the page and not run scripts.
 *
 * PageAgentAsk is mounted once in an editor: for a guest by the "Connect an AI agent" panel, which holds the section
 * (components/guest-editor/agent-connect.tsx), for an account by the toolbar, as PageAgent, with a panel of its own.
 * The section is in Settings → Connect AI apps too. All behind PUBLIC_AGENT_BRIDGE, as the other AI apps are.
 */

import { Check, Copy } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useTranslations } from "use-intl";
import { agentLinkState, subscribeAgentLink } from "@/lib/agent-bridge/local-link";
import {
	allowPageAgent,
	installPageTools,
	PAGE_TOOLS_NAME,
	pageAgentState,
	pageTools,
	refusePageAgent,
	runAfterAsking,
	showPageAgentPanel,
	stopPageAgent,
	subscribePageAgent,
	typedPageTools,
} from "@/lib/agent-bridge/page-tools";
import { registerWebMcpTools, webMcpSupported } from "@/lib/agent-bridge/web-mcp";
import { getEditorHost } from "@/packages/editor-host";

export const usePageAgent = () => useSyncExternalStore(subscribePageAgent, pageAgentState, pageAgentState);

/** By a click or a key: a script that runs the tools cannot allow itself to. */
function allowBy(e: { nativeEvent: Event }): void {
	if (e.nativeEvent.isTrusted) allowPageAgent();
}

const noTools = (err: unknown) => console.warn("[page-agent] no tools on this page:", err);

/** An effect's end for something that is there a moment after the effect ran. */
function whileMounted(started: Promise<() => void>): () => void {
	let gone = false;
	let stop: (() => void) | null = null;
	void started
		.then((end) => {
			if (gone) end();
			else stop = end;
		})
		.catch(noTools);
	return () => {
		gone = true;
		stop?.();
	};
}

/** Puts the tools on the page while the editor is open, and asks the person before the first step. */
export function PageAgentAsk() {
	const { status } = usePageAgent();
	const { network } = useSyncExternalStore(subscribeAgentLink, agentLinkState, agentLinkState).settings;

	useEffect(() => whileMounted(installPageTools()), []);
	// The browser's own list of a page's tools, where it has one. Registered again when what an AI may do changes.
	useEffect(() => {
		if (!webMcpSupported()) return;
		const mounted = new AbortController();
		registerWebMcpTools(() => ({ ...agentLinkState().settings, network }), mounted.signal, { runTool: runAfterAsking }).catch(noTools);
		return () => mounted.abort();
	}, [network]);

	return status === "asking" && typeof document !== "undefined" ? createPortal(<PageAgentQuestion />, document.body) : null;
}

const KEY_EVENTS = ["keydown", "keypress", "keyup"] as const;
/** What an open dialog of the editor takes for a click or a focus outside it, and closes on. */
const OUTSIDE_EVENTS = ["pointerdown", "mousedown", "touchstart", "focusin", "focusout"] as const;

/**
 * It comes when the AI calls, whatever the person is doing then. A native modal dialog sits in the browser's top layer,
 * so it is over the editor's own dialogs and can be pressed there (as lib/desktop/page-dialog.ts does); and what the
 * person was typing neither answers it nor reaches the editor, whose shortcuts listen on the document.
 */
function PageAgentQuestion() {
	const titleId = useId();
	const bodyId = useId();
	const box = useRef<HTMLDialogElement>(null);
	const t = useTranslations("apiKeys.pageAgent.ask");
	const tAsk = useTranslations("apiKeys.agentConnect.ask");

	useLayoutEffect(() => {
		const dialog = box.current;
		if (!dialog) return;
		const onKey = (e: KeyboardEvent) => {
			e.stopPropagation();
			if (e.type !== "keydown" || e.key !== "Escape") return;
			e.preventDefault();
			refusePageAgent();
		};
		const stay = (e: Event) => e.stopPropagation();
		for (const type of KEY_EVENTS) window.addEventListener(type, onKey, true);
		for (const type of OUTSIDE_EVENTS) dialog.addEventListener(type, stay);
		dialog.showModal();
		// On the question itself and not on a button: a key meant for the editor must not press one.
		dialog.focus();
		return () => {
			for (const type of KEY_EVENTS) window.removeEventListener(type, onKey, true);
			for (const type of OUTSIDE_EVENTS) dialog.removeEventListener(type, stay);
			// The browser puts the focus back where it was.
			dialog.close();
		};
	}, []);

	return (
		<dialog
			ref={box}
			aria-labelledby={titleId}
			aria-describedby={bodyId}
			tabIndex={-1}
			// Closed in another way than by a key, such as a phone's back gesture.
			onCancel={(e) => {
				e.preventDefault();
				refusePageAgent();
			}}
			// An open window of the editor turns pointers off for the whole page but itself.
			style={{ pointerEvents: "auto" }}
			className="m-auto w-[calc(100%-2rem)] max-w-md rounded-2xl bg-gray-1 p-6 text-left shadow-2xl ring-1 ring-black/10 outline-none backdrop:bg-black/50"
		>
			<h2 id={titleId} className="text-4 font-semibold text-gray-12">
				{t("title")}
			</h2>
			<div id={bodyId}>
				<p className="mt-2 text-2 text-gray-11">{getEditorHost().identity.promptForAccount ? t("bodyGuest") : t("bodyAccount")}</p>
				<p className="mt-2 text-1 text-gray-11">{t("onlyIf")}</p>
			</div>
			<div className="mt-5 flex justify-end gap-2">
				<button type="button" onClick={refusePageAgent} className="rounded-lg border border-gray-6 px-4 py-2 text-2 font-medium text-gray-12 hover:bg-gray-3">
					{tAsk("notNow")}
				</button>
				<button type="button" onClick={allowBy} className="rounded-lg bg-indigo-9 px-4 py-2 text-2 font-semibold text-white hover:bg-indigo-10">
					{tAsk("allow")}
				</button>
			</div>
		</dialog>
	);
}

/** What the person can do about it, and how an AI uses it. */
export function PageAgentSection({ className = "" }: { className?: string }) {
	const agent = usePageAgent();
	const on = agent.status === "on";
	const [copied, setCopied] = useState(false);
	const [typed, setTyped] = useState("");
	const [answer, setAnswer] = useState("");
	const [busy, setBusy] = useState(false);
	const boxId = useId();
	const t = useTranslations("apiKeys.pageAgent");
	const tPanel = useTranslations("apiKeys.agentConnect");
	const say = t("say", { call: `await ${PAGE_TOOLS_NAME}.help()` });

	const copy = () => {
		void navigator.clipboard
			?.writeText(say)
			.then(() => {
				setCopied(true);
				setTimeout(() => setCopied(false), 1500);
			})
			.catch(() => undefined);
	};
	const send = async () => {
		const tools = pageTools();
		if (!tools) return;
		setBusy(true);
		setAnswer(await typedPageTools(typed, tools).catch((err) => String(err)));
		setBusy(false);
	};

	const about = (
		<>
			<h3 className="text-2 font-semibold text-gray-12">{t("title")}</h3>
			<p className="mt-1 text-1 text-gray-11">{t("body")}</p>
		</>
	);
	// Settings is a page of its own too. There is nothing to edit there, and nothing to allow.
	if (!agent.here) {
		return (
			<section data-page-agent="none" className={className}>
				{about}
				<p className="mt-2 text-1 text-gray-12">{t("openFirst")}</p>
			</section>
		);
	}

	return (
		<section data-page-agent={agent.status} className={className}>
			{about}

			<label className="mt-2 flex items-start gap-2 text-1 text-gray-12">
				<input type="checkbox" className="mt-0.5" checked={on} onChange={(e) => (e.target.checked ? allowBy(e) : stopPageAgent())} />
				<span>{t("allowHere")}</span>
			</label>
			{agent.runningTool || agent.stepsDone > 0 ? (
				<p role="status" className="mt-1 text-1 text-gray-11">
					{agent.runningTool ? tPanel("runningTool", { tool: agent.runningTool }) : tPanel("stepsRun", { count: agent.stepsDone })}
					{agent.message ? ` ${agent.message}` : ""}
				</p>
			) : null}
			{agent.stoppedTool ? (
				<p role="status" className="mt-1 text-1 text-gray-11">
					{t("stopped", { tool: agent.stoppedTool })}
				</p>
			) : null}

			<p className="mt-3 text-1 font-medium text-gray-12">{t("tellIt")}</p>
			<div className="mt-1 flex items-start gap-2">
				<p className="min-w-0 flex-1 rounded-md bg-gray-a3 p-2 text-1 text-gray-12">{say}</p>
				<button type="button" onClick={copy} aria-label={t("copy")} title={t("copy")} className="rounded-md border border-gray-a6 p-1.5 text-gray-11 hover:bg-gray-a3 hover:text-gray-12">
					{copied ? <Check size={12} /> : <Copy size={12} />}
				</button>
			</div>

			<label htmlFor={boxId} className="mt-3 block text-1 text-gray-11">
				{t("typeHere", { example: "help" })}
			</label>
			<div className="mt-1 flex items-start gap-2">
				<textarea
					id={boxId}
					value={typed}
					onChange={(e) => setTyped(e.target.value)}
					rows={2}
					autoComplete="off"
					spellCheck={false}
					placeholder="help"
					className="min-w-0 flex-1 resize-y rounded-md border border-gray-a6 bg-transparent px-2 py-1.5 font-mono text-1 text-gray-12"
				/>
				<button type="button" onClick={() => void send()} disabled={busy} className="rounded-md border border-gray-a6 px-3 py-1.5 text-1 font-medium text-gray-12 hover:bg-gray-a3 disabled:opacity-50">
					{t("run")}
				</button>
			</div>
			{answer ? (
				<pre role="status" aria-label={t("answer")} className="mt-2 max-h-60 overflow-auto rounded-md bg-gray-a3 p-2 text-1 whitespace-pre-wrap text-gray-12">
					{answer}
				</pre>
			) : null}
		</section>
	);
}

/**
 * For an account, whose page has no "Connect an AI agent" button: the same place shows that an AI may edit here, and
 * opens the panel. Until then it is for the keyboard and for who reads the page by its controls.
 */
function PageAgentChip() {
	const agent = usePageAgent();
	const t = useTranslations("apiKeys.pageAgent");
	const tPanel = useTranslations("apiKeys.agentConnect");
	if (typeof document === "undefined") return null;
	const shown = agent.open || agent.status === "on";
	return createPortal(
		<div className={`fixed bottom-6 left-4 z-(--layer-bar) ${agent.open ? "" : "hidden min-[640px]:block"}`}>
			{agent.open ? (
				<div className="relative mb-2 max-h-[calc(100vh-6rem)] w-96 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-lg border border-gray-a5 bg-gray-1 p-4 shadow-lg">
					<button type="button" onClick={() => showPageAgentPanel(false)} aria-label={tPanel("close")} className="absolute top-3 right-4 text-2 text-gray-11 hover:text-gray-12">
						×
					</button>
					<PageAgentSection />
				</div>
			) : null}
			<button
				type="button"
				onClick={() => showPageAgentPanel(!agent.open)}
				aria-expanded={agent.open}
				className={`max-w-[18rem] items-center gap-2 rounded-lg border border-gray-a5 bg-gray-1 px-3 py-2 text-2 text-gray-12 shadow-lg hover:bg-gray-2 ${shown ? "flex" : "sr-only focus-visible:not-sr-only focus-visible:flex"}`}
			>
				<span className={`size-2 shrink-0 rounded-full ${agent.status === "on" ? `bg-green-9 ${agent.runningTool ? "animate-pulse" : ""}` : "bg-gray-8"}`} />
				<span className="truncate">{agent.runningTool ? tPanel("chipRunning", { tool: agent.runningTool }) : agent.status === "on" ? t("mayEdit") : t("chip")}</span>
			</button>
		</div>,
		document.body,
	);
}

/** All of it, for a signed-in editor. */
export function PageAgent() {
	return (
		<>
			<PageAgentAsk />
			<PageAgentChip />
		</>
	);
}
