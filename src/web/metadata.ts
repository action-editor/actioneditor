import type { Metadata } from "./page-metadata";

type Meta = Record<string, string>;
type Head = { meta: Meta[]; links: Meta[] };

/**
 * A page's old `Metadata` object as a route's `head`. The pages' own
 * metadata builders (guestLandingMetadata and the like) keep working while
 * the routes move; at cutover they return `head` directly.
 */
export function headFromMetadata(input: object | null | undefined): Head {
	// The pages' builders return a Metadata (./page-metadata.ts); this reads the fields this app sets.
	const metadata = input as Metadata | null | undefined;
	const meta: Meta[] = [];
	const links: Meta[] = [];
	if (!metadata) return { meta, links };

	const title = typeof metadata.title === "string" ? metadata.title : (metadata.title?.absolute ?? metadata.title?.default);
	if (title) meta.push({ title });
	if (metadata.description) meta.push({ name: "description", content: metadata.description });

	if (typeof metadata.robots === "string") {
		meta.push({ name: "robots", content: metadata.robots });
	} else if (metadata.robots) {
		const { index, follow } = metadata.robots;
		meta.push({
			name: "robots",
			content: [index === false ? "noindex" : "index", follow === false ? "nofollow" : "follow"].join(", "),
		});
	}

	if (metadata.alternates?.canonical) links.push({ rel: "canonical", href: metadata.alternates.canonical });
	if (typeof metadata.icons?.icon === "string") {
		links.push({ rel: "icon", href: metadata.icons.icon });
	} else {
		for (const icon of metadata.icons?.icon ?? []) {
			links.push({ rel: "icon", href: icon.url, ...(icon.type ? { type: icon.type } : {}) });
		}
	}

	pushCard(meta, "og", "property", metadata.openGraph);
	pushCard(meta, "twitter", "name", metadata.twitter);
	for (const [name, content] of Object.entries(metadata.other ?? {})) meta.push({ name, content });
	return { meta, links };
}

/** Open Graph and Twitter cards: flat keys, with `images` spread into url/width/height/alt. */
function pushCard(meta: Meta[], prefix: string, attr: "property" | "name", card: Record<string, unknown> | undefined) {
	if (!card) return;
	for (const [key, value] of Object.entries(card)) {
		if (value === undefined || value === null) continue;
		if (key === "images") {
			for (const image of Array.isArray(value) ? value : [value]) {
				if (typeof image === "string") {
					meta.push({ [attr]: `${prefix}:image`, content: image });
					continue;
				}
				const { url, ...rest } = image as Record<string, unknown>;
				meta.push({ [attr]: `${prefix}:image`, content: String(url) });
				for (const [k, v] of Object.entries(rest)) {
					meta.push({ [attr]: `${prefix}:image:${k}`, content: String(v) });
				}
			}
			continue;
		}
		const name = key === "siteName" ? "site_name" : key;
		meta.push({ [attr]: `${prefix}:${name}`, content: String(value) });
	}
}
