"use client";

import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import { KeyRound, X } from "lucide-react";
import { useTranslations } from "use-intl";
import { useEffect, useState } from "react";
import { AiAccountsPanel } from "./AiAccountsPanel";
import { ApiKeysPanel } from "./ApiKeysPanel";
import { DevicesPanel } from "./DevicesPanel";
import { ModalTabs } from "./ModalTabs";
import { ToolServersPanel } from "./ToolServersPanel";

type AccessTab = "keys" | "ai-accounts" | "tool-servers" | "devices";

export function AccessHubPanel({
	isOpen,
	onClose,
	initialTab,
	onBrowseAiAccount,
}: {
	isOpen: boolean;
	onClose: () => void;
	/** The tab to show when the window opens (the AI accounts panel sends a person here to connect a key). */
	initialTab?: AccessTab;
	/** Opens the account browser for a connected AI account; its card offers "Browse account" when given. */
	onBrowseAiAccount?: (providerId: string) => void;
}) {
	const [tab, setTab] = useState<AccessTab>("keys");
	const t = useTranslations("apiKeys.accessHub");
	const tAi = useTranslations("aiAccounts");
	const tServers = useTranslations("toolServers");
	useEffect(() => {
		if (isOpen && initialTab) setTab(initialTab);
	}, [isOpen, initialTab]);
	if (!isOpen) return null;

	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent
				className="max-w-3xl p-0 gap-0 top-[10vh] translate-y-0 bg-background-secondary border-border rounded-2xl overflow-hidden"
				hideCloseButton
			>
				<div className="flex items-center justify-between px-5 pt-4 pb-2">
					<div className="flex items-center gap-2">
						<KeyRound size={16} className="text-primary" />
						<DialogTitle className="text-2 font-bold text-text-primary tracking-tight">
							{t("title")}
						</DialogTitle>
					</div>
					<button
						type="button"
						data-tour="api-keys-close"
						onClick={onClose}
						className="p-1.5 rounded-lg hover:bg-background-elevated text-text-muted hover:text-text-primary"
						aria-label={t("close")}
					>
						<X size={14} />
					</button>
				</div>
				<div className="px-5 pb-3">
					<ModalTabs
						label={t("tabsLabel")}
						tourPrefix="access-tab"
						value={tab}
						onChange={setTab}
						tabs={[
							{ id: "keys", label: t("tabs.keys") },
							// Keys into this app (above) and keys this app uses elsewhere: a person's own HeyGen or Higgsfield account.
							{ id: "ai-accounts", label: tAi("tab") },
							// A person's own remote MCP servers, reached through this app by an assistant.
							{ id: "tool-servers", label: tServers("tab") },
							{ id: "devices", label: t("tabs.devices") },
						]}
					/>
				</div>
				{tab === "keys" ? (
					<ApiKeysPanel embedded hideHeader isOpen onClose={onClose} />
				) : tab === "ai-accounts" ? (
					<div data-tour="ai-accounts-panel" className="px-5 pb-5 max-h-[calc(88vh-7rem)] overflow-y-auto custom-scrollbar">
						<AiAccountsPanel onBrowse={onBrowseAiAccount} />
					</div>
				) : tab === "tool-servers" ? (
					<div data-tour="tool-servers-panel" className="px-5 pb-5 max-h-[calc(88vh-7rem)] overflow-y-auto custom-scrollbar">
						<ToolServersPanel />
					</div>
				) : (
					<DevicesPanel embedded isOpen onClose={onClose} />
				)}
			</DialogContent>
		</Dialog>
	);
}
