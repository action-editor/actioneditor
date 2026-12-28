import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { isPlaceholderAuthEmail } from "@/lib/auth/app-user";
import { activeMarketingProviders, announceGoals } from "@/lib/marketing";
import { goalsIn } from "@/lib/onboarding/goals";
import { getServiceSupabase } from "@/lib/supabase/service";
import { waitUntil } from "@/lib/util/wait-until";

/**
 * The person's goals (`users.goals`) and whether the first-visit questions were answered or
 * skipped (`users.onboarded_at`).
 *
 * GET  → { signedIn, goals, onboarded, askNewsletter }; no database read for a guest. askNewsletter:
 *      this site has a newsletter and the person has not said yes to it
 * PUT  { goals?: string[], done?: true } → { goals }; a change of goals is told to the marketing
 *      lists (lib/marketing) after the answer
 */

type Row = { email: string | null; name: string | null; goals: unknown; onboarded_at: string | null; email_opt_in: boolean | null };

function load(userId: string) {
	return getServiceSupabase()
		.from("users")
		.select("email, name, goals, onboarded_at, email_opt_in")
		.eq("id", userId)
		.maybeSingle<Row>();
}

function asksNewsletter(row: Row): boolean {
	if (row.email_opt_in === true || !row.email?.trim() || isPlaceholderAuthEmail(row.email)) return false;
	return activeMarketingProviders().some((provider) => provider.readStatus);
}

export async function GET() {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ signedIn: false, goals: [], onboarded: true });
	const { data, error } = await load(userId);
	if (error) return Response.json({ error: "Could not load your goals." }, { status: 500 });
	if (!data) return Response.json({ signedIn: false, goals: [], onboarded: true });
	return Response.json({ signedIn: true, goals: goalsIn(data.goals), onboarded: data.onboarded_at !== null, askNewsletter: asksNewsletter(data) });
}

export async function PUT(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = (await request.json().catch(() => null)) as { goals?: unknown; done?: unknown } | null;
	if (!body || (body.goals === undefined && body.done !== true)) {
		return Response.json({ error: "Nothing to save" }, { status: 400 });
	}
	if (body.goals !== undefined && !Array.isArray(body.goals)) {
		return Response.json({ error: "goals must be a list" }, { status: 400 });
	}

	const { data: before, error: readError } = await load(userId);
	if (readError) return Response.json({ error: "Could not save your goals." }, { status: 500 });
	if (!before) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const had = goalsIn(before.goals);
	const goals = body.goals === undefined ? had : goalsIn(body.goals);
	const now = new Date().toISOString();
	const { error } = await getServiceSupabase()
		.from("users")
		.update({
			...(body.goals === undefined ? {} : { goals }),
			...(body.done === true && !before.onboarded_at ? { onboarded_at: now } : {}),
			updated_at: now,
		})
		.eq("id", userId);
	if (error) return Response.json({ error: "Could not save your goals." }, { status: 500 });

	const removed = had.filter((g) => !goals.includes(g));
	if (before.email && (removed.length > 0 || goals.length > had.length)) {
		waitUntil(
			announceGoals(getServiceSupabase(), { userId, email: before.email, name: before.name }, { goals, removed, newsletter: before.email_opt_in === true }),
		);
	}
	return Response.json({ goals });
}
