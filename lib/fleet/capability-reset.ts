/**
 * Wipe capability rows when a box is rebuilt so stale "pass" from the
 * previous image cannot schedule work. Prefetch/install re-stamps each
 * feature as it lands. prefetch_wanted is a request queue, not a probe.
 */

export const CAPABILITY_RESET_KEEP = ["prefetch_wanted"] as const;

type CapabilityClient = {
	from: (table: string) => {
		delete: () => {
			eq: (column: string, value: string) => {
				neq: (column: string, value: string) => PromiseLike<unknown>;
			};
		};
	};
};

export function imageRebuildDetected(
	previous: string | null | undefined,
	next: string | null | undefined,
): boolean {
	const incoming = (next ?? "").trim();
	if (!incoming) return false;
	const prev = (previous ?? "").trim();
	if (!prev) return true;
	return prev !== incoming;
}

export async function resetMachineCapabilities(
	supabase: CapabilityClient,
	instanceId: string,
): Promise<void> {
	await supabase
		.from("machine_capabilities")
		.delete()
		.eq("instance_id", instanceId)
		.neq("feature", "prefetch_wanted");
}
