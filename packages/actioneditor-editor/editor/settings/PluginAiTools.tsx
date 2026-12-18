import React, { useSyncExternalStore } from "react";
import { useTranslations } from "use-intl";
import { Switch } from "@actioneditor/ui";
import type { DesktopPluginInfo } from "@/lib/desktop/bridge";
import { listPluginTools, subscribePluginTools } from "@/lib/desktop/plugin-tools";
import type { PluginRunState } from "../../services/plugins/status";
import { subscribeToolServerRows, toolServerRows } from "../../services/plugins/tool-servers";
import { useSettingsStore } from "../../stores/settings-store";

/**
 * Settings → Plugins, one plugin's tools for the AI:
 * each tool the running
 * plugin registered, with a switch, and a line saying whose tools they are.
 *
 * The tools are the broker's list (lib/desktop/plugin-tools.ts, written by
 * services/plugins/handlers-ai.ts). The switches are kept in the settings
 * store by the name the AI calls; a tool that is switched off is in neither
 * the in-app AI's catalogue nor the one an AI app on the agent bridge is told.
 *
 * A tool server's tools are listed the same way, with the same switches
 * (services/plugins/tool-servers.ts folds them into the same list). A server
 * can list more than the AI is given, or a tool the catalogue cannot hold:
 * those are shown too, switched off, each with the reason.
 *
 * Shown only for a plugin that asks to add tools.
 */
export const PluginAiTools: React.FC<{ plugin: DesktopPluginInfo; state: PluginRunState }> = ({ plugin, state }) => {
	const t = useTranslations("plugins.aiTools");
	const all = useSyncExternalStore(subscribePluginTools, listPluginTools, listPluginTools);
	const serverRows = useSyncExternalStore(
		subscribeToolServerRows,
		() => toolServerRows(plugin.id),
		() => toolServerRows(plugin.id),
	);
	const off = useSettingsStore((s) => s.pluginToolsOff);
	const setToolOn = useSettingsStore((s) => s.setPluginToolOn);

	if (!plugin.permissions.includes("director.tools")) return null;
	const tools = all.filter((tool) => tool.pluginId === plugin.id);
	const server = plugin.server ?? null;
	// What the server listed that is not folded in, and how many it listed beyond the ones the app kept.
	const extras = server ? serverRows.filter((row) => row.reason !== undefined) : [];
	const unseen = server && plugin.enabled && server.state === "ready" ? Math.max(0, server.total - server.tools.length) : 0;

	return (
		<div className="space-y-1.5" data-plugin-ai-tools>
			<h5 className="text-1 font-medium text-text-secondary">{t("title")}</h5>
			<p className="text-1 text-text-muted">{t(server ? "whoseServer" : "whose", { name: plugin.name })}</p>
			{tools.length === 0 && extras.length === 0 ? (
				<p className="text-1 text-text-muted">{server ? (state === "running" ? t("noneServer") : t("whenConnected")) : state === "running" ? t("none") : t("whenRunning")}</p>
			) : (
				<ul className="space-y-1.5">
					{tools.map((tool) => (
						<li key={tool.name} className="flex items-start justify-between gap-3" data-plugin-ai-tool={tool.name}>
							<div className="min-w-0">
								<p className="font-mono text-1 text-text-primary break-all">{tool.remoteName ?? tool.tool}</p>
								<p className="text-1 text-text-secondary break-words">{tool.description}</p>
								<p className="text-1 text-text-muted break-all">{t("calledAs", { name: tool.name })}</p>
							</div>
							<Switch
								className="mt-0.5 shrink-0"
								checked={!(off ?? []).includes(tool.name)}
								onCheckedChange={(on) => setToolOn(tool.name, on)}
								aria-label={t("switchLabel", { tool: tool.remoteName ?? tool.tool, name: plugin.name })}
							/>
						</li>
					))}
					{extras.map((row, index) => (
						<li key={`extra:${row.remoteName}:${index}`} className="flex items-start justify-between gap-3" data-plugin-ai-tool-off={row.remoteName} data-reason={row.reason}>
							<div className="min-w-0">
								<p className="font-mono text-1 text-text-primary break-all">{row.remoteName}</p>
								{row.description ? <p className="text-1 text-text-secondary break-words line-clamp-2">{row.description}</p> : null}
								<p className="text-1 text-text-muted break-words">{t(`reasons.${row.reason ?? "schema"}`)}</p>
							</div>
							<Switch className="mt-0.5 shrink-0" checked={false} disabled aria-label={t("offLabel", { tool: row.remoteName, name: plugin.name })} />
						</li>
					))}
				</ul>
			)}
			{unseen > 0 ? <p className="text-1 text-text-muted">{t("moreListed", { count: String(unseen) })}</p> : null}
		</div>
	);
};
