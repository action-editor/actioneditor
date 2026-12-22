import type { SupabaseClient } from "@supabase/supabase-js";
import {
	AFFILIATE_LINK_COLUMNS,
	type AffiliateLandingPage,
	presentAffiliateLink,
} from "@/lib/affiliate-links/link-fields";

type PageInput = { id: string | null; label: string; url: string };

export async function replaceAffiliatePages(
	supabase: SupabaseClient,
	affiliateLinkId: string,
	pages: PageInput[],
): Promise<{ error: string | null }> {
	const { data: existing, error: readError } = await supabase
		.from("affiliate_link_pages")
		.select("id")
		.eq("affiliate_link_id", affiliateLinkId);
	if (readError) return { error: readError.message };

	const keep = new Set(pages.map((page) => page.id).filter((id): id is string => Boolean(id)));
	const remove = (existing ?? [])
		.map((row) => String((row as { id: string }).id))
		.filter((id) => !keep.has(id));
	if (remove.length > 0) {
		const { error } = await supabase.from("affiliate_link_pages").delete().in("id", remove);
		if (error) return { error: error.message };
	}

	for (let i = 0; i < pages.length; i++) {
		const page = pages[i];
		if (!page) continue;
		if (page.id && keep.has(page.id)) {
			const { error } = await supabase
				.from("affiliate_link_pages")
				.update({ label: page.label, url: page.url, position: i })
				.eq("id", page.id)
				.eq("affiliate_link_id", affiliateLinkId);
			if (error) return { error: error.message };
			continue;
		}
		const { error } = await supabase.from("affiliate_link_pages").insert({
			affiliate_link_id: affiliateLinkId,
			label: page.label,
			url: page.url,
			position: i,
		});
		if (error) return { error: error.message };
	}
	return { error: null };
}

export async function attachAffiliatePages(
	supabase: SupabaseClient,
	rows: Record<string, unknown>[],
) {
	const ids = rows.map((row) => String(row.id ?? "")).filter(Boolean);
	const pagesByLink = new Map<string, AffiliateLandingPage[]>();
	if (ids.length > 0) {
		const { data, error } = await supabase
			.from("affiliate_link_pages")
			.select("id, affiliate_link_id, label, url, position")
			.in("affiliate_link_id", ids)
			.order("position", { ascending: true });
		if (error) return { error: error.message, links: [] as ReturnType<typeof presentAffiliateLink>[] };
		for (const row of data ?? []) {
			const linkId = String((row as { affiliate_link_id: string }).affiliate_link_id);
			const list = pagesByLink.get(linkId) ?? [];
			list.push({
				id: String((row as { id: string }).id),
				label: String((row as { label: string }).label ?? ""),
				url: String((row as { url: string }).url ?? ""),
			});
			pagesByLink.set(linkId, list);
		}
	}
	return {
		error: null,
		links: rows.map((row) => presentAffiliateLink(row, pagesByLink.get(String(row.id ?? "")) ?? [])),
	};
}

export async function loadAffiliateLink(
	supabase: SupabaseClient,
	id: string,
) {
	const { data, error } = await supabase
		.from("affiliate_links")
		.select(AFFILIATE_LINK_COLUMNS)
		.eq("id", id)
		.maybeSingle();
	if (error || !data) return { error: error?.message ?? "Not found", link: null };
	const attached = await attachAffiliatePages(supabase, [data as Record<string, unknown>]);
	if (attached.error) return { error: attached.error, link: null };
	return { error: null, link: attached.links[0] ?? null };
}
