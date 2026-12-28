/**
 * A person's Hugging Face Space shared with other people (`user_key_shares.share_space`,
 * lib/keys/shares.ts): who may have jobs run on it now, and whose Space a person borrows.
 *
 * A Space's page is signed in as the person whose job it runs, and its owner controls the Space, so
 * the owner could reach that person's whole account. So a Space serves another person only when its
 * owner added it to the share AND that person chose the key after reading that warning (`in_use`;
 * adding the Space puts the share out of use). Only a Space: never a pod, a Modal app, an AWS machine
 * or a desktop app. A person's own machine always comes before a borrowed one.
 *
 * Read again on every poll, call and sign-in, and a read that fails counts as not shared, so ending
 * a share stops the next job at once. A page already open there stays signed in for up to an hour
 * (lib/auth/box-session.ts), as its session is not renewed.
 *
 * Server only.
 */
import type { getServiceSupabase } from "@/lib/supabase/service";

type Db = Pick<ReturnType<typeof getServiceSupabase>, "from">;
type ShareRow = { owner_id: string; user_id: string };

async function sharesInUse(db: Db, column: "owner_id" | "user_id", ids: readonly string[]): Promise<ShareRow[]> {
	try {
		const { data, error } = await db
			.from("user_key_shares")
			.select("owner_id, user_id")
			.in(column, [...ids])
			.eq("provider", "huggingface")
			.eq("in_use", true)
			.eq("share_space", true);
		return error || !Array.isArray(data) ? [] : (data as ShareRow[]);
	} catch {
		return [];
	}
}

interface SpaceMachine {
	provider?: string | null;
	dedicatedUserId?: string | null;
	sharedWith?: readonly string[];
}

/** Puts on each Space the people it is shared with now (`sharedWith`). Other machines are left as they are. */
export async function withSpaceBorrowers<T extends SpaceMachine>(db: Db, machines: T[]): Promise<T[]> {
	const spaces = machines.filter((m) => m.provider === "hf_space" && m.dedicatedUserId);
	if (spaces.length === 0) return machines;
	const rows = await sharesInUse(db, "owner_id", [...new Set(spaces.map((m) => m.dedicatedUserId as string))]);
	for (const m of spaces) m.sharedWith = rows.filter((r) => r.owner_id === m.dedicatedUserId).map((r) => r.user_id);
	return machines;
}

/** Whose Space this person chose to have their jobs run on, or null. */
export async function borrowedSpaceOwner(db: Db, userId: string): Promise<string | null> {
	return (await sharesInUse(db, "user_id", [userId]))[0]?.owner_id ?? null;
}
