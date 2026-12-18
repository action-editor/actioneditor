import { cookies } from "@/src/web/request";
import { handleExternalJobStatus } from "@/lib/generators/external-job-http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";

/**
 * Where a generation on the signed-in person's own AI account stands.
 *
 * GET → { status: "running" | "done" | "error", progress?, message?, files?, error? }
 *
 * A read of a running job asks the vendor (at most every ten seconds) and, when it has
 * finished, copies the files into the library before answering. The first-party session
 * cookie only; someone else's job is 404. The work is in lib/generators/external-job.ts.
 *
 * `jobs` is a fixed segment beside `[provider]`: Next matches a fixed segment before a
 * dynamic one, so no provider may be called `jobs` or `webhook`.
 */

// A finished job's files are copied inside the read that finds it finished.
export const maxDuration = 300;

export async function GET(_request: Request, { params }: { params: Promise<{ jobId: string }> }) {
	const { jobId } = await params;
	const cookieStore = await cookies();
	return handleExternalJobStatus(readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value), jobId);
}
