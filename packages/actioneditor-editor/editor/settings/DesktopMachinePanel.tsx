import { useCallback, useEffect, useId, useState } from "react";
import { Check, Copy, Link2, Loader2, MonitorSmartphone, Unlink } from "lucide-react";
import { useTranslations } from "use-intl";
import { Button, Input, Label } from "@actioneditor/ui";
import { linkMachine, MachineLinkError } from "@/lib/node-link/browser-spaces";
import { PAIR_HASH_PREFIX } from "@/lib/node-link/protocol";

/**
 * The desktop app as a place where the person's browsers send work.
 *
 * - In the desktop app: the switch that lets it take jobs, the tunnel for other
 *   devices, one-time links to open in a browser, and the browsers linked so far.
 * - In a browser: the box to paste (or open) the app's link. The app then shows
 *   in "Your machines" and in each row of Where work runs.
 */

type TunnelState = { state: "off" } | { state: "starting" } | { state: "on"; url: string } | { state: "error"; error: string };

interface NodeStatus {
	enabled: boolean;
	nodeId: string | null;
	localUrl: string | null;
	tunnel: TunnelState;
	linked: Array<{ nodeId: string; name: string; addedAt: number }>;
	busy: boolean;
	error?: string;
}

interface DesktopNode {
	status: () => Promise<NodeStatus | null>;
	enable: (on: boolean) => Promise<NodeStatus | null>;
	tunnel: (on: boolean) => Promise<NodeStatus | null>;
	invites: () => Promise<{ local: string | null; remote: string | null } | null>;
	forget: (nodeId: string) => Promise<NodeStatus | null>;
	onStatus: (listener: (status: unknown) => void) => () => void;
}

function desktopNode(): DesktopNode | null {
	if (typeof window === "undefined") return null;
	return (window as unknown as { desktop?: { node?: DesktopNode } }).desktop?.node ?? null;
}

function CopyLink({ label, value }: { label: string; value: string }) {
	const t = useTranslations("ownCloud.desktopNode");
	const [copied, setCopied] = useState(false);
	return (
		<div className="space-y-1">
			<p className="text-11px text-text-muted">{label}</p>
			<div className="flex items-start gap-2">
				<code className="flex-1 min-w-0 break-all rounded bg-background-tertiary px-2 py-1 text-11px">{value}</code>
				<Button size="sm" variant="outline" onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true))}>
					{copied ? <Check className="w-3 h-3" aria-hidden="true" /> : <Copy className="w-3 h-3" aria-hidden="true" />}
					<span className="ml-1">{copied ? t("copied") : t("copy")}</span>
				</Button>
			</div>
		</div>
	);
}

