import type { AppRequest } from "@/src/web/http";
import { siteOwnerForRequest } from "@/lib/site/owner";
import { deleteHelpFact, LearningError, updateHelpFact } from "../learning";

/**
 * Admin → Questions: change or delete a learned help fact (site owner only).
 *
 * PATCH { id, question?, answer?, matchWords?, status? } — returns { fact }.
 *   status "approved" puts it in the Director's answers; "suggested" takes it out.
 * DELETE ?id=… — removes it.
 */
export async function PATCH(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const body = (await request.json().catch(() => null)) as ({ id?: unknown } & Record<string, unknown>) | null;
	if (typeof body?.id !== "string" || !body.id) return Response.json({ error: "Say which fact." }, { status: 400 });
	try {
		return Response.json({
			fact: await updateHelpFact(body.id, {
				question: body.question,
				answer: body.answer,
				matchWords: body.matchWords,
				status: body.status,
			}),
		});
	} catch (err) {
		if (err instanceof LearningError) return Response.json({ error: err.message }, { status: err.status });
		throw err;
	}
}

export async function DELETE(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const id = request.nextUrl.searchParams.get("id");
	if (!id) return Response.json({ error: "Say which fact." }, { status: 400 });
	await deleteHelpFact(id);
	return Response.json({ ok: true });
}
