/**
 * What a post says, in three layers:
 *
 *   General → platform → account
 *
 * A platform or account layer either has text of its own or none. With text,
 * its caption and hashtags replace everything above as one block (owner,
 * D1, 2026-12-01); General's later edits do not reach it. With none, it
 * shows the layer above. An empty title is the exception: titles show only on
 * some platforms, so an empty one falls through to the next layer's title.
 * Settings (privacy, first comment…) are not text and merge key by key.
 *
 * Stored as `social_meta.copy`. Rows written before it are read through
 * `readCopy`; `writeCopy` is the one writer and keeps the old keys in step
 * for code that still reads them.
 *
 * Pure and client-safe: the review card and core's resolvePost share it, so
 * what the card shows is what is posted.
 */

import { normalizePlatform } from "./types";

export interface CopyLayer {
	title?: string;
	caption?: string;
	/** Without "#". Posted as one line after the caption. */
	hashtags?: string[];
	settings?: Record<string, unknown>;
	/** Who wrote the text: a person, or AI copy. */
	by?: "person" | "ai";
	/** When the text was last changed (ISO), to tell a customized layer that General changed since. */
	updatedAt?: string;
}

export interface PostCopy {
	general: CopyLayer;
	/** By platform id ("x", "youtube"). */
	platforms?: Record<string, CopyLayer>;
	/** By connection id (user_social_connections.id). */
	accounts?: Record<string, CopyLayer>;
}

export type CopySource = "general" | "platform" | "account";

export type CopyTarget = { layer: "general" } | { layer: "platform"; platform: string } | { layer: "account"; accountId: string };

export interface ResolvedCopy {
	/** The layer the caption and hashtags came from. */
	source: CopySource;
	title: string;
	caption: string;
	hashtags: string[];
	/** The platform layer's settings with the account's on top. */
	settings: Record<string, unknown>;
}

/** A layer has text of its own: a caption, a hashtag or a title. */
export function hasOwnText(layer: CopyLayer | null | undefined): boolean {
	if (!layer) return false;
	return Boolean(layer.caption?.trim() || layer.title?.trim() || layer.hashtags?.some((t) => t.trim()));
}

/** "#a #b", "a, b" or a list: one tag each, without "#", no repeats. */
export function toTagList(value: string | readonly string[] | null | undefined): string[] {
	const raw = Array.isArray(value) ? value : String(value ?? "").split(/[\s,]+/);
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		const tag = String(item ?? "").replace(/^#+/, "").replace(/[^\p{L}\p{N}_]/gu, "");
		if (!tag || seen.has(tag.toLowerCase())) continue;
		seen.add(tag.toLowerCase());
		out.push(tag);
	}
	return out;
}

/** The text an account on a platform gets, and which layer it came from. */
export function resolveCopy(copy: PostCopy, platform: string, accountId?: string | null): ResolvedCopy {
	const p = normalizePlatform(platform);
	const platformLayer = copy.platforms?.[p];
	const accountLayer = accountId ? copy.accounts?.[accountId] : undefined;

	const source: CopySource = hasOwnText(accountLayer) ? "account" : hasOwnText(platformLayer) ? "platform" : "general";
	const block = source === "account" ? accountLayer : source === "platform" ? platformLayer : copy.general;

	const title =
		[block, accountLayer, platformLayer, copy.general].map((l) => l?.title?.trim()).find((t) => t) ?? "";

	return {
		source,
		title,
		caption: block?.caption ?? "",
		hashtags: toTagList(block?.hashtags ?? []),
		settings: { ...(platformLayer?.settings ?? {}), ...(accountLayer?.settings ?? {}) },
	};
}

/** The layer above a target: what it shows while it has no text of its own. */
export function parentSource(copy: PostCopy, target: CopyTarget, platform?: string): CopySource | null {
	if (target.layer === "general") return null;
	if (target.layer === "platform") return "general";
	return platform && hasOwnText(copy.platforms?.[normalizePlatform(platform)]) ? "platform" : "general";
}

/** A customized layer whose text is older than General's: General was edited after it was split off. */
export function staleAgainstGeneral(copy: PostCopy, layer: CopyLayer | undefined): boolean {
	if (!hasOwnText(layer) || !layer?.updatedAt || !copy.general.updatedAt) return false;
	return Date.parse(copy.general.updatedAt) > Date.parse(layer.updatedAt);
}

