/**
 * The HighLevel location every account without its own falls back to: My
 * Files folders, hosted social accounts, and the CRM contact for each
 * sign-up (lib/ghl/contact-mirror.ts). Per site: `GHL_SHARED_LOCATION_ID`,
 * else the operator's setting (lib/site/settings.ts); null on a site that
 * has none. `integrations/highlevel/shared-storage.ts`, `integrations/highlevel/media-list.ts` and
 * `lib/ghl/index.ts` re-export it for their existing importers.
 */
export { isSharedGhlLocation, requireSharedGhlLocationId, sharedGhlLocationId } from "@/lib/site/settings";
