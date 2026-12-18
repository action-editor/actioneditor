import React, { useId, useState } from "react";
import { useTranslations } from "use-intl";
import { Button } from "@actioneditor/ui";
import { type DesktopPluginInfo, desktopBridge } from "@/lib/desktop/bridge";
import { pluginTargetText } from "@/lib/desktop/plugin-permission-text";

/**
 * Settings → Plugins, one plugin's keys.
 *
 * A key is typed into the app's own window, never into this page: Enter and
 * Change ask the app to open it (`plugins.secretAsk`). Nothing here, and no
 * call on the bridge, reads a key back; the list only says whether one is
 * saved. The app tells the tab when that changes (`plugins.onChanged`).
 *
 * Shown only for a plugin whose manifest declares secrets.
 */
export const PluginKeys: React.FC<{ plugin: DesktopPluginInfo }> = ({ plugin }) => {
	const t = useTranslations("plugins.keys");
	const tTarget = useTranslations("plugins.targets");
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	if (plugin.secrets.length === 0) return null;
	const plugins = desktopBridge()?.plugins;
	// The app asks for a key only for a plugin that is on and was allowed to use keys.
	const usable = plugin.enabled && plugin.grants.includes("secrets") && Boolean(plugins?.secretAsk);

	const labelBase = useId();
	const run = async (what: string, work: () => Promise<{ ok: boolean; error?: string; canceled?: boolean }> | undefined) => {
		setBusy(what);
		setError(null);
		try {
			const result = await work();
			if (result && !result.ok && !result.canceled) setError(result.error ?? null);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(null);
		}
	};

	return (
		<div className="space-y-1.5" data-plugin-keys>
			<h5 className="text-1 font-medium text-text-secondary">{t("title")}</h5>
			<ul className="space-y-1.5">
				{plugin.secrets.map((secret) => {
					const places = secret.sendTo
						.map((target) => {
							const text = pluginTargetText(`network:${target}`);
							return text ? tTarget(text.key, text.values) : target;
						})
						.join(", ");
					return (
						<li key={secret.name} className="flex items-start justify-between gap-3" data-plugin-key={secret.name} data-plugin-key-set={secret.set ? "true" : "false"}>
							<div className="min-w-0">
								<p id={`${labelBase}-${secret.name}`} className="text-1 text-text-primary break-words">
									{secret.label}
								</p>
								<p className="text-1 text-text-secondary">{secret.set ? t("set") : t("notSet")}</p>
								<p className="text-1 text-text-muted break-all">{t("sentTo", { places })}</p>
							</div>
							<div className="flex shrink-0 gap-1.5">
								<Button
									variant="outline"
									size="sm"
									disabled={!usable || busy !== null}
									onClick={() => void run(`ask:${secret.name}`, () => plugins?.secretAsk?.(plugin.id, secret.name))}
									// Named by the words on it ("Enter…", "Change…"); which key it is comes from the key's own label.
									aria-describedby={`${labelBase}-${secret.name}`}
								>
									{secret.set ? t("change") : t("enter")}
								</Button>
								{secret.set ? (
									<Button
										variant="ghost"
										size="sm"
										disabled={busy !== null || !plugins?.secretDelete}
										onClick={() => void run(`delete:${secret.name}`, () => plugins?.secretDelete?.(plugin.id, secret.name))}
										aria-label={t("removeLabel", { label: secret.label })}
									>
										{t("remove")}
									</Button>
								) : null}
							</div>
						</li>
					);
				})}
			</ul>
			{!usable ? (
				<p className="text-1 text-text-muted" data-plugin-keys-hint>
					{/* A tool server is not a plugin: it gets its own words. */}
					{t(plugin.source === "tool-server" || plugin.server ? "whenOnServer" : "whenOn")}
				</p>
			) : null}
			{error ? (
				<p className="text-1 text-error" role="alert">
					{error}
				</p>
			) : null}
		</div>
	);
};
