/**
 * /app/settings is no longer a page. A person's own settings are in the
 * editor's Settings (packages/actioneditor-editor/editor/settings), and the
 * site owner's are under /admin. The address stays because links, tool
 * answers and sign-ins already on their way still name it:
 *
 * - a storage sign-in that ran in its own tab comes back with
 *   `connect_tab=1`: that tab only reports the result and closes
 *   (components/storage-connect-done.tsx, lib/storage/connect-tab.ts);
 * - anything else goes to the editor with Settings open, its query kept, so
 *   a sign-in's result flag reaches the panel that reads it.
 *
 * Pure and browser-safe.
 */

import { CONNECT_TAB_PARAM } from "@/lib/storage/connect-tab";

/** Query keys the editor's Settings opens a tab for by themselves (settings-address.ts). */
const OPENS_A_TAB = ["settings", "storage", "posting", "fredirect"] as const;

export type SettingsForward = { kind: "connect-tab" } | { kind: "redirect"; href: string };

export function settingsForward(query: URLSearchParams): SettingsForward {
	if (query.get(CONNECT_TAB_PARAM) === "1") return { kind: "connect-tab" };
	const next = new URLSearchParams(query);
	if (!OPENS_A_TAB.some((key) => next.has(key))) next.set("settings", "general");
	return { kind: "redirect", href: `/app/media?${next}` };
}
