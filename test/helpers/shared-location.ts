/**
 * The shared HighLevel location tests run with: `GHL_SHARED_LOCATION_ID` when the run sets one,
 * else a made-up id. Runtime code has no built-in id (lib/site/settings.ts sharedGhlLocationId).
 */
export const SHARED_GHL_LOCATION_ID = process.env.GHL_SHARED_LOCATION_ID?.trim() || "testSharedLocation01";
process.env.GHL_SHARED_LOCATION_ID = SHARED_GHL_LOCATION_ID;
