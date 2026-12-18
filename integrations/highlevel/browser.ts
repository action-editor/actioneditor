/**
 * HighLevel's browser-safe surface: what core code that also runs in a tab
 * needs (lib/media/access.ts, lib/storage/usage.ts, lib/source/identity-write.ts). The other file core may
 * import besides ./index.ts, which loads HighLevel's server code. Nothing here
 * may import Node-only code: `pnpm check:client` fails on it.
 */
export { GHL_MAX_UPLOAD_BYTES, ghlUploadVerdict, type GhlUploadVerdict, isGhlSupportedUpload } from "./media-types";
export {
	askOwnLocations,
	LIVE_SAVE_BUDGET,
	LIVE_SAVE_DEADLINE_MS,
	type OwnLocation,
	type OwnLocationsAnswer,
} from "./own-location-files";
export { type OwnSharedStorageWalk, type SharedWalkDeps, walkOwnSharedStorage } from "./shared-walk";
