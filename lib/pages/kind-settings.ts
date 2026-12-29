/**
 * What the site's owner sets for a kind of page: its starting layout, its locked blocks, who may make
 * one and what a page's own editors may change. Stored in `page_kinds`, one
 * row per kind the owner changed; a kind with no row uses its defaults here.
 *
 * Shared by the server (checking a save, drawing a page) and the browser (the
 * owner's kind editor, a member's editor), so nothing here reaches the
 * database.
 *
 * Two halves, kept apart for the shared feed (layered settings stage 2, not
 * built): the layout may one day come from the install this one follows; the
 * permissions are always this install's own.
 */

import { blockType, isAppBlock } from "./blocks";
import { type PageKind, sanitizePageBlocks } from "./kinds";
import { VISITOR_BLOCK_TYPES, type VisitorRules } from "./sections";
import { type PageBlock, PageInputError } from "./types";

/**
 * Who may make a page of the kind. `signed-in`: any signed-in member.
 * `products`: members holding one of `products` (this site's own Access
 * products, /admin → Access), and the site's owners. `anyone`: signed-in
 * members and guests too (stage 6): a guest gets a private edit link, and
 * the page moves to their account when they sign up (member pages only).
 */
export type CreateRule = "anyone" | "signed-in" | "products";

/**
 * For `create: "products"`, what happens to a member's page once they no
 * longer hold any of the products. `keep`: it stays up as it is; they may
 * take it down but not change it or its name. `edit`: it stays up and they
 * keep changing it (a first page still needs a product). `hide`: visitors
 * stop seeing it until they hold one again; nothing is deleted.
 */
export type LapsedRule = "keep" | "edit" | "hide";

export const LAPSED_RULES: readonly LapsedRule[] = ["keep", "edit", "hide"];

export interface KindPermissions {
	create: CreateRule;
	/** Access product ids (uuids) for `create: "products"`. */
	products: string[];
	/** A member who no longer holds one of `products`: see LapsedRule. */
	lapsed: LapsedRule;
	/** Block types a page's editors may add; the rest of the kind's types are out of their list. */
	add: string[];
	/** May delete blocks the page already has (its starting blocks, and blocks saved before). */
	remove: boolean;
	/** May change the order of the blocks the page already has. */
	reorder: boolean;
	/** May hide blocks. */
	hide: boolean;
	/**
	 * What visitors may add: on promotion plans comments, posts and ads, and
	 * blocks of their own; on member pages blocks of their own only (signed
	 * in, and only on pages whose member lets them).
	 */
	visitors: VisitorRules;
}

export interface KindSettings {
	/**
	 * The starting layout: unlocked blocks are what a new page starts with
	 * (its editors then own them); blocks with `locked` are drawn on every
	 * page of the kind, above or below the page's own blocks, and only the
	 * site's owner changes them, here, for every page at once.
	 */
	layout: PageBlock[];
	permissions: KindPermissions;
}

/** Kinds whose settings the owner edits in /admin → Pages → Page kinds. The homepage is edited directly. */
export const EDITABLE_KINDS = ["member", "promotion", "ugc"] as const;

export function kindIsEditable(id: string): boolean {
	return (EDITABLE_KINDS as readonly string[]).includes(id);
}

/** A kind's settings before the owner changes anything: as stage 2 built it. */
export function defaultKindSettings(kind: PageKind): KindSettings {
	return {
		layout: kind.sections ? kind.sections.map((s) => ({ id: s.type, type: s.type, props: {} })) : [],
		permissions: {
			create: "signed-in",
			products: [],
			lapsed: "keep",
			add: kind.blockTypes.filter((t) => !kind.required.includes(t)),
			remove: true,
			reorder: true,
			hide: true,
			// D5: comments and posts or ads, as before; no blocks of their own until the owner widens it.
			visitors: kind.id === "promotion" ? { comments: true, contentRows: true, blocks: [] } : { comments: false, contentRows: false, blocks: [] },
		},
	};
}

/**
 * A section page's order, checked: each known section once, with its shown
 * or hidden flag; a section the owner's saved order lacks (one added later)
 * comes at the end of its column, shown.
 */
