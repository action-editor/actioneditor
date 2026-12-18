/**
 * Ledger kinds of My Files results.
 *
 * Until 2026-12-15 a My Files upload went to this install's Supabase when the
 * shared HighLevel location failed (kind "ghl-fallback") or refused the type
 * ("unsupported-type"), and was moved back later. People's files are no
 * longer kept in Supabase at all: the
 * file goes to a folder the person chose in their own storage, or the upload
 * stops. Those kinds, their writer and the move back are gone.
 */

/**
 * Ledger kind of a result paid for with a free trial credit. Never counts
 * toward the account's storage: the credits already cap how many exist.
 */
export const TRIAL_OUTPUT_KIND = "trial-output";
