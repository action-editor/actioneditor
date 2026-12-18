import React, { useCallback, useEffect, useId, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { AlertCircle, Ban, CheckCircle2, FolderOpen, Play, Plus, Puzzle, RefreshCw, Server, Store, Trash2 } from "lucide-react";
import { useTranslations } from "use-intl";
import {
	Button,
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	Input,
	Label,
	Switch,
} from "@actioneditor/ui";
import { type DesktopPluginDirectory, type DesktopPluginInfo, type DesktopPlugins, desktopBridge } from "@/lib/desktop/bridge";
import { browserPlugins } from "@/lib/desktop/browser-plugins";
import { isActionEditorSite } from "@/lib/desktop/plugin-link";
import { PLUGIN_API_VERSIONS, pluginDataRows } from "@/lib/desktop/plugin-manifest";
import { pluginPermissionText, pluginTargetText } from "@/lib/desktop/plugin-permission-text";
import { type PluginStatusTextKey, type PluginStatusValues, pluginStatusSentence } from "@/lib/desktop/plugin-status-text";
import { clearPluginOpenedNotice, getPluginOpenedNotice, subscribePluginOpened } from "../../services/plugins/opened";
import {
	getPluginStatus,
	type PluginRunState,
	type PluginRuntimeStatus,
	restartPlugin,
	runPluginCommand,
	subscribePluginStatus,
} from "../../services/plugins/status";
import { useSettingsStore } from "../../stores/settings-store";
import { PluginAiTools } from "./PluginAiTools";
import { PluginKeys } from "./PluginKeys";

/**
 * Settings → Plugins.
 *
 * The list, the switches and Remove are the app's (`plugins.*` on the desktop
 * bridge, desktop/src/plugins.ts); what a plugin is doing right now (state,
 * commands, log) is the broker's (services/plugins/status.ts). Switching a
 * plugin on shows the app's own native prompt, so nothing here words a
 * permission as a question: this tab only lists them and takes them back.
 *
 * The bridge has `plugins` only on the editor bundled into the desktop app.
 * In the app's online window and in a browser this is one line saying where
 * plugins live.
 *
 * A tool server is a row like a plugin's (it is one, with an address and no
 * code). "Add tool server…" asks for the address here and the app does the
 * rest; a key is never typed into this page, only into the app's own window
 * (./PluginKeys.tsx). Its state is the app's connection to it, which comes
 * with the list.
 *
 * Below "What it may do" each plugin that adds tools for the AI lists them,
 * with a switch each (./PluginAiTools.tsx), and each plugin that declares
 * keys lists them: saved or not, Enter or Change, Remove (./PluginKeys.tsx).
 */

/**
 * What this tab calls. `onChanged`, `openFolder` and `icon` came after the
 * first build with plugins, so an app from before them lacks them.
 */
export type PluginsBridge = Pick<DesktopPlugins, "list" | "add" | "addFolder" | "enable" | "revoke" | "remove"> &
	Partial<Pick<DesktopPlugins, "onChanged" | "openFolder" | "icon" | "addServer" | "directory" | "installFromDirectory">>;

/** The desktop app's menu item that opens the bundled editor. The native menu is in English in every language. */
const BUNDLED_EDITOR_MENU = "View → Editor on This Computer";

const SECTION_TITLE = "text-1 font-medium text-text-secondary";
const BADGE = "rounded border border-border px-1.5 py-0.5 text-1 text-text-secondary";

function errorText(error: unknown, fallback: string): string {
	const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
	return text.trim() || fallback;
}

/**
 * Puts a sentence the app or the broker said (in English, wherever it was
 * made) into the page's language when it is one of the app's own
 * (lib/desktop/plugin-status-text.ts); anything else is shown as it came.
 */
function useStatusSentence(): (sentence: string) => string {
	const t = useTranslations("plugins.statusText");
	return useCallback((sentence: string) => pluginStatusSentence(sentence, (key: PluginStatusTextKey, values: PluginStatusValues) => t(key, values)), [t]);
}

/** The state to show: the broker's when it has one, else what the app's list implies. */
function runStateOf(plugin: DesktopPluginInfo, status: PluginRuntimeStatus | null): PluginRunState {
	if (!plugin.enabled) return "off";
	// A tool server has no frame: its state is the app's connection to it.
	if (plugin.server) {
		if (plugin.server.state === "ready") return "running";
		if (plugin.server.state === "connecting") return "starting";
		return plugin.server.state === "off" ? "off" : "failed";
	}
	if (status) return status.state;
	// A tool server has no page to start.
	return plugin.hasPage ? "starting" : "running";
}

const STATE_DOT: Record<PluginRunState, string> = {
	off: "bg-text-muted",
	starting: "bg-warning",
	running: "bg-emerald-9",
	stopped: "bg-text-muted",
	failed: "bg-error",
};

export const PluginsPanel: React.FC<{
	/** For tests. Left out, the desktop app's own bridge is used; null is "not the bundled editor". */
	bridge?: PluginsBridge | null;
}> = ({ bridge: given }) => {
	const t = useTranslations("plugins");
	const [bridge] = useState<PluginsBridge | null>(() => (given !== undefined ? given : (browserPlugins() ?? desktopBridge()?.plugins ?? null)));

	if (!bridge) {
		return (
			<div className="space-y-2 pb-4">
				<h3 className="text-2 font-medium text-text-primary">{t("title")}</h3>
				<p className="text-2 text-text-secondary" data-plugins-elsewhere>
					{t("elsewhere", { menu: BUNDLED_EDITOR_MENU })}
				</p>
			</div>
		);
	}
	return <PluginsList bridge={bridge} />;
};

const PluginsList: React.FC<{ bridge: PluginsBridge }> = ({ bridge }) => {
	const t = useTranslations("plugins");
	const say = useStatusSentence();
	// A plugin file opened from outside the app or dropped on the window (services/plugins/opened.ts).
	const opened = useSyncExternalStore(subscribePluginOpened, getPluginOpenedNotice, () => null);
	const developer = useSettingsStore((s) => s.pluginDeveloperMode);
	const setDeveloper = useSettingsStore((s) => s.setPluginDeveloperMode);
	const developerSwitchId = useId();

	const [plugins, setPlugins] = useState<DesktopPluginInfo[] | null>(null);
	const [icons, setIcons] = useState<Record<string, string | null>>({});
	/** The action in flight ("add", "folder", or "<id>:<what>"): its buttons wait. */
	const [busy, setBusy] = useState<string | null>(null);
	const [listError, setListError] = useState<string | null>(null);
	const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
	const [removing, setRemoving] = useState<DesktopPluginInfo | null>(null);
	const [addingServer, setAddingServer] = useState(false);
	const [browsing, setBrowsing] = useState(false);
	/** The plugin just installed from Browse plugins, said above the list until Browse is opened again. */
	const [browseAdded, setBrowseAdded] = useState<string | null>(null);
	const alive = useRef(true);
	const iconsAsked = useRef(new Set<string>());

	// The broker's side: re-render when a state, a command list or a log changes.
	const [, statusChanged] = useReducer((n: number) => n + 1, 0);
	useEffect(() => subscribePluginStatus(statusChanged), []);

	const refresh = useCallback(async () => {
		try {
			const list = await bridge.list();
			if (alive.current) setPlugins(list);
		} catch (error) {
			if (alive.current) {
				setPlugins((had) => had ?? []);
				setListError(errorText(error, t("actionFailed")));
			}
		}
	}, [bridge, t]);

	// After Browse plugins installs one: say so above the list, then take focus to the new row's switch
	// (after the list is read again, so it lands after the dialog hands focus back to its button).
	const installedFromBrowse = useCallback(
		async (id: string, name: string) => {
			setBrowseAdded(name);
			await refresh();
			requestAnimationFrame(() => {
				const row = document.querySelector<HTMLElement>(`[data-plugin="${CSS.escape(id)}"]`);
				row?.scrollIntoView({ block: "nearest" });
				row?.querySelector<HTMLElement>("[role='switch']")?.focus();
			});
		},
		[refresh],
	);

	useEffect(() => {
		alive.current = true;
		void refresh();
		const stop = bridge.onChanged?.(() => void refresh());
		return () => {
			alive.current = false;
			stop?.();
		};
	}, [bridge, refresh]);

	// Icons come as data: addresses from the app; a new version may bring a new one.
	useEffect(() => {
		if (!bridge.icon || !plugins) return;
		for (const plugin of plugins) {
			const key = `${plugin.id}@${plugin.version}`;
			if (iconsAsked.current.has(key)) continue;
			iconsAsked.current.add(key);
			bridge
				.icon(plugin.id)
				.then((icon) => {
					if (alive.current) setIcons((had) => ({ ...had, [plugin.id]: icon?.startsWith("data:image/") ? icon : null }));
				})
				.catch(() => {});
		}
	}, [bridge, plugins]);

	const setRowError = useCallback((id: string, message: string | null) => {
		setRowErrors((had) => {
			const next = { ...had };
			if (message) next[id] = message;
			else delete next[id];
			return next;
		});
	}, []);

	/** Run one action on a plugin, show what went wrong beside it, and read the list again. */
	const act = useCallback(
		async (id: string, what: string, run: () => Promise<unknown>) => {
			setBusy(`${id}:${what}`);
			setRowError(id, null);
			try {
				const result = (await run()) as { ok?: boolean; error?: string; canceled?: boolean } | undefined;
				if (result && result.ok === false && !result.canceled) setRowError(id, say(errorText(result.error, t("actionFailed"))));
			} catch (error) {
				setRowError(id, say(errorText(error, t("actionFailed"))));
			}
			await refresh();
			if (alive.current) setBusy(null);
		},
		[refresh, say, setRowError, t],
	);

	/** Add from a file or a folder: the app opens its own dialog. */
	const add = useCallback(
		async (what: "add" | "folder") => {
			setBusy(what);
			setListError(null);
			clearPluginOpenedNotice();
			try {
				const result = await (what === "add" ? bridge.add() : bridge.addFolder());
				if (!result.ok && !result.canceled) setListError(say(errorText(result.error, t("actionFailed"))));
			} catch (error) {
				setListError(say(errorText(error, t("actionFailed"))));
			}
			await refresh();
			if (alive.current) setBusy(null);
		},
		[bridge, refresh, say, t],
	);

	const openFolder = useCallback(async () => {
		setListError(null);
		try {
			const result = await bridge.openFolder?.();
			if (result && !result.ok) setListError(errorText(result.error, t("actionFailed")));
		} catch (error) {
			setListError(errorText(error, t("actionFailed")));
		}
	}, [bridge, t]);

	const confirmRemove = useCallback(async () => {
		const plugin = removing;
		if (!plugin) return;
		setRemoving(null);
		await act(plugin.id, "remove", () => bridge.remove(plugin.id));
	}, [act, bridge, removing]);

	return (
		<div className="space-y-6 pb-4" data-plugins-panel>
			<div className="space-y-3">
				{/* Long button labels (Portuguese, Italian) move the buttons under the text rather than squeeze it. */}
				<div className="flex flex-wrap items-start justify-between gap-3">
					<div className="min-w-72 flex-1">
						<h3 className="text-2 font-medium text-text-primary">{t("title")}</h3>
						<p className="text-1 text-text-muted mt-0.5">{t("intro")}</p>
					</div>
					<div className="flex flex-wrap justify-end gap-2">
						{bridge.directory && bridge.installFromDirectory ? (
							<Button variant="outline" size="sm" onClick={() => {
								setBrowseAdded(null);
								setBrowsing(true);
							}} data-plugins-browse>
								<Store aria-hidden="true" />
								{t("directory.browse")}
							</Button>
						) : null}
						{bridge.addServer ? (
							<Button variant="outline" size="sm" onClick={() => setAddingServer(true)} data-plugins-add-server>
								<Server aria-hidden="true" />
								{t("addServer")}
							</Button>
						) : null}
						<Button size="sm" disabled={busy === "add"} onClick={() => void add("add")}>
							<Plus aria-hidden="true" />
							{t("addPlugin")}
						</Button>
					</div>
				</div>
				{listError ? (
					<p role="alert" className="flex items-start gap-1.5 text-1 text-error" data-plugins-error>
						<AlertCircle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
						{listError}
					</p>
				) : null}
				{browseAdded ? (
					<p role="status" className="flex items-start gap-1.5 text-1 text-text-primary" data-plugins-browse-added>
						<CheckCircle2 size={14} className="mt-0.5 shrink-0 text-emerald-9" aria-hidden="true" />
						{t("opened.added", { name: browseAdded })}
					</p>
				) : null}
				{opened?.ok ? (
					<p role="status" className="flex items-start gap-1.5 text-1 text-text-primary" data-plugins-opened="added">
						<CheckCircle2 size={14} className="mt-0.5 shrink-0 text-emerald-9" aria-hidden="true" />
						{t("opened.added", { name: opened.name })}
					</p>
				) : opened ? (
					<p role="alert" className="flex items-start gap-1.5 text-1 text-error break-words" data-plugins-opened="failed">
						<AlertCircle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
						{opened.file}: {say(errorText(opened.error, t("actionFailed")))}
					</p>
				) : null}
			</div>

			{plugins === null ? (
				<p className="text-1 text-text-muted" role="status">
					{t("loading")}
				</p>
			) : plugins.length === 0 ? (
				<p className="text-2 text-text-secondary">{t("empty")}</p>
			) : (
				<ul className="space-y-3">
					{plugins.map((plugin) => (
						<PluginRow
							key={plugin.id}
							plugin={plugin}
							status={getPluginStatus(plugin.id)}
							icon={icons[plugin.id] ?? null}
							developer={developer}
							busy={busy?.startsWith(`${plugin.id}:`) ? busy.slice(plugin.id.length + 1) : null}
							error={rowErrors[plugin.id] ?? null}
							onEnable={(on) => void act(plugin.id, "enable", () => bridge.enable(plugin.id, on))}
							onRevoke={(permission) => void act(plugin.id, `revoke:${permission}`, () => bridge.revoke(plugin.id, permission))}
							onReload={() => void act(plugin.id, "reload", () => restartPlugin(plugin.id))}
							onRun={(commandId) => void act(plugin.id, `run:${commandId}`, () => runPluginCommand(plugin.id, commandId))}
							onRemove={() => setRemoving(plugin)}
						/>
					))}
				</ul>
			)}

			<div className="h-px bg-border" />

			<div className="space-y-3">
				<div className="flex items-center justify-between gap-3">
					<div>
						<Label htmlFor={developerSwitchId} className="text-2 text-text-secondary">
							{t("developer.title")}
						</Label>
						<p className="text-1 text-text-muted mt-0.5">{t("developer.hint")}</p>
					</div>
					<Switch id={developerSwitchId} checked={developer} onCheckedChange={setDeveloper} />
				</div>
				{developer ? (
					<div className="flex flex-wrap items-center gap-2" data-plugins-developer>
						<Button variant="outline" size="sm" disabled={busy === "folder"} onClick={() => void add("folder")}>
							<Plus aria-hidden="true" />
							{t("developer.loadFolder")}
						</Button>
						{bridge.openFolder ? (
							<Button variant="outline" size="sm" onClick={() => void openFolder()}>
								<FolderOpen aria-hidden="true" />
								{t("developer.openFolder")}
							</Button>
						) : null}
						<span className="text-1 text-text-muted">{t("developer.apiVersion", { version: PLUGIN_API_VERSIONS.join(", ") })}</span>
					</div>
				) : null}
			</div>

			{bridge.directory && bridge.installFromDirectory ? (
				<BrowseDialog
					open={browsing}
					onClose={() => setBrowsing(false)}
					read={bridge.directory}
					install={bridge.installFromDirectory}
					onInstalled={(id, name) => void installedFromBrowse(id, name)}
				/>
			) : null}

			{bridge.addServer ? (
				<AddServerDialog
					open={addingServer}
					onClose={() => setAddingServer(false)}
					add={bridge.addServer}
					onAdded={() => {
						setAddingServer(false);
						void refresh();
					}}
				/>
			) : null}

			<Dialog open={removing !== null} onOpenChange={(open) => !open && setRemoving(null)}>
				<DialogContent className="sm:max-w-md bg-background">
					<DialogHeader>
						<DialogTitle>{t("removeDialog.title", { name: removing?.name ?? "" })}</DialogTitle>
						<DialogDescription>
							{removing?.source === "folder" ? t("removeDialog.bodyFolder") : removing?.server ? t("removeDialog.bodyServer") : t("removeDialog.body")}
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button variant="outline" size="sm" onClick={() => setRemoving(null)}>
							{t("removeDialog.cancel")}
						</Button>
						{/* Not the destructive variant: its red under white text is below 4.5:1 in both themes. */}
						<Button size="sm" onClick={() => void confirmRemove()} data-plugins-remove-confirm>
							{t("removeDialog.confirm")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
};

const PluginRow: React.FC<{
	plugin: DesktopPluginInfo;
	status: PluginRuntimeStatus | null;
	icon: string | null;
	developer: boolean;
	/** What is in flight for this plugin: "enable", "reload", "remove", "revoke:<permission>", "run:<command>". */
	busy: string | null;
	error: string | null;
	onEnable: (on: boolean) => void;
	onRevoke: (permission: string) => void;
	onReload: () => void;
	onRun: (commandId: string) => void;
	onRemove: () => void;
}> = ({ plugin, status, icon, developer, busy, error, onEnable, onRevoke, onReload, onRun, onRemove }) => {
	const t = useTranslations("plugins");
	const tPermission = useTranslations("plugins.permissions");
	const tTarget = useTranslations("plugins.targets");
	const say = useStatusSentence();
	const titleId = useId();
	const blockedId = useId();

	const state = runStateOf(plugin, status);
	const server = plugin.server ?? null;
	const blocked = plugin.blocked ?? null;
	// A blocked entry says so in its own words below; the sentence the block left as its last error would say it twice.
	const lastError = blocked ? null : ((plugin.enabled ? server?.error : null) ?? status?.lastError ?? plugin.lastError);

	// What it adds: commands the running plugin registered can be run; the rest is what its manifest declares.
	const runnable = state === "running" ? (status?.commands ?? []) : [];
	const declared = (plugin.contributes.commands ?? []).filter((command) => !runnable.some((live) => live.id === command.id));
	const exportRows = plugin.contributes.exportDestinations ?? [];
	const toolServers = plugin.contributes.mcpServers ?? [];
	const panel = plugin.contributes.panel;
	const clipKinds = plugin.contributes.clipKinds ?? [];
	// What it hides or replaces (the `ui.builtins` permission): named plainly by part id, on or off.
	const hides = plugin.contributes.hides ?? [];
	const replaces = panel?.replaces ?? null;
	// What it adds as data (the `editor.presets` permission): a count for each kind, the names inside it.
	const data = pluginDataRows(plugin.contributes);
	// The AI models it answers (the `ai.backend` permission): each backend's label, with its models' names.
	const llmBackends = plugin.contributes.llmBackends ?? [];
	const addsNothing =
		runnable.length + declared.length + exportRows.length + toolServers.length + clipKinds.length + hides.length + data.length + llmBackends.length === 0 && !panel;

	const targets = plugin.permissions.flatMap((permission) => {
		const text = pluginTargetText(permission);
		return text ? [{ permission, text }] : [];
	});

	return (
		<li
			className="rounded-md border border-border bg-background-secondary p-3 space-y-3"
			aria-labelledby={titleId}
			data-plugin={plugin.id}
			data-plugin-state={state}
		>
			<div className="flex items-start gap-3">
				<div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-background-tertiary text-text-secondary">
					{icon ? (
						// biome-ignore lint/performance/noImgElement: a data: address handed over by the desktop app, not a file the server can resize
						<img src={icon} alt="" className="h-full w-full object-contain" />
					) : server ? (
						<Server size={18} aria-hidden="true" />
					) : (
						<Puzzle size={18} aria-hidden="true" />
					)}
				</div>
				<div className="min-w-0 flex-1">
					<div className="flex flex-wrap items-center gap-2">
						<h4 id={titleId} className="text-2 font-medium text-text-primary break-words">
							{plugin.name}
						</h4>
						{plugin.source === "folder" ? <span className={BADGE}>{t("developerBadge")}</span> : null}
						{server ? <span className={BADGE}>{t("serverBadge")}</span> : null}
						{blocked ? (
							<span className="rounded border border-error px-1.5 py-0.5 text-1 text-error" data-plugin-blocked-badge>
								{t(blocked.notAllowed ? "blocked.notAllowedBadge" : "blocked.badge")}
							</span>
						) : null}
					</div>
					{/* An entry the app wrote from an address has no author and no version worth showing. */}
					{plugin.source === "tool-server" ? (
						<p className="text-1 text-text-muted mt-0.5 break-all" data-plugin-server-address>
							{toolServers[0]?.url ?? ""}
						</p>
					) : (
						<p className="text-1 text-text-muted mt-0.5 break-words">
							{t("byAuthor", { author: plugin.author })} · {t("version", { version: plugin.version })}
						</p>
					)}
					{plugin.origin ? (
						<p className="text-1 text-text-muted mt-0.5 break-all" data-plugin-origin>
							{plugin.origin.site ? t("directory.fromDirectory", { site: hostOf(plugin.origin.site) }) : t("directory.fromLink", { url: plugin.origin.url })}
						</p>
					) : null}
					{plugin.description ? <p className="text-1 text-text-secondary mt-1 break-words">{plugin.description}</p> : null}
					<p className="mt-1 flex items-center gap-1.5 text-1 text-text-secondary" data-plugin-status>
						<span className={`h-2 w-2 shrink-0 rounded-full ${STATE_DOT[state]}`} aria-hidden="true" />
						<span>
							{t("statusLabel")}: {server && plugin.enabled ? t(`serverStatus.${server.state === "needs-key" ? "needsKey" : server.state}`) : t(`status.${state}`)}
						</span>
					</p>
				</div>
				{/* The switch says On or Off beside it, and its off track is the muted text colour: the shared
				    switch's off track (gray-6) on this card (gray-3) could hardly be seen. The word is for the
				    eye; a screen reader already hears the switch's state. */}
				<div className="flex shrink-0 items-center gap-2" data-plugin-switch>
					<span className="text-1 font-medium text-text-secondary" aria-hidden="true">
						{plugin.enabled ? t("switchState.on") : t("switchState.off")}
					</span>
					<Switch
						checked={plugin.enabled}
						// On the block list: the app refuses to switch it on, so the switch does not offer to.
						disabled={busy === "enable" || (blocked !== null && !plugin.enabled)}
						onCheckedChange={onEnable}
						aria-label={t("switchLabel", { name: plugin.name })}
						aria-describedby={blocked ? blockedId : undefined}
						className="data-[state=unchecked]:bg-text-muted"
					/>
				</div>
			</div>

			{blocked ? (
				<div id={blockedId} className="flex items-start gap-1.5 text-1 text-error break-words" data-plugin-blocked>
					<Ban size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
					<div>
						<p>
							{blocked.notAllowed && blocked.site
								? t("blocked.notAllowed", { site: blocked.site })
								: blocked.site
								? t("blocked.pluginBySite", { site: blocked.site })
								: t(server || plugin.source === "tool-server" ? "blocked.server" : "blocked.plugin")}
						</p>
						{blocked.reason ? <p data-plugin-blocked-reason>{t("blocked.reason", { reason: blocked.reason })}</p> : null}
						<p className="text-text-secondary">{t("blocked.remove")}</p>
					</div>
				</div>
			) : null}

			{lastError ? (
				<p className="flex items-start gap-1.5 text-1 text-error break-words" data-plugin-last-error>
					<AlertCircle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
					{t("lastError", { error: say(lastError) })}
				</p>
			) : null}
			{error ? (
				<p role="alert" className="flex items-start gap-1.5 text-1 text-error break-words" data-plugin-error>
					<AlertCircle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
					{error}
				</p>
			) : null}

			<div className="space-y-1.5">
				<h5 className={SECTION_TITLE}>{t("adds.title")}</h5>
				{addsNothing ? (
					<p className="text-1 text-text-muted">{t("adds.nothing")}</p>
				) : (
					<ul className="space-y-1.5">
						{runnable.map((command) => (
							<li key={`live:${command.id}`} className="flex items-center justify-between gap-2">
								<span className="text-1 text-text-primary break-words">{t("adds.command", { label: command.label })}</span>
								<Button
									variant="outline"
									size="sm"
									className="h-7 shrink-0 px-2 text-1"
									disabled={busy === `run:${command.id}`}
									onClick={() => onRun(command.id)}
									aria-label={t("adds.runLabel", { command: command.label })}
								>
									<Play aria-hidden="true" />
									{t("adds.run")}
								</Button>
							</li>
						))}
						{declared.map((command) => (
							<li key={`declared:${command.id}`} className="text-1 text-text-primary break-words">
								{t("adds.command", { label: command.label })}
							</li>
						))}
						{panel ? <li className="text-1 text-text-primary break-words">{t("adds.panel", { label: panel.label })}</li> : null}
						{exportRows.map((row) => (
							<li key={`export:${row.id}`} className="text-1 text-text-primary break-words">
								{t("adds.exportDestination", { label: row.label })}
							</li>
						))}
						{clipKinds.map((kind) => (
							<li key={`clip-kind:${kind.id}`} className="text-1 text-text-primary break-words">
								{t("adds.clipKind", { label: kind.label })}
							</li>
						))}
						{llmBackends.map((backend) => (
							<li key={`llm-backend:${backend.name}`} className="text-1 text-text-primary break-words" data-plugin-adds="llmBackends">
								{t("adds.llmBackend", { label: `${backend.label} (${backend.models.map((model) => model.label).join(", ")})` })}
							</li>
						))}
						{toolServers.map((server) => (
							<li key={`server:${server.url}`} className="text-1 text-text-primary break-all">
								{t("adds.toolServer", { url: server.url })}
							</li>
						))}
						{data.map((row) => (
							<li key={`data:${row.kind}`} className="text-1 text-text-primary break-words" data-plugin-adds={row.kind}>
								<details>
									<summary className="cursor-pointer">{t(`adds.${row.kind}`, { count: String(row.names.length) })}</summary>
									<ul className="mt-1 ml-4 list-disc space-y-0.5 text-text-muted">
										{row.names.map((name, index) => (
											// biome-ignore lint/suspicious/noArrayIndexKey: a plugin may give two entries one label
											<li key={`${row.kind}:${index}`}>{name}</li>
										))}
									</ul>
								</details>
							</li>
						))}
						{hides.length > 0 ? (
							<li className="text-1 text-text-primary break-words" data-plugin-hides={hides.join(" ")}>
								{t("adds.hides", { parts: hides.join(", ") })}
							</li>
						) : null}
						{replaces ? (
							<li className="text-1 text-text-primary break-words" data-plugin-replaces={replaces}>
								{t("adds.replaces", { part: replaces })}
							</li>
						) : null}
					</ul>
				)}
				{/* Only for a plugin that is off: one that failed or stopped is on, and switching it on is not what it needs. */}
				{declared.length > 0 && state === "off" ? <p className="text-1 text-text-muted">{t("adds.whenOn")}</p> : null}
				{data.length > 0 ? <p className="text-1 text-text-muted">{t("adds.dataWhenOn")}</p> : null}
			</div>

			<div className="space-y-1.5">
				<h5 className={SECTION_TITLE}>{t("permissionsTitle")}</h5>
				{plugin.permissions.length === 0 ? (
					<p className="text-1 text-text-muted">{t("permissionsNone")}</p>
				) : (
					<ul className="space-y-1.5">
						{plugin.permissions.map((permission) => {
							const text = pluginPermissionText(permission);
							const sentence = tPermission(text.key, text.values);
							const granted = plugin.grants.includes(permission);
							return (
								<li key={permission} className="flex items-center justify-between gap-2" data-plugin-permission={permission}>
									<span className="text-1 text-text-primary break-words">{sentence}</span>
									{granted ? (
										<Button
											variant="outline"
											size="sm"
											className="h-7 shrink-0 px-2 text-1"
											disabled={busy === `revoke:${permission}`}
											onClick={() => onRevoke(permission)}
											aria-label={t("revokeLabel", { permission: sentence })}
										>
											{t("revoke")}
										</Button>
									) : plugin.enabled ? (
										<span className={`${BADGE} shrink-0`}>{t("notAllowed")}</span>
									) : null}
								</li>
							);
						})}
					</ul>
				)}
				{plugin.permissions.length > 0 && !plugin.enabled ? <p className="text-1 text-text-muted">{t("permissionsWhenOn")}</p> : null}
			</div>

			<div className="space-y-1.5">
				<h5 className={SECTION_TITLE}>{t("hostsTitle")}</h5>
				{targets.length === 0 ? (
					<p className="text-1 text-text-muted">
						{plugin.browserNetwork === "webrtc-open"
							? t("hostsNoneBrowserOpen")
							: plugin.browserNetwork === "webrtc-removed"
								? t("hostsNoneBrowserRemoved")
								: t("hostsNone")}
					</p>
				) : (
					<ul className="space-y-1">
						{targets.map(({ permission, text }) => (
							<li key={permission} className="text-1 text-text-primary break-all">
								{tTarget(text.key, text.values)}
							</li>
						))}
					</ul>
				)}
			</div>

			<PluginAiTools plugin={plugin} state={state} />

			<PluginKeys plugin={plugin} />

			{developer ? <PluginLog name={plugin.name} status={status} /> : null}

			<div className="flex flex-wrap justify-end gap-2">
				<Button
					variant="outline"
					size="sm"
					disabled={busy === "reload" || !plugin.enabled}
					onClick={onReload}
					aria-label={t("reloadLabel", { name: plugin.name })}
				>
					<RefreshCw aria-hidden="true" />
					{t("reload")}
				</Button>
				<Button
					variant="outline"
					size="sm"
					disabled={busy === "remove"}
					onClick={onRemove}
					aria-label={t("removeLabel", { name: plugin.name })}
				>
					<Trash2 aria-hidden="true" />
					{t("remove")}
				</Button>
			</div>
		</li>
	);
};

/**
 * "Add tool server…": the address, a name and whether it needs a key. The
 * app checks the address and says why when it will not have it. A key is not
 * asked for here: it is typed into the app's own window once the server is on.
 */
const AddServerDialog: React.FC<{
	open: boolean;
	onClose: () => void;
	onAdded: () => void;
	add: NonNullable<DesktopPlugins["addServer"]>;
}> = ({ open, onClose, onAdded, add }) => {
	const t = useTranslations("plugins");
	const addressId = useId();
	const nameId = useId();
	const keyId = useId();
	const hintId = useId();
	const errorId = useId();
	const [address, setAddress] = useState("");
	const [name, setName] = useState("");
	const [needsKey, setNeedsKey] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [working, setWorking] = useState(false);

	// Each opening starts empty.
	useEffect(() => {
		if (!open) return;
		setAddress("");
		setName("");
		setNeedsKey(false);
		setError(null);
		setWorking(false);
	}, [open]);

	const submit = async (event: React.FormEvent) => {
		event.preventDefault();
		if (working) return;
		setWorking(true);
		setError(null);
		try {
			const result = await add({ address, ...(name.trim() ? { name } : {}), needsKey });
			if (result.ok) {
				onAdded();
				return;
			}
			setError(errorText(result.error, t("actionFailed")));
		} catch (err) {
			setError(errorText(err, t("actionFailed")));
		}
		setWorking(false);
	};

	return (
		<Dialog open={open} onOpenChange={(next) => !next && onClose()}>
			<DialogContent className="sm:max-w-md bg-background" data-plugins-server-dialog>
				<form onSubmit={(event) => void submit(event)} className="space-y-4">
					<DialogHeader>
						<DialogTitle>{t("serverDialog.title")}</DialogTitle>
						<DialogDescription>{t("serverDialog.body")}</DialogDescription>
					</DialogHeader>
					<div className="space-y-1.5">
						<Label htmlFor={addressId} className="text-2 text-text-secondary">
							{t("serverDialog.address")}
						</Label>
						<Input
							id={addressId}
							name="address"
							value={address}
							onChange={(event) => setAddress(event.target.value)}
							placeholder="https://mcp.example.com/mcp"
							autoComplete="off"
							autoCapitalize="off"
							spellCheck={false}
							required
							aria-describedby={error ? `${hintId} ${errorId}` : hintId}
							aria-invalid={error ? true : undefined}
						/>
						<p id={hintId} className="text-1 text-text-muted">
							{t("serverDialog.addressHint")}
						</p>
					</div>
					<div className="space-y-1.5">
						<Label htmlFor={nameId} className="text-2 text-text-secondary">
							{t("serverDialog.name")}
						</Label>
						<Input id={nameId} name="name" value={name} onChange={(event) => setName(event.target.value)} maxLength={80} autoComplete="off" />
					</div>
					<div className="flex items-start justify-between gap-3">
						<div>
							<Label htmlFor={keyId} className="text-2 text-text-secondary">
								{t("serverDialog.needsKey")}
							</Label>
							<p className="text-1 text-text-muted mt-0.5">{t("serverDialog.needsKeyHint")}</p>
						</div>
						<Switch id={keyId} className="mt-0.5 shrink-0" checked={needsKey} onCheckedChange={setNeedsKey} />
					</div>
					{error ? (
						<p id={errorId} role="alert" className="flex items-start gap-1.5 text-1 text-error break-words" data-plugins-server-error>
							<AlertCircle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
							{error}
						</p>
					) : null}
					<DialogFooter>
						<Button type="button" variant="outline" size="sm" onClick={onClose}>
							{t("serverDialog.cancel")}
						</Button>
						<Button type="submit" size="sm" disabled={working || !address.trim()} data-plugins-server-add>
							{t("serverDialog.add")}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
};

function hostOf(origin: string): string {
	try {
		return new URL(origin).host;
	} catch {
		return origin;
	}
}

/**
 * Browse plugins: Action Editor's plugin directory, read by the app
 * (desktop/src/plugins.ts). Install names the entry by its id; the app reads
 * the directory again, downloads the file, checks its sha256 and adds it
 * switched off, so the prompt still comes when it is switched on.
 */
const BrowseDialog: React.FC<{
	open: boolean;
	onClose: () => void;
	/** Called after an install, before the dialog closes: the panel says what was added and takes the eye to its switch. */
	onInstalled: (id: string, name: string) => void;
	read: NonNullable<DesktopPlugins["directory"]>;
	install: NonNullable<DesktopPlugins["installFromDirectory"]>;
}> = ({ open, onClose, onInstalled, read, install }) => {
	const t = useTranslations("plugins");
	const tPermission = useTranslations("plugins.permissions");
	const say = useStatusSentence();
	const [directory, setDirectory] = useState<DesktopPluginDirectory | null>(null);
	const [working, setWorking] = useState<string | null>(null);
	const [errors, setErrors] = useState<Record<string, string>>({});

	const load = useCallback(async () => {
		setDirectory(null);
		try {
			setDirectory(await read());
		} catch {
			setDirectory({ ok: false, error: "directory" });
		}
	}, [read]);

	useEffect(() => {
		if (!open) return;
		setErrors({});
		void load();
	}, [open, load]);

	const installOne = async (id: string, name: string) => {
		setWorking(id);
		setErrors((prev) => ({ ...prev, [id]: "" }));
		try {
			const result = await install(id);
			if (result.ok) {
				// Close, so the new row and its switch are in view, not under this dialog.
				setWorking(null);
				onInstalled(id, name);
				onClose();
				return;
			}
			setErrors((prev) => ({ ...prev, [id]: result.error === "directory" ? t("directory.failed") : say(errorText(result.error, t("actionFailed"))) }));
		} catch (err) {
			setErrors((prev) => ({ ...prev, [id]: errorText(err, t("actionFailed")) }));
		}
		setWorking(null);
	};

	const permissionWords = (permission: string) => {
		const text = pluginPermissionText(permission);
		return tPermission(text.key, text.values);
	};

	return (
		<Dialog open={open} onOpenChange={(next) => !next && onClose()}>
			<DialogContent className="sm:max-w-lg bg-background max-h-[85vh] overflow-y-auto" data-plugins-browse-dialog>
				<DialogHeader>
					<DialogTitle>{directory?.ok ? t("directory.title", { site: directory.site.name }) : t("directory.browse")}</DialogTitle>
					<DialogDescription>
						{directory?.ok && !isActionEditorSite(directory.site.origin) ? t("directory.introSite", { site: directory.site.name }) : t("directory.intro")}
					</DialogDescription>
				</DialogHeader>
				{directory === null ? (
					<p className="text-1 text-text-muted" role="status">
						{t("directory.loading")}
					</p>
				) : !directory.ok ? (
					<p role="alert" className="flex items-start gap-1.5 text-1 text-error" data-plugins-browse-error>
						<AlertCircle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
						{directory.error === "directory" ? t("directory.failed") : say(directory.error)}
					</p>
				) : directory.plugins.length === 0 ? (
					<p className="text-2 text-text-secondary">{t("directory.empty")}</p>
				) : (
					<ul className="space-y-3">
						{directory.plugins.map((entry) => {
							const current = entry.installedVersion === entry.version;
							return (
								<li key={entry.id} className="rounded-md border border-border p-3" data-plugins-browse-entry={entry.id}>
									<div className="flex items-start justify-between gap-3">
										<div className="min-w-0 flex-1">
											<h4 className="text-2 font-medium text-text-primary break-words">{entry.name}</h4>
											<p className="text-1 text-text-muted mt-0.5 break-words">
												{t("byAuthor", { author: entry.author })} · {t("version", { version: entry.version })}
											</p>
										</div>
										{current ? (
											<span className={BADGE}>{t("directory.installed")}</span>
										) : (
											<Button
												size="sm"
												disabled={working !== null}
												aria-label={entry.installedVersion ? undefined : t("directory.installLabel", { name: entry.name })}
												onClick={() => void installOne(entry.id, entry.name)}
											>
												{working === entry.id ? t("directory.installing") : entry.installedVersion ? t("directory.update", { version: entry.version }) : t("directory.install")}
											</Button>
										)}
									</div>
									{entry.description ? <p className="text-1 text-text-secondary mt-1 break-words">{entry.description}</p> : null}
									{entry.permissions.length ? (
										<ul className="mt-1.5 list-disc pl-5 text-1 text-text-secondary">
											{entry.permissions.map((permission) => (
												<li key={permission}>{permissionWords(permission)}</li>
											))}
										</ul>
									) : (
										<p className="text-1 text-text-muted mt-1.5">{t("permissionsNone")}</p>
									)}
									{errors[entry.id] ? (
										<p role="alert" className="mt-1.5 flex items-start gap-1.5 text-1 text-error break-words">
											<AlertCircle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
											{errors[entry.id]}
										</p>
									) : null}
								</li>
							);
						})}
					</ul>
				)}
				<DialogFooter>
					<Button type="button" variant="outline" size="sm" onClick={onClose}>
						{t("directory.close")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
};

/** Developer: the tail of the frame's console, and how many calls the broker refused. */
const PluginLog: React.FC<{ name: string; status: PluginRuntimeStatus | null }> = ({ name, status }) => {
	const t = useTranslations("plugins.developer");
	const lines = status?.log ?? [];
	return (
		<div className="space-y-1.5" data-plugin-log>
			<div className="flex items-center justify-between gap-2">
				<h5 className={SECTION_TITLE}>{t("logTitle")}</h5>
				<span className="text-1 text-text-muted">{t("refusedCalls", { count: status?.refusedCalls ?? 0 })}</span>
			</div>
			{lines.length === 0 ? (
				<p className="text-1 text-text-muted">{t("logEmpty")}</p>
			) : (
				<div
					role="log"
					aria-label={t("logLabel", { name })}
					// biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must be reachable by keyboard
					tabIndex={0}
					className="max-h-40 overflow-y-auto rounded border border-border bg-background-tertiary p-2 font-mono text-1 text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				>
					{lines.map((line, index) => (
						<div key={`${line.t}:${index}`} className="whitespace-pre-wrap break-words">
							<span className="text-text-secondary">
								{new Date(line.t).toLocaleTimeString()} [{line.level}]
							</span>{" "}
							{line.text}
						</div>
					))}
				</div>
			)}
		</div>
	);
};
