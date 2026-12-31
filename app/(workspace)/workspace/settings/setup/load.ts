import { buildSetupView, type SetupView } from "@/lib/settings/setup";
import { applyStoredSettings, storedSettingState } from "@/lib/settings/store";
import { requireAppOrigin } from "@/lib/site/app-origin";

/**
 * The setup page's contents, read fresh. Not a server action (this file has
 * no "use server"), so a browser cannot call it: the page and the actions
 * call it after checking the visitor is the owner.
 */
export async function loadSetupView(): Promise<SetupView> {
	await applyStoredSettings({ force: true });
	const { stored, applied } = storedSettingState();
	return buildSetupView({ env: process.env, stored, applied, origin: requireAppOrigin({}, "The setup page") });
}
