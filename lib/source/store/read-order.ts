/**
 * The orders the row readers and the records halves (readers.ts) both give,
 * so a records answer comes back in the rows' order without a row id. Each
 * is total over what a row is (its unique key), by code unit (the records'
 * cmpStr), never a database collation. Pure: the row readers import it
 * statically.
 */

import type { Card, Signpost } from "@/lib/cards/types";
import type { ClipLink, LinkNote } from "@/lib/clip/links/types";

export const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Signposts in kind, then key order. */
export const signpostOrder = (a: Signpost, b: Signpost): number => byCode(a.kind, b.kind) || byCode(a.key, b.key);

/** Cards by start, then end, kind and label (source_cards' unique key within a file). */
export const cardOrder = (a: Card, b: Card): number => a.t0 - b.t0 || a.t1 - b.t1 || byCode(a.kind, b.kind) || byCode(a.label ?? "", b.label ?? "");

const noteOrder = (x: LinkNote, y: LinkNote): number => byCode(x.provider, y.provider) || byCode(x.fileId, y.fileId) || x.t0 - y.t0 || x.t1 - y.t1;

/** Card links by their a end, then b end and kind (a file's card links are unique on these). */
export const cardLinkOrder = (x: ClipLink, y: ClipLink): number =>
	x.a.t0 - y.a.t0 || x.a.t1 - y.a.t1 || x.b.t0 - y.b.t0 || x.b.t1 - y.b.t1 || byCode(x.kind, y.kind);

/** Stored links strongest first, then by kind, ends and origin (clip_links' unique key, with the owner left to origin). */
export const storedLinkOrder = (x: { link: ClipLink; origin: string }, y: { link: ClipLink; origin: string }): number =>
	y.link.strength - x.link.strength ||
	byCode(x.link.kind, y.link.kind) ||
	noteOrder(x.link.a, y.link.a) ||
	noteOrder(x.link.b, y.link.b) ||
	byCode(x.origin, y.origin);