// ─── Old rows ────────────────────────────────────────────────────────────────

type LegacyPlatformCopy = {
	platform?: string;
	title?: string;
	youtube_title?: string;
	pinterest_title?: string;
	description?: string;
	tags?: string[];
	versions?: Array<{ title?: string; description?: string; tags?: string[] }>;
};

type LegacyAccountVariant = { description?: string; tags?: string[]; title?: string; youtube_title?: string; pinterest_title?: string };
type LegacyOverride = { content?: string; hashtags?: string; settings?: Record<string, unknown> };

function legacyBlock(entry: LegacyPlatformCopy | undefined, platform?: string): CopyLayer {
	if (!entry) return {};
	const v = entry.versions?.[0];
	const title =
		(platform === "youtube" && entry.youtube_title) || (platform === "pinterest" && entry.pinterest_title) || entry.title || v?.title || "";
	const caption = entry.description || v?.description || "";
	const hashtags = toTagList(entry.tags?.length ? entry.tags : (v?.tags ?? []));
	return clean({ title, caption, hashtags });
}

function clean(layer: CopyLayer): CopyLayer {
	const out: CopyLayer = {};
	if (layer.title?.trim()) out.title = layer.title;
	if (layer.caption?.trim()) out.caption = layer.caption;
	if (layer.hashtags?.length) out.hashtags = layer.hashtags;
	if (layer.settings && Object.keys(layer.settings).length) out.settings = layer.settings;
	if (layer.by) out.by = layer.by;
	if (layer.updatedAt) out.updatedAt = layer.updatedAt;
	return out;
}

function sameText(a: CopyLayer, b: CopyLayer): boolean {
	return (
		(a.caption ?? "") === (b.caption ?? "") &&
		(a.title ?? "") === (b.title ?? "") &&
		toTagList(a.hashtags ?? []).join(" ") === toTagList(b.hashtags ?? []).join(" ")
	);
}

/** The text fields of the old keys, to compare what writeCopy mirrored with what is stored. */
function legacyFingerprint(meta: Record<string, unknown>): string {
	const entries = (Array.isArray(meta.platforms) ? meta.platforms : []) as Array<Record<string, unknown>>;
	const perAccount = (meta.per_account ?? {}) as Record<string, Record<string, unknown>>;
	return JSON.stringify({
		p: entries.map((e) => [e?.platform ?? "", e?.title ?? "", e?.description ?? "", e?.tags ?? [], e?.youtube_title ?? "", e?.pinterest_title ?? ""]),
		a: Object.keys(perAccount)
			.sort()
			.map((id) => [id, perAccount[id]?.content ?? "", perAccount[id]?.hashtags ?? "", perAccount[id]?.settings ?? {}]),
		v: meta.account_variants ? Object.keys(meta.account_variants as object).length : 0,
		s: meta.platform_settings ?? {},
	});
}

/**
 * The stored `copy` is what the old keys say. Code that does not know the
 * layers (AI copy, older tools) still writes the old keys; when it has
 * changed them since writeCopy mirrored them, they win and the layers are
 * rebuilt from them, so nothing posts text that was replaced.
 */
export function copyIsCurrent(meta: Record<string, unknown> | null | undefined): boolean {
	if (!meta || !isPostCopy(meta.copy)) return false;
	return legacyFingerprint(writeCopy(meta, meta.copy)) === legacyFingerprint(meta);
}

