"use client";

import { useTranslations } from "use-intl";
import { useSettingsStore } from "../../stores/settings-store";
import { AiAccountsPanel } from "../AiAccountsPanel";
import { useProviderPanelStore } from "../providers/provider-panel-store";

/** Settings → Keys: a person's own HeyGen or Higgsfield key. "Browse account" opens Generate → AI accounts. */
export function AiAccountKeys() {
	const t = useTranslations("aiAccounts");
	return (
		<section aria-labelledby="ai-account-keys-title" className="space-y-2" data-tour="ai-accounts-panel">
			<h3 id="ai-account-keys-title" className="text-2 font-medium text-gray-12">
				{t("title")}
			</h3>
			<AiAccountsPanel
				headingLevel={4}
				onBrowse={(providerId) => {
					useSettingsStore.getState().closeSettings();
					useProviderPanelStore.getState().open(providerId);
				}}
			/>
		</section>
	);
}
