import type { FollowingAccountInsert } from "@/lib/types/following";
import { classifyFollowedAccount } from "@/lib/inspiration/embed-link";

export type PlatformRow = { id: string; name: string; slug: string };

const SLUG_ALIASES: Record<string, string> = {
	twitter: "x",
};

export function normalizePlatformSlug(slug: string | null | undefined): string {
	const key = (slug ?? "").trim().toLowerCase();
	return SLUG_ALIASES[key] ?? key;
}

export function resolvePlatformId(platforms: PlatformRow[], slug: string): string | null {
	const want = normalizePlatformSlug(slug);
	const row = platforms.find((p) => normalizePlatformSlug(p.slug) === want || p.slug.toLowerCase() === slug.trim().toLowerCase());
	return row?.id ?? null;
}

export type AccountFromPaste =
	| { ok: true; name: string; handle: string; platform: string; profileUrl: string; account: FollowingAccountInsert }
	| { ok: false; reason: string };

export function accountDraftFromHandleOrUrl(raw: string, platforms: PlatformRow[]): AccountFromPaste {
	const classified = classifyFollowedAccount(raw);
	if (!classified.ok) return classified;
	const platformId = resolvePlatformId(platforms, classified.platform);
	if (!platformId) {
		return { ok: false, reason: `No platform row for ${classified.platform}.` };
	}
	return {
		ok: true,
		name: classified.handle,
		handle: classified.handle,
		platform: classified.platform,
		profileUrl: classified.profileUrl,
		account: {
			platform_id: platformId,
			handle: classified.handle,
			url: classified.profileUrl,
		},
	};
}

export type LibraryItemLike = {
	id: string;
	kind: "video" | "account";
	canonical_url: string | null;
	platform: string | null;
	handle: string | null;
	thumbnail_url: string | null;
	notes: string | null;
	following_id?: string | null;
	created_at?: string;
};

export type GroupedLibraryEntry =
	| { type: "video"; item: LibraryItemLike }
	| { type: "account"; item: LibraryItemLike }
	| {
			type: "person";
			key: string;
			name: string;
			followingId: string;
			accounts: LibraryItemLike[];
	  };

export function groupLibraryItems(items: LibraryItemLike[]): GroupedLibraryEntry[] {
	const seenPeople = new Set<string>();
	const out: GroupedLibraryEntry[] = [];
	for (const item of items) {
		if (item.kind === "video") {
			out.push({ type: "video", item });
			continue;
		}
		const followingId = item.following_id ?? null;
		if (!followingId) {
			out.push({ type: "account", item });
			continue;
		}
		if (seenPeople.has(followingId)) continue;
		seenPeople.add(followingId);
		const accounts = items.filter((i) => i.kind === "account" && i.following_id === followingId);
		const name =
			accounts.find((a) => a.notes?.trim())?.notes?.trim() ||
			accounts.find((a) => a.handle?.trim())?.handle?.trim() ||
			"Creator";
		out.push({ type: "person", key: followingId, name, followingId, accounts });
	}
	return out;
}

export type EditableLibrary = { id: string; role: "owner" | "editor" | "viewer" };

export function pickDefaultLibraryId(libraries: EditableLibrary[]): string | null {
	const editable = libraries.filter((l) => l.role === "owner" || l.role === "editor");
	return editable[0]?.id ?? null;
}

const PROFILE_URL: Record<string, (handle: string) => string> = {
	tiktok: (h) => `https://www.tiktok.com/@${h}`,
	instagram: (h) => `https://www.instagram.com/${h}`,
	linkedin: (h) => `https://www.linkedin.com/in/${h}`,
	x: (h) => `https://x.com/${h}`,
	twitter: (h) => `https://x.com/${h}`,
	facebook: (h) => `https://www.facebook.com/${h}`,
	youtube: (h) => (h.startsWith("@") ? `https://www.youtube.com/${h}` : `https://www.youtube.com/@${h}`),
	threads: (h) => `https://www.threads.com/@${h}`,
	pinterest: (h) => `https://www.pinterest.com/${h}`,
	snapchat: (h) => `https://www.snapchat.com/add/${h}`,
	bluesky: (h) => `https://bsky.app/profile/${h}`,
	reddit: (h) => (h.startsWith("u/") ? `https://www.reddit.com/${h}` : `https://www.reddit.com/u/${h}`),
};

export function accountProfileUrl(platform: string | null | undefined, handle: string | null | undefined): string | null {
	const slug = normalizePlatformSlug(platform);
	const h = (handle ?? "").trim().replace(/^@+/, "");
	if (!h) return null;
	const fn = PROFILE_URL[slug];
	return fn ? fn(h) : null;
}
