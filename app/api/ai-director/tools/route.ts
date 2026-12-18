import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { directorToolCatalog, directorToolSchemaText } from "@/lib/ai-director/tool-catalog";
import { getTool } from "@/lib/mcp/registry";

/**
 * Names the director may call, or one tool's fields when `?name=` is set.
 * `&json=1` adds the tool's JSON Schema, which a browser model's decoder
 * enforces when it writes the arguments.
 */
export async function GET(request: AppRequest) {
	const cookieStore = await cookies();
	const userId = readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const name = request.nextUrl.searchParams.get("name")?.trim() ?? "";
	if (name) {
		const schema = directorToolSchemaText(name);
		if (!schema) return Response.json({ error: `No tool named ${name}` }, { status: 404 });
		if (request.nextUrl.searchParams.get("json") === "1") {
			// The decoder enforces this schema.
			return Response.json({ schema, inputSchema: getTool(name)?.inputSchema ?? null });
		}
		return Response.json({ schema });
	}
	return Response.json({ catalog: directorToolCatalog() });
}