/** The same JSON whatever the key order, to tell whether a writer changed the layers. */
function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	if (value && typeof value === "object") {
		const obj = value as Record<string, unknown>;
		return `{${Object.keys(obj)
			.filter((k) => obj[k] !== undefined)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value ?? null);
}

/**
 * A save of a whole social_meta, checked against what the row held. When the
 * writer changed the layers (`copy`) but sent the old keys back as they were,
 * the layers are what it meant: the old keys are rebuilt from them. Without
 * this, `settleCopy` would take the untouched old keys as the newer text and
 * drop the writer's layers. A writer that changed only the old keys (and sent
 * `copy` back unchanged) still has its old keys win in `settleCopy`.
 */
export function preferChangedCopy(
	next: Record<string, unknown>,
	stored: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
	if (!isPostCopy(next.copy) || copyIsCurrent(next)) return next;
	if (stableJson(next.copy) === stableJson(stored?.copy)) return next;
	return writeCopy(next, next.copy);
}

function isPostCopy(value: unknown): value is PostCopy {
	return Boolean(value && typeof value === "object" && (value as PostCopy).general && typeof (value as PostCopy).general === "object");
}

/**
 * A queue item's copy in layers. `social_meta.copy` when it has one; otherwise
 * built from the keys written before it: the first `platforms[]` entry is
 * General, each other entry with different text is that platform's layer,
 * `account_variants` and the reviewer's `per_account` are account layers (the
 * reviewer's wins), and `platform_settings` becomes platform settings.
 */
export function readCopy(socialMeta: Record<string, unknown> | null | undefined, clipTitle?: string | null): PostCopy {
	const meta = socialMeta ?? {};
	if (copyIsCurrent(meta)) return meta.copy as PostCopy;

	const entries = (Array.isArray(meta.platforms) ? meta.platforms : []) as LegacyPlatformCopy[];
	const first = entries[0];
	const general = legacyBlock(first);
	if (!general.caption && !general.title && clipTitle?.trim()) general.title = clipTitle.trim();

	const platforms: Record<string, CopyLayer> = {};
	for (const entry of entries) {
		const id = normalizePlatform(entry.platform);
		if (!id || id === "all") continue;
		const block = legacyBlock(entry, id);
		const generalForPlatform = legacyBlock(first, id);
		if (entry === first) {
			// General came from this entry; it needs a layer only for a platform-only title.
			if (block.title && block.title !== general.title) platforms[id] = { title: block.title };
			continue;
		}
		if (!sameText(block, generalForPlatform)) platforms[id] = block;
	}
	const settingsByPlatform = (meta.platform_settings ?? {}) as Record<string, Record<string, unknown>>;
	for (const [id, settings] of Object.entries(settingsByPlatform)) {
		if (!settings || !Object.keys(settings).length) continue;
		const p = normalizePlatform(id);
		platforms[p] = { ...(platforms[p] ?? {}), settings: { ...settings } };
	}

	const accounts: Record<string, CopyLayer> = {};
	const variants = (meta.account_variants ?? {}) as Record<string, LegacyAccountVariant>;
	for (const [id, v] of Object.entries(variants)) {
		if (!v || (!v.description && !v.tags?.length)) continue;
		accounts[id] = clean({
			title: v.youtube_title || v.pinterest_title || v.title,
			caption: v.description,
			hashtags: toTagList(v.tags ?? []),
			by: "ai",
		});
	}
	const overrides = (meta.per_account ?? {}) as Record<string, LegacyOverride>;
	for (const [id, o] of Object.entries(overrides)) {
		if (!o) continue;
		const settings = o.settings && Object.keys(o.settings).length ? { ...o.settings } : undefined;
		const title = typeof settings?.title === "string" ? settings.title : undefined;
		if (o.content?.trim()) {
			accounts[id] = clean({ title, caption: o.content, hashtags: toTagList(o.hashtags ?? ""), settings, by: "person" });
		} else if (settings) {
			accounts[id] = { ...(accounts[id] ?? {}), settings };
		}
	}

	return {
		general,
		...(Object.keys(platforms).length ? { platforms } : {}),
		...(Object.keys(accounts).length ? { accounts } : {}),
	};
}

// ─── Writing ─────────────────────────────────────────────────────────────────

/** The layer a target names, if any. */
export function layerAt(copy: PostCopy, target: CopyTarget): CopyLayer | undefined {
	if (target.layer === "general") return copy.general;
	if (target.layer === "platform") return copy.platforms?.[normalizePlatform(target.platform)];
	return copy.accounts?.[target.accountId];
}

/**
 * Set one layer's text (or remove it with `null`: the layer shows the one
 * above again). Settings passed in `patch.settings` replace that layer's
 * settings; leave them out to keep them. Returns a new PostCopy.
 */
export function setLayer(
	copy: PostCopy,
	target: CopyTarget,
	patch: CopyLayer | null,
	now: string = new Date().toISOString(),
): PostCopy {
	const next: PostCopy = {
		general: { ...copy.general },
		...(copy.platforms ? { platforms: { ...copy.platforms } } : {}),
		...(copy.accounts ? { accounts: { ...copy.accounts } } : {}),
	};
	const current = layerAt(copy, target);
	const settings = patch?.settings ?? current?.settings;
	const written: CopyLayer = patch
		? clean({
				title: patch.title,
				caption: patch.caption,
				hashtags: toTagList(patch.hashtags ?? []),
				settings,
				by: patch.by ?? "person",
				updatedAt: now,
			})
		: clean({ settings });

	if (target.layer === "general") {
		next.general = written;
		return next;
	}
	const key = target.layer === "platform" ? normalizePlatform(target.platform) : target.accountId;
	const bucket = target.layer === "platform" ? (next.platforms ??= {}) : (next.accounts ??= {});
	if (Object.keys(written).length) bucket[key] = written;
	else delete bucket[key];
	if (next.platforms && !Object.keys(next.platforms).length) delete next.platforms;
	if (next.accounts && !Object.keys(next.accounts).length) delete next.accounts;
	return next;
}

/**
 * The social_meta to store with this copy. `copy` is what core reads; the old
 * keys (`platforms`, `per_account`, `platform_settings`) are rewritten from it
 * for code that still reads them, and `account_variants` is dropped (its text
 * is in the account layers now).
 */
export function writeCopy(socialMeta: Record<string, unknown> | null | undefined, copy: PostCopy): Record<string, unknown> {
	const meta = { ...(socialMeta ?? {}) };
	meta.copy = copy;

	const oldEntries = (Array.isArray(meta.platforms) ? meta.platforms : []) as Array<Record<string, unknown>>;
	const extra = (id: string) => {
		// Keep fields the copy does not model (call_to_action, versions…) on their entry.
		const old = oldEntries.find((e) => normalizePlatform(e.platform as string) === id) ?? (id === "all" ? oldEntries[0] : undefined);
		if (!old) return {};
		const { platform: _p, title: _t, description: _d, tags: _g, youtube_title: _y, pinterest_title: _pt, ...rest } = old;
		return rest;
	};
	const entry = (id: string, layer: CopyLayer) => ({
		...extra(id),
		platform: id,
		title: layer.title ?? "",
		description: layer.caption ?? "",
		tags: layer.hashtags ?? [],
		...(id === "youtube" && layer.title ? { youtube_title: layer.title } : {}),
		...(id === "pinterest" && layer.title ? { pinterest_title: layer.title } : {}),
	});
	const firstId = normalizePlatform((oldEntries[0]?.platform as string) ?? "") || "all";
	const platformEntries = [entry(firstId === "all" || !copy.platforms?.[firstId] ? firstId : "all", copy.general)];
	for (const [id, layer] of Object.entries(copy.platforms ?? {})) {
		if (!hasOwnText(layer) || id === platformEntries[0].platform) continue;
		platformEntries.push(entry(id, layer));
	}
	meta.platforms = platformEntries;

	const perAccount: Record<string, { content?: string; hashtags?: string; settings?: Record<string, unknown> }> = {};
	for (const [id, layer] of Object.entries(copy.accounts ?? {})) {
		const settings = { ...(layer.settings ?? {}), ...(layer.title ? { title: layer.title } : {}) };
		perAccount[id] = {
			...(hasOwnText(layer) ? { content: layer.caption ?? "", hashtags: (layer.hashtags ?? []).map((t) => `#${t}`).join(" ") } : {}),
			...(Object.keys(settings).length ? { settings } : {}),
		};
	}
	if (Object.keys(perAccount).length) meta.per_account = perAccount;
	else delete meta.per_account;

	const platformSettings: Record<string, Record<string, unknown>> = {};
	for (const [id, layer] of Object.entries(copy.platforms ?? {})) {
		if (layer.settings && Object.keys(layer.settings).length) platformSettings[id] = { ...layer.settings };
	}
	if (Object.keys(platformSettings).length) meta.platform_settings = platformSettings;
	delete meta.account_variants;
	return meta;
}

