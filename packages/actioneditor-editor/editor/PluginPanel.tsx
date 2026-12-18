import { X } from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import { useCallback, useEffect, useReducer, useRef, useSyncExternalStore } from "react";
import { closePluginPanel, focusPluginPanel, getPluginPanel, setPluginPanelSlot, subscribePluginPanel } from "../services/plugins/panel";
import { getPluginStatus, restartPlugin, subscribePluginStatus } from "../services/plugins/status";

/**
 * The side panel a desktop plugin shows its own page in.
 * Drawn only while a plugin has
 * asked for it (`actionEditor.ui.showPanel()`), so outside the desktop app's
 * bundled editor it is never there.
 *
 * This draws the panel's frame: the plugin's name, a close button, and an
 * empty slot. The plugin's page is not a child of the slot. Its `<iframe>`
 * stays where the broker made it, because moving one in the document loads
 * it again; the broker lays it over the slot and keeps it there
 * (services/plugins/broker.ts, `placePanel`).
 *
 * Keyboard: the close button is an ordinary button, Escape closes while the
 * focus is on the panel's own controls, and "Go to the panel" moves the focus
 * into the plugin's page (which sits at the end of the document, so Tab alone
 * would reach it last). Tab out of the plugin's page comes back to these
 * controls (the broker's `panelEdges`).
 */
export const PluginPanel: React.FC<{ className?: string }> = ({ className = "" }) => {
	const t = useTranslations("plugins");
	const panel = useSyncExternalStore(subscribePluginPanel, getPluginPanel, () => null);
	// The broker's side: running, starting again, stopped.
	const [, statusChanged] = useReducer((n: number) => n + 1, 0);
	useEffect(() => subscribePluginStatus(statusChanged), []);
	const slotRef = useCallback((el: HTMLDivElement | null) => setPluginPanelSlot(el), []);
	const asideRef = useRef<HTMLElement | null>(null);
	const open = panel !== null;

	// Escape closes the panel while the focus is on its own controls. Heard on the window, first: the editor's
	// shortcuts (services/keyboard-shortcuts.ts) take Escape for "deselect" on the document and stop it there.
	useEffect(() => {
		if (!open) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || !(event.target instanceof Node) || !asideRef.current?.contains(event.target)) return;
			event.stopPropagation();
			event.preventDefault();
			closePluginPanel();
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [open]);

	if (!panel) return null;
	const status = getPluginStatus(panel.id);
	const state = status?.state ?? "starting";
	const running = state === "running";

	return (
		<aside
			ref={asideRef}
			aria-label={t("panel.label", { name: panel.name })}
			data-plugin-panel={panel.id}
			data-plugin-panel-state={state}
			className={`shrink-0 h-full min-h-0 bg-background-secondary border-l border-border flex flex-col ${className}`}
		>
			<div className="flex items-center justify-between gap-2 p-3 border-b border-border">
				<div className="min-w-0">
					<p className="text-2 font-medium text-text-primary truncate">{panel.name}</p>
					{panel.label && panel.label !== panel.name ? <p className="text-1 text-text-muted truncate">{panel.label}</p> : null}
				</div>
				<div className="flex shrink-0 items-center gap-1">
					{running ? (
						<button
							type="button"
							onClick={focusPluginPanel}
							className="sr-only focus-visible:not-sr-only focus-visible:rounded focus-visible:px-2 focus-visible:py-1 focus-visible:text-1 focus-visible:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
							data-plugin-panel-focus
						>
							{t("panel.goTo")}
						</button>
					) : null}
					<button
						type="button"
						onClick={closePluginPanel}
						aria-label={t("panel.closeLabel", { name: panel.name })}
						title={t("panel.close")}
						className="p-1.5 rounded hover:bg-background-tertiary text-text-muted hover:text-text-primary transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
						data-plugin-panel-close
					>
						<X size={14} aria-hidden="true" />
					</button>
				</div>
			</div>
			{/* The plugin's page is laid over this element by the broker. */}
			<div ref={slotRef} className="relative flex-1 min-h-0 min-w-0 overflow-hidden" data-plugin-panel-slot>
				{running ? null : (
					<div role="status" className="space-y-2 p-3" data-plugin-panel-status>
						<p className="text-2 text-text-primary">
							{t("statusLabel")}: {t(`status.${state}`)}
						</p>
						{status?.lastError ? <p className="text-1 text-text-secondary break-words">{status.lastError}</p> : null}
						{state === "stopped" || state === "failed" ? (
							<button
								type="button"
								onClick={() => void restartPlugin(panel.id)}
								className="rounded border border-border px-2 py-1 text-1 text-text-primary hover:bg-background-tertiary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
								data-plugin-panel-restart
							>
								{t("panel.restart")}
							</button>
						) : null}
					</div>
				)}
			</div>
		</aside>
	);
};
