/**
 * Who pays for a location's workflow runs: kept in ghl_workflow_payers, set by
 * the agency. Server only. The rule itself (payerRows) is in backends.ts.
 *
 * "agency": the location may run on the agency's backends as well as its own
 * (the agency absorbs the cost). "location": only on the backends the location
 * connected itself (the sub-account pays). A paid run on this site's own
 * machines or AI is neither: HighLevel charges it to the wallet the agency's
 * rebilling settings name (paid.ts).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { isPayer, type Payer } from "./backends";

/** What applies when the agency set nothing: as it was before the setting existed. */
export const DEFAULT_PAYER: Payer = "agency";

export interface PayerView {
	/** What applies to this location now. */
	effective: Payer;
	/** The agency's rule for this location alone; null when it follows the agency's default. */
	location: Payer | null;
	/** The agency's default for every location; null when it never set one. */
	company: Payer | null;
}

interface PayerRow {
	company_id: string;
	location_id: string | null;
	payer: string;
}

/** The rule from the rows of one agency: the location's own row wins over the agency's default. */
export function payerFrom(rows: readonly PayerRow[], companyId: string | null, locationId: string): PayerView {
	const mine = companyId ? rows.filter((r) => r.company_id === companyId) : [];
	const location = mine.find((r) => r.location_id === locationId)?.payer;
	const company = mine.find((r) => !r.location_id)?.payer;
	const own = isPayer(location) ? location : null;
	const all = isPayer(company) ? company : null;
	return { effective: own ?? all ?? DEFAULT_PAYER, location: own, company: all };
}

/**
 * Who pays at a location. A location with no agency has only its own backends, so the rule changes
 * nothing there. A failed read throws: the caller must not guess, since a wrong guess moves the cost.
 */
export async function loadPayer(supabase: SupabaseClient, companyId: string | null, locationId: string): Promise<PayerView> {
	if (!companyId) return { effective: DEFAULT_PAYER, location: null, company: null };
	const { data, error } = await supabase
		.from("ghl_workflow_payers")
		.select("company_id, location_id, payer")
		.eq("company_id", companyId)
		.or(`location_id.is.null,location_id.eq.${locationId}`);
	// The table is newer than the install's database: nobody can have set a rule yet.
	if (error && (error.code === "42P01" || error.code === "PGRST205")) return { effective: DEFAULT_PAYER, location: null, company: null };
	if (error) throw new Error(`workflow payers: ${error.message}`);
	return payerFrom((data ?? []) as PayerRow[], companyId, locationId);
}

/**
 * Set the agency's default (locationId null) or one location's rule; `payer` null removes the row,
 * so a location follows the default again. Returns an error message, or null.
 */
export async function savePayer(
	supabase: SupabaseClient,
	companyId: string,
	locationId: string | null,
	payer: Payer | null,
	setBy: string,
): Promise<string | null> {
	let del = supabase.from("ghl_workflow_payers").delete().eq("company_id", companyId);
	del = locationId ? del.eq("location_id", locationId) : del.is("location_id", null);
	const { error: delError } = await del;
	if (delError) return delError.message;
	if (!payer) return null;
	const { error } = await supabase.from("ghl_workflow_payers").insert({ company_id: companyId, location_id: locationId, payer, set_by: setBy });
	return error ? error.message : null;
}
