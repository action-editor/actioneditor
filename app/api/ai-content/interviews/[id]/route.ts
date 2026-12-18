import type { AppRequest } from "@/src/web/http";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import {
	deleteInterview,
	getInterviewRow,
	InterviewAccessError,
	interviewVersion,
	publicInterview,
	updateInterview,
} from "@/lib/interview";

function fail(e: unknown) {
	const err = e instanceof InterviewAccessError ? e : null;
	return Response.json(
		{ error: err?.message ?? (e instanceof Error ? e.message : "Failed") },
		{ status: err?.status ?? 400 },
	);
}

/** GET, or GET ?version=<jobId> for one of the record's earlier runs. */
export async function GET(request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	const version = String(request.nextUrl.searchParams.get("version") ?? "").trim();
	try {
		const row = await getInterviewRow(getServiceSupabase(), userId, id);
		return Response.json(version ? interviewVersion(row, version) : publicInterview(row));
	} catch (e) {
		return fail(e);
	}
}

/** PATCH { name?, setup?, jobId?, restore? }: rename, keep the edited form, take a newer finished job (the replaced run joins the versions), or restore a version by its jobId. */
export async function PATCH(request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	try {
		return Response.json(
			await updateInterview(getServiceSupabase(), { userId, id, name: body.name, setup: body.setup, jobId: body.jobId, restore: body.restore }),
		);
	} catch (e) {
		return fail(e);
	}
}

export async function DELETE(_request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	try {
		return Response.json(await deleteInterview(getServiceSupabase(), userId, id));
	} catch (e) {
		return fail(e);
	}
}
