import { approvedHelpFacts } from "@/lib/help/learned-store";

/**
 * GET /api/help/facts: the help facts the site owner approved in admin →
 * Questions, for the AI Director in a
 * signed-in editor. Public text the owner approved, nothing about who asked.
 * Guest pages carry the same list in the page instead.
 */
export async function GET() {
	return Response.json({ facts: await approvedHelpFacts() }, { headers: { "Cache-Control": "public, max-age=60" } });
}
