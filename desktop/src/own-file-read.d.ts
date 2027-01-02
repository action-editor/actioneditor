/**
 * Stands in for lib/storage/own-file-read.ts in the desktop type check (`paths` in
 * desktop/tsconfig.json). lib/util/url-bytes.ts loads that file only on the site's server,
 * and the bundle leaves it out as well (`external` in scripts/desktop/build-main.mjs).
 * Followed, it brings most of the site's server and the editor into this check. A
 * `declare module` in web-modules.d.ts would not stop that: the real file is still read.
 */
import type { ShareRead } from "@/lib/storage/providers/types";

export function readOwnFileAddress(url: URL): Promise<ShareRead | null | undefined>;
