import type { SupabaseClient } from "@supabase/supabase-js";
import { GHL_SIGNATURE_HEADER, verifyGhlWebhook } from "@/lib/ghl/webhook-signature";
import { getServiceSupabase } from "@/lib/supabase/service";
import { secretMatches, WORKFLOW_SECRET_HEADER } from "./logic";
import { loadLocationAccounts } from "./store";

/** How a call proved where it came from. */
export type CallProof = "secret";

/**
 * Who may call the workflow routes: a request whose X-AE-Workflow-Secret
 * header matches GHL_WORKFLOW_ACTION_SECRET. Nothing else. Null: refused.
 *
 * HighLevel's X-GHL-Signature is not a proof here. It is one Ed25519 key for
 * every marketplace app and every location, and a workflow call's body
 * (`{ data, extras: { locationId, contactId, workflowId }, meta }`, or a
 * subscription's `triggerData`) names no app, no time and no delivery id. A
 * valid signature says "HighLevel signed these bytes for someone", so a body
 * signed for another app, or any signed body at all on a route that reads the
 * location from its address, would act for a location of the sender's
 * choosing. HighLevel does not sign workflow module calls today either
 * (README, checked 2026-12-10): every module carries the header.
 */
export function proveCall(headers: Headers): CallProof | null {
	// Off until the secret is set.
	if (!process.env.GHL_WORKFLOW_ACTION_SECRET) return null;
	if (secretMatches(headers.get(WORKFLOW_SECRET_HEADER), process.env.GHL_WORKFLOW_ACTION_SECRET)) return "secret";
	return null;
}

/** Why a call was refused, for the run list: which proof it lacked, never a value. */
export function refusalReason(
	headers: Headers,
	rawBody: string,
	/** HighLevel's signature check; replaced in tests. */
	signed: (rawBody: string, signature: string | null) => boolean = verifyGhlWebhook,
): string {
	if (!process.env.GHL_WORKFLOW_ACTION_SECRET) return "workflows are off on this site (GHL_WORKFLOW_ACTION_SECRET is not set)";
	if (headers.get(WORKFLOW_SECRET_HEADER)) return "the X-AE-Workflow-Secret header does not match this site's secret";
	if (signed(rawBody, headers.get(GHL_SIGNATURE_HEADER))) {
		return "no X-AE-Workflow-Secret header. HighLevel signed the call (X-GHL-Signature), which is not enough: it signs for every app with the same key. Add the header to this module";
	}
	return "no X-AE-Workflow-Secret header";
}

/** The header names a refused request carried (never their values), for the run list. */
export function headerNames(headers: Headers): string {
	const skip = new Set(["cookie", "authorization", "content-length", "connection", "accept-encoding"]);
	return [...headers.keys()]
		.filter((n) => !skip.has(n) && !n.startsWith("cf-") && !n.startsWith("x-forwarded"))
		.sort()
		.join(", ");
}

/** Strings in a body that look like HighLevel location ids (20 letters and digits), a few levels deep. */
export function locationIdsIn(body: unknown, depth = 0, out: Set<string> = new Set()): Set<string> {
	if (depth > 3 || out.size > 10) return out;
	if (typeof body === "string") {
		if (/^[A-Za-z0-9]{20}$/.test(body)) out.add(body);
	} else if (Array.isArray(body)) {
		for (const v of body.slice(0, 20)) locationIdsIn(v, depth + 1, out);
	} else if (body && typeof body === "object") {
		for (const v of Object.values(body as Record<string, unknown>).slice(0, 40)) locationIdsIn(v, depth + 1, out);
	}
	return out;
}

/** A body's shape for the run list: its top-level keys, and the keys of its objects. */
export function bodyShape(body: unknown): string {
	if (!body || typeof body !== "object" || Array.isArray(body)) return body === null ? "not JSON" : typeof body;
	return Object.entries(body as Record<string, unknown>)
		.slice(0, 15)
		.map(([k, v]) => (v && typeof v === "object" && !Array.isArray(v) ? `${k}{${Object.keys(v).slice(0, 12).join(",")}}` : k))
		.join(" ");
}

/**
 * A refused call names a location this site is installed on (anywhere in its
 * body or address): record it in the location's run list (Workflows card)
 * with the header names it carried (never their values) and the body's
 * shape, so an owner setting up the modules can see why HighLevel's calls
 * bounce. Calls for unknown locations are not recorded. Never throws.
 */
export async function noteRefusedCall(
	kind: "action" | "trigger",
	key: string,
	body: unknown,
	headers: Headers,
	client: SupabaseClient | null = null,
	extraIds: string[] = [],
	/** refusalReason(); the default says only that the header was missing. */
	reason = "no X-AE-Workflow-Secret header",
): Promise<void> {
	try {
		const ids = [...new Set([...extraIds.filter(Boolean), ...locationIdsIn(body)])];
		if (ids.length === 0) return;
		const supabase = client ?? getServiceSupabase();
		const locations = await loadLocationAccounts(supabase, ids);
		const locationId = ids.find((id) => locations.has(id));
		if (!locationId) return;
		const at = locations.get(locationId);
		const extras = ((body as { extras?: Record<string, unknown> } | null)?.extras ?? {}) as Record<string, unknown>;
		const { error } = await supabase.from("ghl_workflow_runs").insert({
			kind,
			key: key || "unknown",
			location_id: locationId,
			company_id: at?.companyId ?? null,
			workflow_id: typeof extras.workflowId === "string" ? extras.workflowId : null,
			status: "failed",
			error: `Refused: ${reason}. Headers sent: ${headerNames(headers) || "none"}. Body: ${bodyShape(body)}`.slice(0, 1000),
		});
		if (error) console.warn("[highlevel-workflows] refusal record failed:", error.message);
	} catch (e) {
		console.warn("[highlevel-workflows] refusal record failed:", e instanceof Error ? e.message : e);
	}
}
