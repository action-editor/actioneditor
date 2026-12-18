import type { EmailDeliveryReport } from "@/lib/email/send";
import { getServiceSupabase } from "@/lib/supabase/service";
import { applyTeamSeatBounce, type TeamSeatBounceOutcome, teamSeatBounceFromReport } from "@/lib/team/seat-bounce";

/**
 * An email that did not reach its reader, as the transport reports it (integrations/resend's
 * webhook). Only a team seat email means anything today: its seat may open again
 * (lib/team/seat-bounce.ts). Any other email, a sign-in code included, is ignored.
 *
 * Throws when applying it fails, so the transport delivers the report again.
 */
export async function handleEmailDeliveryReport(
	report: EmailDeliveryReport,
): Promise<{ handled: false } | { handled: true; outcome: TeamSeatBounceOutcome }> {
	const bounce = teamSeatBounceFromReport(report);
	if (!bounce) return { handled: false };
	const outcome = await applyTeamSeatBounce(getServiceSupabase(), bounce);
	return { handled: true, outcome };
}
