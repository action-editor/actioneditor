/**
 * A page's stored blocks (lib/pages/types.ts PageBlock) to the data the Puck
 * visual editor edits, and back (components/pages/puck-page-editor.tsx).
 * Pure: the server never sees Puck's shape. What is saved is still the block
 * list, checked by sanitizePageBlocks; public pages are still drawn by
 * components/pages/block-views.tsx, never by Puck.
 *
 * Lossless both ways: a block's props travel as Puck props beside Puck's `id`;
 * `hidden` and `locked` travel as `_hidden` (always there on a known block, so
 * "Shown" reads as chosen) and `_locked`; a type this editor
 * doesn't know travels whole inside a placeholder component. Ids Puck makes
 * for new or duplicated blocks ("text-<uuid>") don't fit a block id, so they
 * become `<type>-<hash>`: the same Puck id always gives the same block id.
 */

import type { PageBlock, PageProps } from "./types";

/** The Puck component a block of an unknown type is kept in. */
export const UNKNOWN_COMPONENT = "_unknown";
export const HIDDEN_PROP = "_hidden";
const LOCKED_PROP = "_locked";

const BLOCK_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Puck's own shapes, as much of them as this needs (Data, ComponentData in @puckeditor/core). */
export interface PuckItem {
	type: string;
	props: { id: string; [key: string]: unknown };
	readOnly?: Record<string, boolean>;
}

export interface PuckPageData {
	root: { props?: Record<string, unknown> };
	content: PuckItem[];
	zones?: Record<string, PuckItem[]>;
}

export function blocksToPuck(blocks: readonly PageBlock[], known: (type: string) => boolean): PuckPageData {
	return {
		root: { props: {} },
		content: blocks.map((block) => {
			const marks = {
				...(block.hidden ? { [HIDDEN_PROP]: true } : {}),
				...(block.locked ? { [LOCKED_PROP]: block.locked } : {}),
			};
			return known(block.type)
				? { type: block.type, props: { ...block.props, [HIDDEN_PROP]: block.hidden === true, ...marks, id: block.id } }
				: { type: UNKNOWN_COMPONENT, props: { id: block.id, _type: block.type, _props: block.props, ...marks } };
		}),
	};
}

/** A short hash of a Puck id (FNV-1a), so the block id it gets is always the same. */
function hash(text: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0).toString(36).padStart(7, "0");
}

function blockId(puckId: string, type: string, taken: Set<string>): string {
	if (BLOCK_ID.test(puckId) && !taken.has(puckId)) return puckId;
	const base = type.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+/, "").slice(0, 30) || "block";
	let id = `${base}-${hash(puckId)}`;
	for (let n = 2; taken.has(id); n++) id = `${base}-${hash(`${puckId}#${n}`)}`;
	return id;
}

export function puckToBlocks(data: PuckPageData): PageBlock[] {
	const taken = new Set<string>();
	// Ids that are already block ids keep them, whatever their place.
	for (const item of data.content) if (BLOCK_ID.test(item.props.id)) taken.add(item.props.id);
	const seen = new Set<string>();
	return data.content.map((item) => {
		const { id: puckId, [HIDDEN_PROP]: hidden, [LOCKED_PROP]: locked, ...rest } = item.props;
		let id: string;
		if (BLOCK_ID.test(puckId) && !seen.has(puckId)) id = puckId;
		else {
			id = blockId(`${puckId}`, item.type === UNKNOWN_COMPONENT ? String(rest._type) : item.type, taken);
			taken.add(id);
		}
		seen.add(id);
		const unknown = item.type === UNKNOWN_COMPONENT;
		const type = unknown ? String(rest._type) : item.type;
		const props = (unknown ? (rest._props ?? {}) : rest) as PageProps;
		return {
			id,
			type,
			props,
			...(hidden === true ? { hidden: true } : {}),
			...(locked === "top" || locked === "bottom" ? { locked } : {}),
		};
	});
}
