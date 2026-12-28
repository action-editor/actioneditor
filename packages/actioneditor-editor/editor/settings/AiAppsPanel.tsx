"use client";

import { useState } from "react";
import { useTranslations } from "use-intl";
import { ApiKeysPanel } from "../ApiKeysPanel";
import { DevicesPanel } from "../DevicesPanel";
import { ModalTabs } from "../ModalTabs";
import { ToolServersPanel } from "../ToolServersPanel";

type AiAppsTab = "keys" | "tool-servers" | "devices";

const nothing = () => {};

/**
 * Settings → Connect AI apps: what lets an AI app into this account (its API keys and setup), the
 * person's own tool servers, and the devices signed in. Keys this app uses at other services
 * (Claude, Hugging Face, HeyGen) are the other direction: Settings → Keys.
 */
export function AiAppsPanel() {
	const [tab, setTab] = useState<AiAppsTab>("keys");
	const t = useTranslations("apiKeys.accessHub");
	const tServers = useTranslations("toolServers");
	return (
		<div className="space-y-3">
			<ModalTabs
				label={t("tabsLabel")}
				tourPrefix="access-tab"
				value={tab}
				onChange={setTab}
				tabs={[
					{ id: "keys", label: t("tabs.keys") },
					// A person's own remote MCP servers, reached through this app by an assistant.
					{ id: "tool-servers", label: tServers("tab") },
					{ id: "devices", label: t("tabs.devices") },
				]}
			/>
			{tab === "keys" ? (
				<ApiKeysPanel embedded hideHeader isOpen />
			) : tab === "tool-servers" ? (
				<div data-tour="tool-servers-panel">
					<ToolServersPanel />
				</div>
			) : (
				<DevicesPanel embedded isOpen onClose={nothing} />
			)}
		</div>
	);
}