function sanitizeSectionOrder(kind: PageKind, layout: unknown[]): PageBlock[] {
	const sections = kind.sections ?? [];
	const out: PageBlock[] = [];
	for (const item of layout) {
		const b = item as Record<string, unknown> | null;
		const type = typeof b?.type === "string" ? b.type : typeof b?.id === "string" ? b.id : "";
		if (!sections.some((s) => s.type === type)) throw new PageInputError(`A ${kind.name.toLowerCase()} has no section "${type}".`);
		if (out.some((o) => o.type === type)) continue;
		out.push(b?.hidden === true ? { id: type, type, props: {}, hidden: true } : { id: type, type, props: {} });
	}
	for (const s of sections) if (!out.some((o) => o.type === s.type)) out.push({ id: s.type, type: s.type, props: {} });
	return out;
}

function sanitizeVisitors(raw: unknown): VisitorRules {
	const v = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
	const blocks = Array.isArray(v.blocks) ? VISITOR_BLOCK_TYPES.filter((t) => (v.blocks as unknown[]).includes(t)) : [];
	// review is kept only when on, build only when off, so settings saved before it look the same.
	return { comments: v.comments !== false, contentRows: v.contentRows !== false, blocks, ...(v.review === true ? { review: true } : {}), ...(v.build === false ? { build: false } : {}) };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * What the owner sent for a kind, checked: the layout through the kind's own
 * block checks (locked blocks top first, then starting blocks, then bottom),
 * the permissions to known values. Throws PageInputError.
 */
export function sanitizeKindSettings(kind: PageKind, raw: unknown): KindSettings {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new PageInputError("Send the kind's layout and permissions.");
	const { layout, permissions } = raw as Record<string, unknown>;
	if (!Array.isArray(layout)) throw new PageInputError("Send the layout as a list of blocks.");
	if (kind.sections) {
		const fallback = defaultKindSettings(kind).permissions;
		const p = (permissions && typeof permissions === "object" && !Array.isArray(permissions) ? permissions : {}) as Record<string, unknown>;
		return {
			layout: sanitizeSectionOrder(kind, layout),
			permissions: { ...fallback, visitors: kind.id === "promotion" ? sanitizeVisitors(p.visitors) : fallback.visitors },
		};
	}
	const locks = new Map<string, "top" | "bottom">();
	for (const item of layout) {
		const b = item as Record<string, unknown> | null;
		if (b && typeof b.id === "string" && (b.locked === "top" || b.locked === "bottom")) locks.set(b.id, b.locked);
	}
	for (const item of layout) {
		const type = (item as Record<string, unknown> | null)?.type;
		if (typeof type === "string" && isAppBlock(type)) {
			throw new PageInputError(`A ${blockType(type)?.label.toLowerCase() ?? type} block shows one member's own things, so it can't be part of every page.`);
		}
	}
	const checked = sanitizePageBlocks(kind, layout).map((b): PageBlock => {
		const locked = locks.get(b.id);
		return locked ? { ...b, locked } : b;
	});
	const ordered = [
		...checked.filter((b) => b.locked === "top"),
		...checked.filter((b) => !b.locked),
		...checked.filter((b) => b.locked === "bottom"),
	];
	const p = (permissions && typeof permissions === "object" && !Array.isArray(permissions) ? permissions : {}) as Record<string, unknown>;
	const create: CreateRule = p.create === "products" ? "products" : p.create === "anyone" && kind.id === "member" ? "anyone" : "signed-in";
	const products = Array.isArray(p.products) ? [...new Set(p.products.filter((id): id is string => typeof id === "string" && UUID.test(id)).map((id) => id.toLowerCase()))].slice(0, 50) : [];
	if (create === "products" && products.length === 0) throw new PageInputError("Choose at least one product, or let every signed-in member make a page.");
	const lapsed: LapsedRule = LAPSED_RULES.includes(p.lapsed as LapsedRule) ? (p.lapsed as LapsedRule) : "keep";
	const addable = kind.blockTypes.filter((t) => !kind.required.includes(t));
	const add = Array.isArray(p.add) ? addable.filter((t) => (p.add as unknown[]).includes(t)) : addable;
	return {
		layout: ordered,
		permissions: {
			create,
			products,
			lapsed,
			add,
			remove: p.remove !== false,
			reorder: p.reorder !== false,
			hide: p.hide !== false,
			// Member pages take visitors' blocks (never comments or posts); none until the owner allows a type.
			visitors: kind.id === "member" ? { ...sanitizeVisitors(p.visitors), comments: false, contentRows: false } : defaultKindSettings(kind).permissions.visitors,
		},
	};
}

/** Stored settings read back: whatever no longer passes falls back to the default, never failing a page. */
export function storedKindSettings(kind: PageKind, raw: { layout?: unknown; permissions?: unknown } | null): KindSettings {
	const fallback = defaultKindSettings(kind);
	if (!raw) return fallback;
	try {
		return sanitizeKindSettings(kind, { layout: raw.layout ?? [], permissions: raw.permissions ?? fallback.permissions });
	} catch {
		try {
			return { ...fallback, layout: sanitizeKindSettings(kind, { layout: raw.layout ?? [], permissions: fallback.permissions }).layout };
		} catch {
			return fallback;
		}
	}
}

/** The locked blocks drawn above and below every page of the kind. */
export function lockedBlocks(settings: KindSettings): { above: PageBlock[]; below: PageBlock[] } {
	return {
		above: settings.layout.filter((b) => b.locked === "top"),
		below: settings.layout.filter((b) => b.locked === "bottom"),
	};
}

/** What a new page starts with: the layout's unlocked blocks. */
export function startingBlocks(settings: KindSettings): PageBlock[] {
	return settings.layout.filter((b) => !b.locked).map(({ locked: _locked, ...b }) => b);
}

/**
 * The page as visitors see it: the kind's locked blocks around the page's own.
 * A page block that shares an id with a locked one gives way to it.
 */
export function composeBlocks(settings: KindSettings, own: PageBlock[]): PageBlock[] {
	const { above, below } = lockedBlocks(settings);
	const lockedIds = new Set([...above, ...below].map((b) => b.id));
	return [...above, ...own.filter((b) => !lockedIds.has(b.id) && !b.locked), ...below];
}

/**
 * Checks a save by a page's own editor against the kind's permissions.
 * `before` is the page as it was (or, for a new page, its starting blocks);
 * `after` the blocks sent, already through sanitizePageBlocks. Blocks added
 * in this save may be removed, moved and edited freely; the rules hold for
 * blocks the page had. Locked blocks are never the editor's: any sent are
 * dropped. Throws PageInputError naming what is not allowed.
 */
export function applyEditRules(settings: KindSettings, before: PageBlock[], after: PageBlock[]): PageBlock[] {
	const { above, below } = lockedBlocks(settings);
	const lockedIds = new Set([...above, ...below].map((b) => b.id));
	const blocks = after.filter((b) => !lockedIds.has(b.id)).map(({ locked: _locked, ...b }) => b);
	const p = settings.permissions;
	const had = new Map(before.map((b) => [b.id, b]));
	const name = (type: string) => blockType(type)?.label ?? type;
	for (const b of blocks) {
		if (!had.has(b.id) && !p.add.includes(b.type)) {
			const label = name(b.type).toLowerCase();
			throw new PageInputError(`This site does not let you add ${/^[aeiou]/.test(label) ? "an" : "a"} ${label} block.`);
		}
		if (!p.hide && Boolean(b.hidden) !== Boolean(had.get(b.id)?.hidden)) throw new PageInputError("This site does not let you hide or show blocks.");
	}
	const kept = blocks.filter((b) => had.has(b.id)).map((b) => b.id);
	if (!p.remove && kept.length < had.size) {
		const gone = before.find((b) => !kept.includes(b.id));
		throw new PageInputError(`This site does not let you delete blocks (the ${name(gone?.type ?? "").toLowerCase()} block).`);
	}
	if (!p.reorder) {
		const order = before.map((b) => b.id).filter((id) => kept.includes(id));
		if (order.join() !== kept.join()) throw new PageInputError("This site does not let you move the blocks your page started with.");
	}
	return blocks;
}

/** What a page's editor may do, as its editor (components/pages/page-editor.tsx) is told. */
export interface EditRules {
	add: string[];
	remove: boolean;
	reorder: boolean;
	hide: boolean;
	/** Ids of the blocks the page had when it was opened: `remove` and `reorder` apply to these. */
	had: string[];
}

export function editRulesFor(settings: KindSettings, before: PageBlock[]): EditRules {
	const { add, remove, reorder, hide } = settings.permissions;
	return { add, remove, reorder, hide, had: before.map((b) => b.id) };
}
