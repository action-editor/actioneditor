/**
 * "Add a key" from anywhere in the editor: opens Settings → Keys with that provider already chosen
 * in the form. Keys are typed in that one place; every other screen uses what is saved there.
 */
import { useSettingsStore } from "../../stores/settings-store";

let wanted: string | null = null;
export const KEY_WANTED_EVENT = "ae:key-wanted";

export function openKeysFor(provider: string | null = null): void {
  wanted = provider;
  useSettingsStore.getState().openSettings("api-keys");
  window.dispatchEvent(new Event(KEY_WANTED_EVENT));
}

/** The provider last asked for, once. */
export function takeWantedKey(): string | null {
  const provider = wanted;
  wanted = null;
  return provider;
}