/**
 * Store the layers that a social_meta written through the old keys says.
 * For writers that do not know the layers (campaign guideline checks, older
 * routes): after them, `copy` matches what posts again. A current copy, or a
 * meta with no text, is returned as is.
 */
export function settleCopy<T extends Record<string, unknown> | null | undefined>(socialMeta: T, clipTitle?: string | null): T {
	const meta = socialMeta as Record<string, unknown> | null | undefined;
	if (!meta || typeof meta !== "object" || Array.isArray(meta)) return socialMeta;
	const hasText = Array.isArray(meta.platforms) || Boolean(meta.per_account) || Boolean(meta.account_variants);
	if (!hasText || copyIsCurrent(meta)) return socialMeta;
	return writeCopy(meta, readCopy(meta, clipTitle)) as T;
}

/**
 * AI copy written over a queue item (owner, D2, 2026-12-01). The first
 * generated platform is General, each other platform whose text differs gets
 * its own layer, and per-account variants become account layers, all marked
 * `by: "ai"`. What the AI did not write stays: a person's own platform or
 * account text, and settings (privacy, first comment…).
 *
 * `onlyPlatforms`: the AI was asked for some platforms only (a person or tool
 * named them). Then each goes into its platform layer and General is kept,
 * unless the item had no text yet.
 */
