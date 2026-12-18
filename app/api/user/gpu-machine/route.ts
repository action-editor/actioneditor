import { cookies } from "@/src/web/request";
import { readPersonSession } from "@/lib/auth/person-session";
import { SESSION_COOKIE } from "@/lib/ghl/sso";
import {
	deleteMachineConnection,
	getMachineConnection,
	parseMachineConnection,
	putMachineConnection,
} from "@/lib/gpu/machine-connection";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * The account's own AI Generation Machine (Settings → My GPU), lib/gpu/machine-connection.ts.
 *
 * GET    → { connection: { url, key } | null }
 * PUT    { url, key } → { ok: true }
 * DELETE → { ok: true }
 *
 * The first-party session cookie only: the answer carries the machine's key, so no
 * recorder token reads it. A guest has no account and gets 401;
 * their connection stays in their browser.
 */

// The person's own sign-in: the answer carries the machine's key, so a worker box's
// session (or a link's) reads as nobody here (lib/auth/person-session.ts).
async function sessionUser(): Promise<string | null> {
	const cookieStore = await cookies();
	return readPersonSession(cookieStore.get(SESSION_COOKIE)?.value);
}

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET() {
	const userId = await sessionUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try {
		const connection = await getMachineConnection(getServiceSupabase(), userId);
		return Response.json({ connection }, { headers: NO_STORE });
	} catch (e) {
		console.error("[gpu-machine] read failed:", e);
		return Response.json({ error: "Could not read the machine on your account" }, { status: 500 });
	}
}

export async function PUT(request: Request) {
	const userId = await sessionUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const parsed = parseMachineConnection(await request.json().catch(() => null));
	if (typeof parsed === "string") return Response.json({ error: parsed }, { status: 400 });
	try {
		await putMachineConnection(getServiceSupabase(), userId, parsed);
		return Response.json({ ok: true });
	} catch (e) {
		console.error("[gpu-machine] save failed:", e);
		return Response.json({ error: "Could not keep the machine on your account" }, { status: 500 });
	}
}

export async function DELETE() {
	const userId = await sessionUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try {
		await deleteMachineConnection(getServiceSupabase(), userId);
		return Response.json({ ok: true });
	} catch (e) {
		console.error("[gpu-machine] remove failed:", e);
		return Response.json({ error: "Could not remove the machine from your account" }, { status: 500 });
	}
}
