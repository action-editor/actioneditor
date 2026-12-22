/**
 * lib/mcp/idempotency.ts — A retried generation returns the first job.
 *
 * A model that loses a result (context cut, tool error on its side, a client
 * that resends on timeout) calls the same expensive tool again and pays for a
 * second render. When the call carries `idempotencyKey`, the route looks for a
 * job this user already started with that key on the same tool in the last
 * day and hands that job back instead of dispatching a new one.
 */

import type { SupabaseService } from "./types";
import { withoutUnaskedPublishing } from "./workflow";

const WINDOW_HOURS = 24;

/** Tools worth de-duplicating: anything that queues GPU or render work. */
export function isIdempotentTool(name: string, longRunning?: boolean): boolean {
	// Long-running reads (a vision question, a search) are cheap to repeat and
	// a repeat usually wants a fresh answer.
	if (/^(media_understand|source_search_vision|mcp_job_)/.test(name)) return false;
	return (
		longRunning === true ||
		/^(generate_|template_render_|editor_(animate_scene|ai_scene|generate_|upscale_video|export_video|compose_image|animate_image)|avatar_(generate|expand|regenerate)|pipeline_generate_ai_content|queue_qc_render|object_generate_mesh|set_generate_room)/.test(
			name,
		)
	);
}

/**
 * Server tools whose work runs as a job of another tool: the job row carries
 * that tool's name, so a repeat is looked up under it too. The handler forwards
 * the key into the job's args (idempotencyArg) so the row can be matched.
 */
const QUEUED_AS: Record<string, string> = {
	object_generate_mesh: "editor_generate_product_mesh",
	avatar_generate_mesh: "editor_generate_mesh",
	pipeline_generate_ai_content: "editor_animate_scene",
	ai_content_generate_scenes: "editor_animate_scene",
	avatar_expand_clip: "editor_animate_scene",
	avatar_regenerate_segment: "editor_animate_scene",
};

/**
 * Jobs that may have been held for the person's tab under another tool's name (a product model on
 * their Hugging Face, lib/object/mesh-route.ts): a repeat is looked up under that name too.
 */
const HELD_AS: Record<string, string> = {
	editor_generate_product_mesh: "studio_product_mesh",
};

/** `{ idempotencyKey }` for a job's args, or nothing when there is no key. */
export function idempotencyArg(key: string | null | undefined): { idempotencyKey?: string } {
	const k = typeof key === "string" ? key.trim().slice(0, 120) : "";
	return k ? { idempotencyKey: k } : {};
}

export function idempotencyKeyOf(args: Record<string, unknown>): string | null {
	const key = args.idempotencyKey;
	return typeof key === "string" && key.trim() ? key.trim().slice(0, 120) : null;
}

export interface ReusedJob {
	reused: true;
	jobId: string;
	status: string;
	done: boolean;
	result: unknown;
	nextStep?: unknown;
	/** The library row a mesh job files onto. */
	objectId?: string;
	avatarId?: string;
	/** The AI-content hop a Wan job renders, and its generation. */
	segmentId?: string;
	generationId?: string;
}

type QueuedRefs = Pick<ReusedJob, "objectId" | "avatarId" | "segmentId" | "generationId">;

/** What the handler would have answered besides the job: the row it works on. */
async function queuedJobRefs(supabase: SupabaseService, args: Record<string, unknown>): Promise<QueuedRefs> {
	const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
	const out: QueuedRefs = {};
	if (str(args.objectId)) out.objectId = str(args.objectId);
	if (str(args.avatarId)) out.avatarId = str(args.avatarId);
	const segmentId = str(args.__aiContentSegmentId);
	if (segmentId) {
		out.segmentId = segmentId;
		const { data } = await supabase
			.from("avatar_generation_segments")
			.select("generation_id")
			.eq("id", segmentId)
			.maybeSingle<{ generation_id: string | null }>();
		if (data?.generation_id) out.generationId = data.generation_id;
	}
	return out;
}

/** The earlier job for this key, or null when there is none to reuse. */
export async function findReusableJob(
	supabase: SupabaseService,
	userId: string,
	tool: string,
	key: string,
): Promise<ReusedJob | null> {
	const since = new Date(Date.now() - WINDOW_HOURS * 3_600_000).toISOString();
	const queuedAs = QUEUED_AS[tool];
	const base = supabase.from("mcp_jobs").select("id, status, result, args").eq("user_id", userId);
	const names = [tool, ...(queuedAs ? [queuedAs] : [])];
	for (const name of [...names]) if (HELD_AS[name]) names.push(HELD_AS[name]);
	const { data, error } = await (names.length > 1 ? base.in("tool", names) : base.eq("tool", tool))
		.eq("args->>idempotencyKey", key)
		.gte("created_at", since)
		.order("created_at", { ascending: false })
		.limit(1)
		.maybeSingle<{ id: string; status: string; result: unknown; args?: Record<string, unknown> | null }>();
	if (error || !data) return null;
	if (data.status === "error" || data.status === "cancelled") return null;
	const done = data.status === "done";
	// A row stored before an export or unqueued render stopped naming
	// generate_run still carries that step; replay it under today's rule.
	const result =
		done && data.result && typeof data.result === "object" && !Array.isArray(data.result)
			? withoutUnaskedPublishing(tool, data.result as Record<string, unknown>)
			: (data.result ?? null);
	const refs = queuedAs ? await queuedJobRefs(supabase, data.args ?? {}) : {};
	return {
		reused: true,
		...refs,
		jobId: data.id,
		status: done ? "done" : "running",
		done,
		result,
		nextStep: done
			? (result as { nextStep?: unknown } | null)?.nextStep
			: {
					workflow: "guided",
					step: 1,
					label: "This job was already started with the same idempotencyKey; wait for it",
					tool: "mcp_job_status",
					args: { jobId: data.id, waitMs: 55_000 },
				},
	};
}
