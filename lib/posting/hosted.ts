/**
 * Whether this install lets people post through its own accounts at a
 * publisher (the shared HighLevel location). Off unless the install turns it
 * on: people post through their own Upload-Post key or their own HighLevel
 * (owner's decision, 2026-12-01).
 *
 * Off means: no new account can be connected on the shared location, and a
 * post to an account already there is refused with a message that says where
 * to go. Reads, moves and cancels still work, so a post scheduled earlier can
 * be taken back. Accounts already connected stay listed.
 *
 * Pure and browser-safe.
 */

/** Where a person adds their own posting key or HighLevel: the editor, with Settings open at Connections. */
export const POSTING_KEYS_PATH = "/app/media?settings=connections";

export const HOSTED_POSTING_ENDED_CODE = "hosted_posting_ended";

// Not on the seam yet: this sentence names two services and their sign-up links by hand; a publisher
// added or removed is not reflected, keep in step with ALL_PUBLISHERS in lib/posting/publishers.ts.
export const HOSTED_POSTING_ENDED_MESSAGE =
	"Add your own Upload-Post key (https://upload-post.com/?ref=TDXZ8KPC), or connect your own HighLevel (https://www.gohighlevel.com/?fp_ref=actioneditor), in Settings → Keys, then choose that account. The Upload-Post link includes a coupon that saves you up to 30% off your monthly subscription. Both are affiliate links: when you sign up through them, at no extra cost to you, the commissions help pay for developing this open source software. Thank you (in advance) for using them!";

export function hostedPostingEnabled(env: Record<string, string | undefined> = process.env): boolean {
	return env.HIGHLEVEL_HOSTED_POSTING?.trim() === "1";
}
