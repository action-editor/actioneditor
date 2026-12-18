import { headers } from "@/src/web/request";
import { buildSetupView, type SetupView } from "@/lib/settings/setup";
import { applyStoredSettings, storedSettingState } from "@/lib/settings/store";

/** This install's address as the visitor reached it, for the webhook URLs. */
async function requestOrigin(): Promise<string> {
	const h = await headers();
	const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
	const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");
	return `${proto}://${host}`;
}

/**
 * The setup page's contents, read fresh. Not a server action (this file has
 * no "use server"), so a browser cannot call it: the page and the actions
 * call it after checking the visitor is the owner.
 */
export async function loadSetupView(): Promise<SetupView> {
	await applyStoredSettings({ force: true });
	const { stored, applied } = storedSettingState();
	return buildSetupView({ env: process.env, stored, applied, origin: await requestOrigin() });
}
