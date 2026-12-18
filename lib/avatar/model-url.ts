/**
 * Where a GLB/VRM actually loads from.
 *
 * Ready Player Me blocks browser CORS, so those hosts go through
 * `/api/avatar-proxy`. Fleet meshes live on public Supabase storage
 * (`Access-Control-Allow-Origin: *`) — proxying them used to 403 because the
 * route only allowed RPM hosts, which left the object-editor preview blank.
 */

import { isHighLevelFileHost, ownSupabaseOrigins } from "@/lib/storage/urls";

const RPM_HOSTS = new Set([
	"models.readyplayer.me",
	"readyplayer.me",
	"d1a370nemizbjq.cloudfront.net",
]);

function hostnameOf(url: string): string | null {
	try {
		return new URL(url).hostname.toLowerCase();
	} catch {
		return null;
	}
}

function hostEndsWith(host: string, suffix: string): boolean {
	return host === suffix || host.endsWith(`.${suffix}`);
}

export function isReadyPlayerMeHost(host: string): boolean {
	const h = host.toLowerCase();
	if (RPM_HOSTS.has(h)) return true;
	return hostEndsWith(h, "readyplayer.me");
}

/**
 * Hosts the avatar-proxy may fetch: Ready Player Me, HighLevel's file hosts,
 * and this install's own Supabase (not every Supabase project: anyone can
 * make one and put a page in it).
 */
export function avatarProxyHostAllowed(host: string): boolean {
	const h = host.toLowerCase();
	if (isReadyPlayerMeHost(h)) return true;
	if (isHighLevelFileHost(h)) return true;
	for (const origin of ownSupabaseOrigins()) {
		if (new URL(origin).hostname === h) return true;
	}
	return false;
}

/** True when the browser cannot load this URL without the CORS hop. */
export function needsAvatarProxy(url: string): boolean {
	const host = hostnameOf(url);
	return Boolean(host && isReadyPlayerMeHost(host));
}

/** Browser fetch / GLTFLoader URL. Relative, blob, and CORS-open hosts stay as-is. */
export function resolveModelUrl(url: string): string {
	if (!url) return url;
	if (!/^https?:\/\//i.test(url)) return url;
	return needsAvatarProxy(url)
		? `/api/avatar-proxy?url=${encodeURIComponent(url)}`
		: url;
}
