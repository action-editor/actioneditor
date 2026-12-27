/**
 * The colours, font and weight a graphic has from the project's Look, and how they follow another one.
 *
 * A compiled piece says which of its paints are the Look's (`lookPaints`, graphics-recipes.ts). The
 * clip made from it keeps them on its motion entry with the value each was given. When the Look
 * changes, a paint that still has that value takes the new Look's; any other was picked by a person,
 * and stays.
 */

import type { MotionClipExt } from "@/lib/editor/extensions";
import { getGraphicKind } from "@/lib/template/components/graphics-catalog";
import { compileGraphic } from "@/lib/template/components/graphics-recipes";
import { type ClipPaint, type Look, LOOKS, type LookPaints, lookStyle, type LookValue } from "@/lib/template/components/motion";
import { usePipelineBrandGuideStore } from "../../stores/pipeline-brand-guide-store";
import { useProjectStore } from "../../stores/project-store";
import { canvasRatioFromProject, placeholderValues } from "../insert-template-component";

type Paint = NonNullable<MotionClipExt["paint"]>;
type Value = string | number;

const styleOf = (look: Look) => lookStyle(look, usePipelineBrandGuideStore.getState().effective ?? null);
const entries = <T>(of: Partial<Record<ClipPaint, T>> | undefined) => Object.entries(of ?? {}) as Array<[ClipPaint, T]>;
/** A weight comes back from a saved template as a string. */
const same = (a: Value | undefined, b: Value) => String(a).toLowerCase() === String(b).toLowerCase();

/** The paints a piece has when it is placed in this Look. */
export function paintIn(look: Look, lookPaints: LookPaints): Paint {
	const style = styleOf(look);
	return Object.fromEntries(entries(lookPaints).map(([paint, from]) => [paint, { from, value: style[from] }]));
}

function has(clipId: string, paint: ClipPaint, value: Value): boolean {
	const s = useProjectStore.getState();
	if (paint === "ink") return s.getSVGClip(clipId)?.svgContent.includes(`"${value}"`) ?? false;
	if (paint === "fill" || paint === "stroke") return same(s.getShapeClip(clipId)?.style[paint].color, value);
	return same(s.getTextClip(clipId)?.style[paint], value);
}

function give(clipId: string, paint: ClipPaint, value: Value, was: Value): void {
	const s = useProjectStore.getState();
	if (paint === "ink") {
		const drawing = s.getSVGClip(clipId)?.svgContent ?? "";
		s.updateSVGClip(clipId, { svgContent: drawing.replaceAll(`"${was}"`, `"${value}"`) });
	} else if (paint === "fill" || paint === "stroke") {
		s.updateShapeStyle(clipId, { [paint]: { color: value } } as never);
	} else {
		s.updateTextStyle(clipId, { [paint]: value } as never);
	}
}

/**
 * The paints of a part whose entry has none: placed before they were kept, or in a deck composed on
 * the server. Those its kind takes from the Look, where the part has any Look's own value for them.
 */
export function recognised(clipId: string, slug: string | undefined): Paint {
	const kind = slug ? getGraphicKind(slug) : undefined;
	if (!kind) return {};
	const styles = LOOKS.flatMap((look) => [styleOf(look), lookStyle(look)]);
	const given = (from: LookValue) => styles.map((style) => style[from]);
	const { clips } = compileGraphic({ kind: kind.slug, values: placeholderValues(kind) }, canvasRatioFromProject());
	return Object.fromEntries(
		clips.flatMap(({ lookPaints }) =>
			entries(lookPaints).flatMap(([paint, from]) => {
				const value = given(from).find((v) => has(clipId, paint, v));
				return value === undefined ? [] : [[paint, { from, value }]];
			}),
		),
	);
}

/** Paint a part of a graphic in another Look. Answers the paints its entry keeps; none for a clip no graphic made. */
export function repaint(clipId: string, entry: MotionClipExt, look: Look): Paint | undefined {
	const paint = entry.paint ?? recognised(clipId, entry.kind);
	const style = styleOf(look);
	const next: Paint = { ...paint };
	for (const [name, { from, value }] of entries(paint)) {
		const to = style[from];
		// An entry saved by a newer editor may name a value this one does not have.
		if (to === undefined || !has(clipId, name, value)) continue;
		if (!same(to, value)) give(clipId, name, to, value);
		next[name] = { from, value: to };
	}
	return Object.keys(next).length ? next : undefined;
}
