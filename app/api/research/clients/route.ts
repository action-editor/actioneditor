import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { addClient, type ClientChange, changeClient, listClients, mayPlanForClients, removeClient } from "@/lib/business/client-plan-store";
import { SiteAiError } from "@/lib/site-ai";
import { getServiceSupabase } from "@/lib/supabase/service";

const ID = /^[0-9a-f-]{36}$/i;

/**
 * Plans the person makes for clients (lib/business/client-plan.ts). 403 for an account that may not.
 *
 * GET → ClientPlans
 * POST { name, website, accounts, industry, area } → ClientPlans with `added`, the new one's id
 * PATCH { id, name?, website?, accounts?, industry?, area?, shared? } → ClientPlans
 * DELETE { id } → ClientPlans
 *
 * A refused value answers 400 with `problem`: name, website, accounts, industry, area, pages or full.
 */
async function handle(change: (db: ReturnType<typeof getServiceSupabase>, userId: string) => Promise<object | false>): Promise<Response> {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const db = getServiceSupabase();
	if (!(await mayPlanForClients(db, userId))) return Response.json({ error: "Not available for this account." }, { status: 403 });
	try {
		const more = await change(db, userId);
		if (!more) return Response.json({ error: "No such client." }, { status: 404 });
		return Response.json({ ...(await listClients(db, userId)), ...more });
	} catch (err) {
		if (err instanceof SiteAiError) return Response.json({ error: "Not a valid client.", problem: err.message }, { status: err.status });
		throw err;
	}
}

const bodyOf = async (request: AppRequest) => ((await request.json().catch(() => null)) ?? {}) as ClientChange & { id?: unknown };
const idOf = (body: { id?: unknown }) => (typeof body.id === "string" && ID.test(body.id) ? body.id : null);

export async function GET() {
	return handle(async () => ({}));
}

export async function POST(request: AppRequest) {
	const body = await bodyOf(request);
	return handle(async (db, userId) => ({ added: await addClient(db, userId, body) }));
}

export async function PATCH(request: AppRequest) {
	const body = await bodyOf(request);
	const id = idOf(body);
	return handle(async (db, userId) => id !== null && (await changeClient(db, userId, id, body)) && {});
}

export async function DELETE(request: AppRequest) {
	const id = idOf(await bodyOf(request));
	return handle(async (db, userId) => id !== null && (await removeClient(db, userId, id)) && {});
}
