import type { AppRequest } from "@/src/web/http";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { createInterview, InterviewAccessError, listInterviews } from "@/lib/interview";

function fail(e: unknown) {
	const err = e instanceof InterviewAccessError ? e : null;
	return Response.json(
		{ error: err?.message ?? (e instanceof Error ? e.message : "Failed") },
		{ status: err?.status ?? 400 },
	);
}

/** GET: this user's saved Street Interviews, newest change first. */
export async function GET() {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try {
		return Response.json({ interviews: await listInterviews(getServiceSupabase(), userId) });
	} catch (e) {
		return fail(e);
	}
}

/** POST { name, setup, jobId } or { name, fromInterviewId, version? }: a finished job, or a copy of a saved run, as a new record. */
export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const jobId = String(body.jobId ?? "").trim();
	const fromInterviewId = String(body.fromInterviewId ?? "").trim();
	if (!jobId && !fromInterviewId) {
		return Response.json({ error: "jobId names the finished interview to save, or fromInterviewId a saved one to copy." }, { status: 400 });
	}
	try {
		return Response.json(
			await createInterview(getServiceSupabase(), {
				userId,
				name: body.name,
				setup: body.setup,
				jobId,
				fromInterviewId,
				version: typeof body.version === "string" ? body.version : null,
			}),
		);
	} catch (e) {
		return fail(e);
	}
}
