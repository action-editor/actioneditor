/**
 * The previewer details of a window as the baselines' items (shapes.ts
 * DetailIn), from what lib/source/vision/details.ts loadVisionWindow answers
 * (as scripts/store-baselines/rows-reader.ts detailItems has them): the rows'
 * answer and the records' (lib/source/store/readers.ts visionWindowFromStore)
 * are the same shape, so the details shadow and the baselines score both
 * with this, in one order. Pure.
 */

import { byCode } from "../read-order";
import type { DetailIn } from "./shapes";

interface WindowRows {
	faces: ReadonlyArray<{ tSec: number; box?: unknown; speaker?: number | null }>;
	objects: ReadonlyArray<{ tSec: number; label: string }>;
	text: ReadonlyArray<{ tSec: number; text?: string | null }>;
	tags: ReadonlyArray<{ tSec: number; kind: string; label: string }>;
	moments: ReadonlyArray<{ tSec: number; kind: string; caption?: string | null }>;
	appearance?: ReadonlyArray<{ tSec: number; box?: unknown }>;
}

const sorted = (items: DetailIn[]): DetailIn[] => items.sort((x, y) => byCode(x.part, y.part) || x.tSec - y.tSec || byCode(x.label ?? "", y.label ?? ""));

/** A window's rows as items: every face and look, with a box or not, as the records hold them too. */
export function detailItemsOfWindow(rows: WindowRows): DetailIn[] {
	const items: DetailIn[] = [];
	for (const f of rows.faces) items.push({ part: "face", tSec: f.tSec, label: f.speaker == null ? "" : String(f.speaker) });
	for (const o of rows.objects) items.push({ part: "object", tSec: o.tSec, label: o.label });
	for (const t of rows.text) items.push({ part: "text", tSec: t.tSec, label: t.text ?? "" });
	for (const t of rows.tags) items.push({ part: "tag", tSec: t.tSec, label: `${t.kind}:${t.label}` });
	for (const m of rows.moments) items.push({ part: "moment", tSec: m.tSec, label: `${m.kind}:${m.caption ?? ""}` });
	for (const a of rows.appearance ?? []) items.push({ part: "look", tSec: a.tSec, label: "" });
	return sorted(items);
}
