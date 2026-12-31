import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { BOX_SESSION_REFUSAL, isBoxSession, PERSON_ONLY_TOOLS } from "@/lib/auth/person-session";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { invokeToolForUser } from "@/lib/mcp/invoke-core";
import { withoutWorkflowStamps } from "@/lib/mcp/workflow-args";

/**
 * Cookie-authed bridge that lets the in-app AI chat run SERVER-runtime MCP
 * tools through the exact same registry as the remote MCP server. The chat is a
 * browser session authenticated with the ae_session cookie (not an API key),
 * so this endpoint resolves the user from the cookie and invokes the tool
 * handler directly (lib/mcp/invoke-core.ts), with the same argument checks
 * /api/mcp applies.
 *
 * Browser-runtime tools are enqueued the same way as the remote MCP server.
 * A long render returns { status: "running", jobId } so the chat can keep
 * answering. The open editor or a 3060 editor box finishes the file.
 *
 * A plan or free-credit refusal answers 402 with `upgrade` and a
 * `nextStep.askUser` upgrade question.
 *
 * POST /api/mcp/invoke  { tool, args }
 */

export async function POST(request: AppRequest) {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	const userId = readSessionCookie(raw);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: { tool?: string; args?: Record<string, unknown> };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	// A worker box's page runs its user's tools, but not the ones that hand back a link
	// which works on without it (lib/auth/person-session.ts).
	if (typeof body?.tool === "string" && PERSON_ONLY_TOOLS.has(body.tool) && isBoxSession(raw)) {
		return Response.json(BOX_SESSION_REFUSAL, { status: 403 });
	}

	// A HighLevel workflow's stamps are never a caller's to send (lib/mcp/workflow-args.ts). A workflow step
	// calls invokeToolForUser itself, with real ones.
	const outcome = await invokeToolForUser(userId, { ...body, args: withoutWorkflowStamps(body?.args) });
	return Response.json(outcome.body, { status: outcome.status });
}
