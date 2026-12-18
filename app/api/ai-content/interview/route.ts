import type { AppRequest } from "@/src/web/http";
import { interviewJobArgs, interviewRedoArgs } from "@/lib/interview/job";
import type { InterviewJobRow } from "@/lib/interview/job";
import { getServiceSupabase } from "@/lib/supabase/service";
import { dispatchBrowserJob } from "@/lib/mcp/relay";
import { McpToolError } from "@/lib/mcp/types";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getInterviewRow, interviewRowFromRecord } from "@/lib/interview";
import { featureGateForRequest, withTrialNote } from "@/lib/plan/entitlements-read";

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const upgrade = await featureGateForRequest(request, userId, "comfy", "ai-content/interview", {
		trial: "comfy_generation",
	});
	if (upgrade) return upgrade;

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	try {
		// fromJobId + lines (or keep + beats): some lines of a finished
		// interview again, with its plate, stills and the other lines kept.
		// fromInterviewId does the same from a saved interview's last run, or
		// from one of its versions (fromVersion: that version's jobId).
		const fromInterviewId = String(body.fromInterviewId ?? "").trim();
		const fromVersion = typeof body.fromVersion === "string" ? body.fromVersion.trim() : null;
		const args = fromInterviewId
			? await interviewRedoArgs({ ...body, fromJobId: fromInterviewId }, async (id) =>
					interviewRowFromRecord(await getInterviewRow(getServiceSupabase(), userId, id), fromVersion),
				)
			: body.fromJobId
				? await interviewRedoArgs(body, async (jobId) => {
						const { data } = await getServiceSupabase()
							.from("mcp_jobs")
							.select("id, tool, status, args, result")
							.eq("id", jobId)
							.eq("user_id", userId)
							.maybeSingle();
						return (data as InterviewJobRow | null) ?? null;
					})
				: interviewJobArgs(body);
		const result = await dispatchBrowserJob({
			userId,
			tool: "editor_interview",
			args,
			handoff: true,
		});
		return withTrialNote(request, Response.json(result));
	} catch (e) {
		const status = e instanceof McpToolError ? e.status : 400;
		return Response.json(
			{ error: e instanceof Error ? e.message : "Interview failed" },
			{ status },
		);
	}
}
