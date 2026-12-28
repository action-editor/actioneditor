/**
 * lib/device/phone-local-ai.ts — whether this phone's browser may load a local model.
 *
 * A guest on a phone or tablet runs a model here when its browser can hold it
 * (lib/device/local-ai-fit.ts: the model's size against what the device allows, so
 * an iPhone, which closes a page without an error past its limit, holds only
 * small ones). A model that would not fit is refused before anything
 * downloads, with a line naming the model and both sizes; a guest is offered
 * the cloud after it, as an option. An account on a phone keeps its own
 * routing, which sends this work to the cloud: no local model loads for one.
 * A computer is not limited here.
 *
 * Every entry point that would start one of these models in the tab asks
 * here first. Browser-safe: the editor bundle imports it.
 */

import { cloudOptionLine, DeviceRefusedError, offerCloudToGuest } from "@/lib/browser-ai/device-refused";
import { getEditorHost } from "@/packages/editor-host";
import { deviceFitText } from "@/lib/i18n/page-text";
import { type LocalDevice, type LocalModel, localModelFit, localModelLabel } from "@/lib/device/local-ai-fit";
import { isAppleMobileUserAgent, isMobileUserAgent, isTabletUserAgent } from "@/lib/device/mobile";
import type { Feature } from "@/lib/plan/grants";
import { claudePlan } from "@/lib/llm/backends/claude-plan-backend";

/** The models Claude answers in place of, where the page is the Claude artifact (claude-plan-backend.ts). */
const CLAUDE_ANSWERS: ReadonlySet<LocalModel> = new Set(["director-llm", "writing-llm", "vlm", "translate", "translate-m2m100"]);

export type { LocalModel } from "@/lib/device/local-ai-fit";

/** This browser, for lib/device/local-ai-fit.ts. Not mobile on the server. */
export function currentLocalDevice(): LocalDevice {
	const nav =
		typeof navigator === "undefined"
			? null
			: (navigator as Navigator & { deviceMemory?: number; maxTouchPoints?: number });
	const ua = nav?.userAgent ?? "";
	const touch = nav?.maxTouchPoints ?? 0;
	const memory = nav?.deviceMemory;
	return {
		mobile: typeof window !== "undefined" && isMobileUserAgent(ua, touch),
		ios: isAppleMobileUserAgent(ua, touch),
		tablet: isTabletUserAgent(ua, touch),
		deviceMemoryGb: typeof memory === "number" && memory > 0 ? memory : null,
	};
}

/**
 * Why this tab may not load `model`, or null when it may: always null on a
 * computer and on the server. A guest's line names the model and both sizes;
 * an account's says the model does not run in a phone's browser.
 */
export function phoneRefusal(model: LocalModel): string | null {
	const device = currentLocalDevice();
	if (!device.mobile) return null;
	if (CLAUDE_ANSWERS.has(model) && claudePlan()) return null;
	if (getEditorHost().compute.cloud) return deviceFitText("notOnPhone", { model: localModelLabel(model) });
	const fit = localModelFit(device, model);
	return fit.ok ? null : fit.message;
}

/** {@link phoneRefusal} for a line the caller shows itself: a guest's ends with the cloud as an option. */
export function phoneRefusedMessage(model: LocalModel): string | null {
	const refusal = phoneRefusal(model);
	if (!refusal) return null;
	return getEditorHost().identity.promptForAccount ? `${refusal} ${cloudOptionLine()}`.trim() : refusal;
}

/**
 * For an entry point that returns without a line of its own: true when the
 * model may not load here, and a guest is shown why, with Sign up free as a
 * button after it.
 */
export function phoneNeedsCloud(model: LocalModel, feature: Feature = "cloud_compute"): boolean {
	const refusal = phoneRefusal(model);
	if (!refusal) return false;
	offerCloudToGuest(refusal, feature);
	return true;
}

/** For a load that reports failure by throwing: a DeviceRefusedError with {@link phoneRefusedMessage}. */
export function refuseOnPhone(model: LocalModel): void {
	const message = phoneRefusedMessage(model);
	if (message) throw new DeviceRefusedError(message);
}