/** In the desktop app: this app taking jobs. */
function ThisAppTakesJobs({ api }: { api: DesktopNode }) {
	const t = useTranslations("ownCloud.desktopNode");
	const [status, setStatus] = useState<NodeStatus | null>(null);
	const [invites, setInvites] = useState<{ local: string | null; remote: string | null } | null>(null);
	const [working, setWorking] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		void api.status().then(setStatus);
		return api.onStatus((s) => setStatus(s as NodeStatus));
	}, [api]);

	const toggle = async (on: boolean) => {
		setWorking(true);
		setError(null);
		const next = await api.enable(on).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }) as NodeStatus);
		if (next?.error) setError(next.error);
		if (next) setStatus(next);
		if (!on) setInvites(null);
		setWorking(false);
	};

	const tunnelOn = status?.tunnel.state === "on" || status?.tunnel.state === "starting";
	return (
		<div className="space-y-3 rounded-lg border border-border p-3" data-testid="desktop-node">
			<h4 className="text-xs font-semibold flex items-center gap-2">
				<MonitorSmartphone className="w-4 h-4" aria-hidden="true" /> {t("appTitle")}
			</h4>
			<p className="text-xs text-text-secondary">{t("appIntro")}</p>
			<label className="flex items-center gap-2 text-xs">
				<input type="checkbox" checked={status?.enabled === true} disabled={working} onChange={(e) => void toggle(e.target.checked)} />
				<span>{t("enable")}</span>
				{working ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> : null}
			</label>
			{error ? (
				<p className="text-11px text-error" role="alert">
					{error}
				</p>
			) : null}
			{status?.enabled ? (
				<>
					{status.busy ? <p className="text-11px text-text-secondary">{t("busy")}</p> : null}
					<label className="flex items-center gap-2 text-xs">
						<input type="checkbox" checked={tunnelOn} onChange={(e) => void api.tunnel(e.target.checked).then((s) => s && setStatus(s))} />
						<span>{t("otherDevices")}</span>
					</label>
					<p className="text-11px text-text-muted">{t("otherDevicesNote")}</p>
					{status.tunnel.state === "starting" ? <p className="text-11px text-text-secondary">{t("tunnelStarting")}</p> : null}
					{status.tunnel.state === "error" ? (
						<p className="text-11px text-error" role="alert">
							{status.tunnel.error}
						</p>
					) : null}
					<Button size="sm" variant="outline" onClick={() => void api.invites().then(setInvites)}>
						<Link2 className="w-3 h-3" aria-hidden="true" />
						<span className="ml-1">{t("makeLinks")}</span>
					</Button>
					{invites?.local ? <CopyLink label={t("linkThisComputer")} value={invites.local} /> : null}
					{invites?.remote ? <CopyLink label={t("linkOtherDevice")} value={invites.remote} /> : null}
					{invites ? <p className="text-11px text-text-muted">{t("linksNote")}</p> : null}
					{status.linked.length ? <h5 className="text-11px font-semibold">{t("linkedTitle")}</h5> : null}
					<ul className="space-y-1">
						{status.linked.map((b) => (
							<li key={b.nodeId} className="flex items-center gap-2 text-11px">
								<span className="flex-1 min-w-0 truncate">{b.name}</span>
								<Button size="sm" variant="ghost" onClick={() => void api.forget(b.nodeId).then((s) => s && setStatus(s))}>
									<Unlink className="w-3 h-3" aria-hidden="true" />
									<span className="ml-1">{t("forget")}</span>
								</Button>
							</li>
						))}
					</ul>
				</>
			) : null}
		</div>
	);
}

/** In a browser: link the desktop app from the link it shows. */
function LinkTheApp() {
	const t = useTranslations("ownCloud.desktopNode");
	const inputId = useId();
	const [text, setText] = useState("");
	const [working, setWorking] = useState(false);
	const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

	// Opened from the app's link: the invite rides in the address's fragment, which no server sees.
	useEffect(() => {
		if (typeof window !== "undefined" && window.location.hash.startsWith(`#${PAIR_HASH_PREFIX.replace(/^#/, "")}`)) setText(window.location.href);
	}, []);

	const link = useCallback(async () => {
		setWorking(true);
		setMessage(null);
		try {
			const linked = await linkMachine(text, navigator.userAgent.includes("Mobile") ? "phone browser" : "browser");
			setMessage({ ok: true, text: t("linked", { name: linked.name }) });
			setText("");
			if (window.location.hash.includes(PAIR_HASH_PREFIX.replace(/^#/, ""))) history.replaceState(null, "", window.location.pathname + window.location.search);
		} catch (err) {
			setMessage({ ok: false, text: err instanceof MachineLinkError ? err.message : err instanceof Error ? err.message : String(err) });
		} finally {
			setWorking(false);
		}
	}, [text, t]);

	return (
		<div className="space-y-2 rounded-lg border border-border p-3" data-testid="link-desktop-app">
			<h4 className="text-xs font-semibold flex items-center gap-2">
				<MonitorSmartphone className="w-4 h-4" aria-hidden="true" /> {t("linkTitle")}
			</h4>
			<p className="text-xs text-text-secondary">{t("linkIntro")}</p>
			<Label htmlFor={inputId} className="text-11px">
				{t("linkLabel")}
			</Label>
			<div className="flex gap-2">
				<Input id={inputId} value={text} onChange={(e) => setText(e.target.value)} placeholder="https://…/#pair=…" />
				<Button size="sm" disabled={!text.trim() || working} onClick={() => void link()}>
					{working ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> : null}
					<span className={working ? "ml-1" : ""}>{t("link")}</span>
				</Button>
			</div>
			{message ? (
				<p className={`text-11px ${message.ok ? "text-text-secondary" : "text-error"}`} role={message.ok ? "status" : "alert"}>
					{message.text}
				</p>
			) : null}
		</div>
	);
}

export function DesktopMachinePanel() {
	const [api, setApi] = useState<DesktopNode | null>(null);
	useEffect(() => setApi(desktopNode()), []);
	return api ? <ThisAppTakesJobs api={api} /> : <LinkTheApp />;
}