export function adoptAiCopy(
	previous: Record<string, unknown> | null | undefined,
	generated: Record<string, unknown>,
	opts: { onlyPlatforms?: boolean; clipTitle?: string | null; now?: string } = {},
): Record<string, unknown> {
	const now = opts.now ?? new Date().toISOString();
	const prev = previous && typeof previous === "object" ? previous : {};
	const before = readCopy(prev, opts.clipTitle);
	const hadText = hasOwnText(before.general) || Object.values(before.platforms ?? {}).some(hasOwnText);
	const fresh = readCopy({ platforms: generated.platforms, account_variants: generated.account_variants, platform_settings: generated.platform_settings });
	const ai = (layer: CopyLayer): CopyLayer => (hasOwnText(layer) ? { ...layer, by: "ai", updatedAt: now } : layer);

	let next: PostCopy;
	if (opts.onlyPlatforms && hadText) {
		next = { ...before, ...(before.platforms ? { platforms: { ...before.platforms } } : {}) };
		const entries = (Array.isArray(generated.platforms) ? generated.platforms : []) as LegacyPlatformCopy[];
		for (const entry of entries) {
			const id = normalizePlatform(entry.platform);
			if (!id || id === "all") continue;
			const block = legacyBlock(entry, id);
			if (!hasOwnText(block)) continue;
			const settings = before.platforms?.[id]?.settings;
			(next.platforms ??= {})[id] = ai(clean({ ...block, settings }));
		}
	} else {
		next = { general: ai(fresh.general) };
		const platforms: Record<string, CopyLayer> = {};
		for (const [id, layer] of Object.entries(fresh.platforms ?? {})) platforms[id] = ai(layer);
		for (const [id, layer] of Object.entries(before.platforms ?? {})) {
			if (layer.by === "person" && hasOwnText(layer)) platforms[id] = layer;
			else if (layer.settings) platforms[id] = clean({ ...(platforms[id] ?? {}), settings: { ...(platforms[id]?.settings ?? {}), ...layer.settings } });
		}
		if (Object.keys(platforms).length) next.platforms = platforms;
	}

	const accounts: Record<string, CopyLayer> = { ...(opts.onlyPlatforms && hadText ? (before.accounts ?? {}) : {}) };
	for (const [id, layer] of Object.entries(fresh.accounts ?? {})) accounts[id] = ai(layer);
	for (const [id, layer] of Object.entries(before.accounts ?? {})) {
		if (layer.by === "person" && hasOwnText(layer)) accounts[id] = layer;
		else if (layer.settings) accounts[id] = clean({ ...(accounts[id] ?? {}), settings: { ...(accounts[id]?.settings ?? {}), ...layer.settings } });
	}
	if (Object.keys(accounts).length) next.accounts = accounts;
	else delete next.accounts;

	// Fields the layers do not model (call_to_action, versions…) stay on their platform entry.
	const merged = { ...prev, ...generated };
	if (opts.onlyPlatforms && hadText && Array.isArray(prev.platforms)) {
		const byId = new Map<string, Record<string, unknown>>();
		for (const e of prev.platforms as Array<Record<string, unknown>>) byId.set(normalizePlatform(e.platform as string), e);
		for (const e of (Array.isArray(generated.platforms) ? generated.platforms : []) as Array<Record<string, unknown>>) {
			byId.set(normalizePlatform(e.platform as string), e);
		}
		merged.platforms = [...byId.values()];
	}
	delete merged.account_variants;
	return writeCopy(merged, next);
}

