import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { CLIENT_STEPS } from "@/lib/business/client-plan";
import { listClients, mayPlanForClients, runClientStep } from "@/lib/business/client-plan-store";
import { DEFAULT_LOCALE, isLocale } from "@/lib/i18n/locales";
import { OwnKeyAccountError } from "@/lib/llm/own-keys";
import { SiteAiError } from "@/lib/site-ai";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST { id, step: "accounts" | "posts" | "plan", locale } → ClientPlans with `failed`, the accounts
 * whose posts could not be read. One step of making a client's plan, on the person's own Claude and
 * Apify keys; each takes up to a few minutes. A key that cannot be used answers `key: true`.
 */
export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = (await request.json().catch(() => null)) as { id?: unknown; step?: unknown; locale?: unknown } | null;
	const step = CLIENT_STEPS.find((s) => s === body?.step);
	if (typeof body?.id !== "string" || !/^[0-9a-f-]{36}$/i.test(body.id) || !step) return Response.json({ error: "Say which client and step." }, { status: 400 });
	const db = getServiceSupabase();
	if (!(await mayPlanForClients(db, userId))) return Response.json({ error: "Not available for this account." }, { status: 403 });
	const locale = isLocale(body.locale) ? body.locale : DEFAULT_LOCALE;
	try {
		const failed = await runClientStep(db, userId, body.id, step, new Intl.DisplayNames(["en"], { type: "language" }).of(locale) ?? "English");
		return Response.json({ ...(await listClients(db, userId)), failed });
	} catch (err) {
		// The person's own key: they are told what is wrong with it.
		if (err instanceof OwnKeyAccountError) return Response.json({ error: err.message, key: true }, { status: err.status });
		if (err instanceof SiteAiError) return Response.json({ error: err.message }, { status: err.status });
		console.warn("[business] client plan failed:", err instanceof Error ? err.message : err);
		return Response.json({ error: "The plan did not finish." }, { status: 502 });
	}
}
