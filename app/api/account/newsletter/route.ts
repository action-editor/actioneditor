import type { AppRequest } from "@/src/web/http";
import { isPlaceholderAuthEmail } from "@/lib/auth/app-user";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { announcePlans } from "@/lib/business/plan-mail";
import { newsletterStatusForUser, setNewsletterOptIn } from "@/lib/marketing";
import { getServiceSupabase } from "@/lib/supabase/service";
import { waitUntil } from "@/lib/util/wait-until";

/**
 * The Settings "Email updates" card. GET reads consent and the newsletter
 * status on record; POST { optIn, source?: "onboarding" } records consent, tells every marketing
 * provider that is on (lib/marketing: BeeHiiv subscribes or unsubscribes,
 * HighLevel swaps its `newsletter:on|off` tag), and returns the fresh state.
 */

type UserRow = { id: string; email: string | null; name: string | null; email_opt_in: boolean | null };

async function loadUser(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
): Promise<UserRow | null> {
	const { data, error } = await supabase
		.from("users")
		.select("id, email, name, email_opt_in")
		.eq("id", userId)
		.maybeSingle();
	if (error) throw new Error(error.message);
	return (data as UserRow | null) ?? null;
}

async function shape(supabase: ReturnType<typeof getServiceSupabase>, user: UserRow | null) {
	const status = user ? await newsletterStatusForUser(supabase, user.id) : null;
	return {
		optIn: user?.email_opt_in ?? null,
		status: status?.status ?? null,
		statusAt: status?.statusAt ?? null,
	};
}

export async function GET() {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try {
		const supabase = getServiceSupabase();
		return Response.json(await shape(supabase, await loadUser(supabase, userId)));
	} catch (err) {
		return Response.json(
			{ error: err instanceof Error ? err.message : "Failed to load" },
			{ status: 500 },
		);
	}
}

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: { optIn?: unknown; source?: unknown };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	if (typeof body.optIn !== "boolean") {
		return Response.json({ error: "optIn must be true or false" }, { status: 400 });
	}

	try {
		const supabase = getServiceSupabase();
		const user = await loadUser(supabase, userId);
		if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
		const email = (user.email ?? "").trim();
		if (!email || isPlaceholderAuthEmail(email)) {
			return Response.json(
				{ error: "Add an email address to your account first." },
				{ status: 400 },
			);
		}
		// Awaited, so the answer carries the status the list now has.
		await setNewsletterOptIn(supabase, { id: user.id, email, name: user.name }, body.optIn, { source: body.source === "onboarding" ? "app" : "settings" });
		if (body.optIn) waitUntil(announcePlans(supabase, user.id));
		return Response.json(await shape(supabase, await loadUser(supabase, userId)));
	} catch (err) {
		return Response.json(
			{ error: err instanceof Error ? err.message : "Failed to save" },
			{ status: 500 },
		);
	}
}
