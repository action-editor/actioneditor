import { cookies } from "@/src/web/request";
import { handleMyExternalJobs } from "@/lib/generators/external-job-http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";

/**
 * The signed-in person's open page asks about their own jobs on their own AI accounts
 * (HeyGen, Higgsfield).
 *
 * POST → { running: [{ id, provider, tool }], settled, nextCheckMs }
 *
 * Each running job that is due is asked about at its vendor with its owner's key (at most three
 * a call), and a finished one is saved to the library. The page calls this only while it knows
 * of a running job (app/(workspace)/workspace/external-jobs-watcher.tsx), and stops when
 * `nextCheckMs` is null. The first-party session cookie only. The work is in
 * lib/generators/external-job.ts.
 *
 * `mine` is a fixed segment beside `[jobId]`, which only ever matches a uuid.
 */

// A finished job's files are copied inside the call that finds it finished.
export const maxDuration = 300;

export async function POST() {
	const cookieStore = await cookies();
	return handleMyExternalJobs(readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value));
}
