/**
 * When this device cannot run a model a plan without cloud processing relies
 * on: a guest is asked for a free account (its one-time cloud credits), a
 * Free account is offered the plan with cloud processing, and a paid account
 * is left alone, since its work goes to a box.
 */

import { deviceFitText } from "../i18n/page-text";
import type { Feature } from "../plan/grants";
import { featureLocked, requestSignup, requestUpgrade } from "../plan/upgrade-offers";
import { loadSiteCloudOffers, siteCloudForEveryoneKnown } from "@/packages/actioneditor-editor/services/site-gpu-offer";
import { getEditorHost } from "@/packages/editor-host";

/** What follows a guest's refusal line: the cloud, as an option. English; {@link cloudOptionLine} is what a page shows. */
export const CLOUD_OPTION_LINE = "A free account can run it in the cloud instead.";

/** {@link CLOUD_OPTION_LINE} in the page's language; empty where the site's cloud is not open to a free account. */
export function cloudOptionLine(): string {
	return siteCloudForEveryoneKnown() ? deviceFitText("cloudOption") : "";
}

/**
 * Tell a guest this device cannot run the work: the reason first, and
 * sign-up as a button after it, in a notice rather than the sign-up prompt.
 * Where the site's cloud is not open to a free account, the reason alone.
 * False for an account and outside the browser, where nothing is shown.
 */
export function offerCloudToGuest(reason: string, feature: Feature = "cloud_compute"): boolean {
	if (typeof window === "undefined" || !getEditorHost().identity.promptForAccount) return false;
	void Promise.all([import("@/packages/actioneditor-editor/stores/notification-store"), loadSiteCloudOffers()])
		.then(([{ toast }]) => {
			if (!siteCloudForEveryoneKnown()) {
				toast.warning(reason);
				return;
			}
			toast.warning(reason, cloudOptionLine(), {
				label: deviceFitText("signUpFree"),
				onClick: () => requestSignup(feature, "device", reason),
			});
		})
		.catch(() => requestSignup(feature, "device", reason));
	return true;
}

/** A model this device could not load or hold; not a bug in the file or the request. */
export class DeviceRefusedError extends Error {
	override readonly name = "DeviceRefusedError";
	constructor(message: string) {
		super(message);
	}
}

export function isDeviceRefused(err: unknown): boolean {
	return err instanceof DeviceRefusedError || (err instanceof Error && err.name === "DeviceRefusedError");
}

/**
 * Tell a guest, or offer a Free account the upgrade, when this device could
 * not run the work. True when something was shown; false for a paid plan or
 * outside the browser. `detail` is the reason: "Describing pictures could not
 * run on this device." A guest gets it first, with sign-up as a button after.
 */
export async function promptCloudForDevice(detail: string): Promise<boolean> {
	if (typeof window === "undefined") return false;
	if (getEditorHost().identity.promptForAccount) return offerCloudToGuest(detail);
	try {
		const { useUIStore } = await import("@/packages/actioneditor-editor/stores/ui-store");
		if (featureLocked(useUIStore.getState().capabilities, "cloud_compute")) {
			requestUpgrade("cloud_compute");
			return true;
		}
	} catch {
		/* outside the editor: no plan to read */
	}
	return false;
}
