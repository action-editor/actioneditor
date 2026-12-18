/**
 * What guests do on actioneditor.com, for tuning the sign-up copy: anonymous,
 * keyed by a random id in this browser, posted to the one API route the guest
 * fetch guard lets through. Browser-safe. Never throws.
 */

import { BACKGROUND_REQUEST_HEADER } from "@/lib/plan/upgrade-offers";
import { getEditorHost } from "@/packages/editor-host";
import { guestId } from "@/lib/editor/session";

export type GuestEvent =
	| "guest_editor_opened"
	| "guest_panel_shown"
	| "guest_panel_dismissed"
	| "signup_prompt_shown"
	| "signup_prompt_clicked"
	| "guest_export_done"
	| "guest_local_transcribe_done";

export const GUEST_EVENTS: readonly GuestEvent[] = [
	"guest_editor_opened",
	"guest_panel_shown",
	"guest_panel_dismissed",
	"signup_prompt_shown",
	"signup_prompt_clicked",
	"guest_export_done",
	"guest_local_transcribe_done",
];

export const GUEST_EVENTS_PATH = "/api/guest/events";

export function logGuestEvent(
	event: GuestEvent,
	detail: { feature?: string; reason?: string } = {},
): void {
	// Only a guest on the site reports; the desktop app's bundled copy has no
	// server to tell (the guest host there says so).
	if (typeof window === "undefined" || !getEditorHost().telemetry.guestEvents) return;
	void fetch(GUEST_EVENTS_PATH, {
		method: "POST",
		keepalive: true,
		headers: { "Content-Type": "application/json", [BACKGROUND_REQUEST_HEADER]: "1" },
		body: JSON.stringify({ event, guestId: guestId(), ...detail }),
	}).catch(() => {});
}
