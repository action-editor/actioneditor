/**
 * A person's social accounts as contact fields on the marketing lists: one text field a platform,
 * holding their profile addresses there. HighLevel and BeeHiiv drop a value whose field does not
 * exist, so each list has these fields made once, by name (docs/marketing-fields.md). Pure.
 */
import { normalizePlatform } from "@/lib/posting/types";
import { PROFILE_PLATFORMS } from "./typed-accounts";

export interface AccountField {
	/** The field's name on a list. HighLevel makes its key from it. Never rename one: lists filter on it. */
	name: string;
	key: string;
	/** Empty: no account on that platform, so a list clears what it had. */
	value: string;
}

/** An agency can hold many accounts on one platform: whole addresses, as many as fit. */
const MAX_LENGTH = 500;

export function accountFields(accounts: ReadonlyArray<{ platform: string | null; profile_url: string | null; display_name: string | null }>): AccountField[] {
	return PROFILE_PLATFORMS.map(({ id, label }) => {
		// A posting service may give a name and no address.
		const here = accounts.filter((a) => normalizePlatform(a.platform) === id).map((a) => (a.profile_url || a.display_name || "").trim());
		let value = "";
		for (const one of new Set(here.filter(Boolean))) {
			const next = value ? `${value}, ${one}` : one;
			if (next.length > MAX_LENGTH) break;
			value = next;
		}
		return { name: `${label} profile`, key: `${id}_profile`, value };
	});
}
