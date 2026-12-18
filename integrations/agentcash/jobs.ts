import { getServiceSupabase } from "@/lib/supabase/service";

export type AgentJobProvider = "shotstack";

export type AgentJobRow = {
	id: string;
	wallet: string;
	provider: AgentJobProvider;
	external_id: string;
	status: string;
	env: string | null;
	result_url: string | null;
	payload: Record<string, unknown> | null;
	paid_amount: string | null;
	created_at: string;
	updated_at: string;
};

export type InsertAgentJobInput = {
	wallet: string;
	provider: AgentJobProvider;
	externalId: string;
	status?: string;
	env?: string | null;
	resultUrl?: string | null;
	payload?: Record<string, unknown> | null;
	paidAmount?: string | null;
};

export async function insertAgentJob(input: InsertAgentJobInput): Promise<AgentJobRow> {
	// This row is the only record that a payment bought a render, and its
	// external_id is what the status route polls. Without one there is nothing to
	// poll, so refuse here: the column is NOT NULL, and letting a blank reach the
	// database returned a Postgres constraint message inside a 500 to a caller who
	// had already paid.
	const externalId = input.externalId?.trim();
	if (!externalId) {
		throw new Error(
			`agent_jobs insert needs the ${input.provider} job id; the provider accepted the request without returning one`,
		);
	}
	const supabase = getServiceSupabase();
	const { data, error } = await supabase
		.from("agent_jobs")
		.insert({
			wallet: input.wallet.toLowerCase(),
			provider: input.provider,
			external_id: externalId,
			status: input.status ?? "queued",
			env: input.env ?? null,
			result_url: input.resultUrl ?? null,
			payload: input.payload ?? null,
			paid_amount: input.paidAmount ?? null,
		})
		.select("*")
		.single();
	if (error) throw new Error(`agent_jobs insert failed: ${error.message}`);
	return data as AgentJobRow;
}

export async function getAgentJobByExternalId(
	provider: AgentJobProvider,
	externalId: string,
): Promise<AgentJobRow | null> {
	const supabase = getServiceSupabase();
	const { data, error } = await supabase
		.from("agent_jobs")
		.select("*")
		.eq("provider", provider)
		.eq("external_id", externalId)
		.maybeSingle();
	if (error) throw new Error(`agent_jobs lookup failed: ${error.message}`);
	return (data as AgentJobRow | null) ?? null;
}

export async function updateAgentJob(
	id: string,
	patch: Partial<{
		status: string;
		result_url: string | null;
		payload: Record<string, unknown> | null;
	}>,
): Promise<void> {
	const supabase = getServiceSupabase();
	const { error } = await supabase
		.from("agent_jobs")
		.update({ ...patch, updated_at: new Date().toISOString() })
		.eq("id", id);
	if (error) throw new Error(`agent_jobs update failed: ${error.message}`);
}

/** Count recent jobs for a wallet (rate limiting free stage renders). */
export async function countRecentAgentJobs(options: {
	wallet: string;
	provider: AgentJobProvider;
	env?: string;
	sinceMs: number;
	/** When set, only count jobs whose payload.kind matches (e.g. "frame"). */
	kind?: string;
}): Promise<number> {
	const supabase = getServiceSupabase();
	const since = new Date(Date.now() - options.sinceMs).toISOString();
	let q = supabase
		.from("agent_jobs")
		.select("id", { count: "exact", head: true })
		.eq("wallet", options.wallet.toLowerCase())
		.eq("provider", options.provider)
		.gte("created_at", since);
	if (options.env) q = q.eq("env", options.env);
	if (options.kind) q = q.contains("payload", { kind: options.kind });
	const { count, error } = await q;
	if (error) throw new Error(`agent_jobs count failed: ${error.message}`);
	return count ?? 0;
}

/** Child frame jobs for a parent ShotStack render id. */
export async function listFrameJobsByParent(
	parentExternalId: string,
): Promise<AgentJobRow[]> {
	const supabase = getServiceSupabase();
	const { data, error } = await supabase
		.from("agent_jobs")
		.select("*")
		.eq("provider", "shotstack")
		.contains("payload", {
			kind: "frame",
			parent_external_id: parentExternalId,
		})
		.order("created_at", { ascending: true });
	if (error) throw new Error(`agent_jobs frame list failed: ${error.message}`);
	return (data as AgentJobRow[]) ?? [];
}
