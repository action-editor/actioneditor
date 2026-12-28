/**
 * The AI Director's "External AI models": the person's own Claude, OpenAI and Gemini keys, wherever
 * they are kept, whether or not one is chosen for the Director yet. The one that is chosen is the
 * picker's own-key entry (lib/ai-director/model-choice.ts); picking another here gives it the
 * Director's work, on its default model. "Connect AI models" opens Settings → Keys.
 */
import { getEditorHost } from "@/packages/editor-host";
import { ownKeyDirectorChoice, setDirectorModelChoice } from "@/lib/ai-director/model-choice";
import { listOwnKeyModels, ownKeysStateSync, saveOwnKeyUses } from "@/lib/llm/own-keys/client";
import { defaultModelOf } from "@/lib/llm/own-keys/default-model";
import { deviceKeysStateSync, deviceVaultUnlocked, listDeviceKeyModels, saveDeviceKeyUses } from "@/lib/llm/own-keys/device";
import { ownKeyAllowedHere } from "@/lib/llm/own-keys/page";
import { askToUnlock, forgetUnlockDeclines } from "@/lib/llm/own-keys/unlock";
import { isOwnKeyProviderId, OWN_KEY_DIRECTOR_ID, type OwnKeyProviderId } from "@/lib/llm/own-keys/uses";

/** The option that opens Settings → Keys. */
export const CONNECT_AI = "external:connect";

export interface ExternalModel {
	/** The select's value: `external:<place>:<provider>`. */
	value: string;
	place: "account" | "device";
	provider: OwnKeyProviderId;
	label: string;
}

/** The connected keys that do not already answer the Director. */
export function externalModels(): ExternalModel[] {
	if (!ownKeyAllowedHere()) return [];
	const chosen = ownKeyDirectorChoice();
	const account = getEditorHost().libraries.account ? (ownKeysStateSync()?.providers ?? []) : [];
	const of = (place: ExternalModel["place"], providers: readonly { id: OwnKeyProviderId; label: string; connected: boolean; status: string }[]) =>
		providers
			.filter((p) => p.connected && p.status !== "refused" && !(chosen?.place === place && chosen.provider === p.id))
			.map((p) => ({ value: `external:${place}:${p.id}`, place, provider: p.id, label: p.label }));
	return [...of("account", account), ...of("device", deviceKeysStateSync()?.providers ?? [])];
}

/** The same as text, for useSyncExternalStore: equal lists are equal snapshots. */
export const externalModelsSnapshot = (): string => JSON.stringify(externalModels());
export const externalModelsServer = (): string => "[]";

/** The external model a select's value names, or null. */
export function parseExternal(value: string): Pick<ExternalModel, "place" | "provider"> | null {
	const [kind, place, provider] = value.split(":");
	return kind === "external" && (place === "account" || place === "device") && isOwnKeyProviderId(provider) ? { place, provider } : null;
}

/**
 * Give the Director's work to this key, on the provider's default model, and choose it here. False
 * when the person closed the master password question. Throws what the provider or the save said.
 */
export async function giveDirectorTo(pick: Pick<ExternalModel, "place" | "provider"> & { label: string }, noModels: string): Promise<boolean> {
	const { place, provider, label } = pick;
	if (place === "device" && !deviceVaultUnlocked()) {
		forgetUnlockDeclines();
		if (!(await askToUnlock({ provider: label }))) return false;
	}
	const model = defaultModelOf(provider, place === "device" ? await listDeviceKeyModels(provider) : await listOwnKeyModels(provider));
	if (!model) throw new Error(noModels);
	const director = { provider, model };
	if (place === "device") await saveDeviceKeyUses({ director });
	else {
		await saveOwnKeyUses({ director });
		// A choice kept on this device would win here over the account's.
		if (deviceKeysStateSync()?.uses.director) await saveDeviceKeyUses({ director: null });
	}
	setDirectorModelChoice(OWN_KEY_DIRECTOR_ID);
	return true;
}
