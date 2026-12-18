/**
 * Our server fetches nothing from another site for an account, on any plan:
 * no feed, no web page, none of their media, and no file added by its
 * address. The owner's own tab or desktop app does (lib/rss/poll.ts,
 * lib/website/refresh.ts, lib/mcp/source-pull-local.ts), a website also their
 * own Hugging Face machine (lib/website/own-machine.ts), and that computer
 * copies the media into the owner's storage.
 */

/**
 * The note on a feed item whose media is still on the site: our server copies
 * none, the owner's own computer does at a check.
 */
export const MEDIA_COPY_NOTE = "Media not copied yet: your open Action Editor tab or the desktop app copies it into your storage at the next check.";
