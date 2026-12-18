import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { handleProviderImport } from "@/lib/generators/provider-http";

/**
 * Copy one entry of the signed-in person's own AI account into their library.
 *
 * POST { kind, id, folderId? } → { ok: true, file, alreadyImported } or { ok: false, code, message, error }
 *
 * The first-party session cookie only. The file is read on the server (up to 400 MB) and uploaded
 * to the person's storage, so the run may take minutes. The work is in
 * lib/generators/provider-http.ts and lib/generators/import.ts.
 */

export const maxDuration = 300;

async function sessionUser(): Promise<string | null> {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function POST(request: Request, { params }: { params: Promise<{ provider: string }> }) {
	const { provider } = await params;
	return handleProviderImport(request, provider, await sessionUser());
}
