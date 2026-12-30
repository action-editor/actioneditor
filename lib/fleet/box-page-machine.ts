import { machineMayServeUser, type OwnerMachine } from "@/lib/fleet/machine-owner";
import { withSpaceBorrowers } from "@/lib/fleet/shared-space";
import { rentalIsOver } from "@/lib/fleet/worker-auth";
import { getServiceSupabase } from "@/lib/supabase/service";

type MachineRow = { provider?: unknown; dedicated_user_id?: unknown; status?: unknown; enabled?: unknown };

/**
 * Whether the machine a worker token was minted for may hold its user's session: a
 * person's own machine only its owner, an operator box dedicated to someone only that
 * person or a session pinned to it (lib/fleet/machine-owner.ts). A machine with no row is
 * judged by its id alone (a `gpu-aws-…` / `gpu-desktop-…` id is a person's own).
 *
 * Asked when the page signs in (`/worker/authorize`) and again each time its session is
 * written for another hour (lib/auth/box-session.ts, `POST /api/presence`). A machine that
 * was given back is refused both times (`rentalIsOver`): a link it still has opens nothing,
 * and its page keeps no session. The second time (`stillInFleet`) any machine marked
 * terminated is refused. False when the fleet table cannot be read: a sign-in is refused,
 * and a renewal is tried again on the page's next call a minute later.
 */
export async function machineMayHoldSession(
	instanceId: string,
	userId: string,
	opts: { stillInFleet?: boolean } = {},
): Promise<boolean> {
	let row: MachineRow | null = null;
	try {
		const { data, error } = await getServiceSupabase()
			.from("worker_instances")
			.select("provider, dedicated_user_id, status, enabled")
			.eq("instance_id", instanceId)
			.maybeSingle();
		if (error) return false;
		row = data as MachineRow | null;
	} catch {
		return false;
	}
	if (rentalIsOver(row) || (opts.stillInFleet && row?.status === "terminated")) return false;
	const machine: OwnerMachine = {
		instanceId,
		provider: typeof row?.provider === "string" ? row.provider : null,
		dedicatedUserId: typeof row?.dedicated_user_id === "string" ? row.dedicated_user_id : null,
	};
	if (machine.dedicatedUserId !== userId) await withSpaceBorrowers(getServiceSupabase(), [machine]);
	return machineMayServeUser(
		machine,
		userId,
		// The app minted this URL for this very box (a session or a fleet test
		// pinned to it): an operator box may hold it. A person's own machine never
		// serves anyone but its owner, pinned or not, and the people a Space is
		// shared with now: ending the share ends the next renewal.
		// A HighLevel workflow Space is handed such a URL only for a user whose
		// workflow job the claim route gave it (app/api/worker/pending/route.ts).
		{ pinnedHere: true, workflowHere: true },
	);
}
