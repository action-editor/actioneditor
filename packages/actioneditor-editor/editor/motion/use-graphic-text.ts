/**
 * The Motion graphics panel's words for a kind, in the person's language. The
 * catalog (lib/template/components/graphics-catalog.ts) stays English because
 * the MCP server and the AI Director read it, so built-in kinds are translated
 * here by slug, falling back to the catalog's English. A kind someone saved
 * (Mine, Team) shows the name it was saved with.
 */

import { useFormatter, useTranslations } from "use-intl";
import { useCallback, useMemo } from "react";
import type { ClickValues, GraphicFormField, PanelKind } from "./panel-model";

type KindRef = Pick<PanelKind, "slug" | "name" | "description"> & { builtin?: boolean };

export function useGraphicText() {
	const t = useTranslations("graphicsCatalog");
	const format = useFormatter();

	const has = useCallback((key: string) => t.has(key as never), [t]);
	const text = useCallback((key: string, values?: Record<string, string>) => t(key as never, values as never), [t]);

	const name = useCallback(
		(kind: KindRef) => (kind.builtin !== false && has(`kinds.${kind.slug}.name`) ? text(`kinds.${kind.slug}.name`) : kind.name),
		[has, text],
	);
	const description = useCallback(
		(kind: KindRef) =>
			kind.builtin !== false && has(`kinds.${kind.slug}.description`)
				? text(`kinds.${kind.slug}.description`)
				: kind.description,
		[has, text],
	);
	const fieldLabel = useCallback(
		(field: Pick<GraphicFormField, "key" | "label">) =>
			has(`form.fields.${field.key}`) ? text(`form.fields.${field.key}`) : field.label,
		[has, text],
	);
	/** The placeholder a field shows: the kind's own hint, "One per line" for a list, or none. */
	const placeholder = useCallback(
		(kind: KindRef, field: GraphicFormField) => {
			if (!field.placeholder) return undefined;
			const key = `kinds.${kind.slug}.hints.${field.key}`;
			if (kind.builtin !== false && has(key)) return text(key);
			if (field.placeholder === "One per line") return text("form.onePerLine");
			return field.placeholder;
		},
		[has, text],
	);
	const choice = useCallback(
		(value: string) =>
			has(`form.choices.${value}`) ? text(`form.choices.${value}`) : value.charAt(0).toUpperCase() + value.slice(1),
		[has, text],
	);
	/** What a failed click or form says, from the reason the pure model gives. */
	const clickError = useCallback(
		(kind: KindRef & Pick<PanelKind, "slots">, failure: Extract<ClickValues, { ok: false }>, fields: GraphicFormField[]) => {
			if (failure.reason === "no-media") return text("form.errors.noMedia", { name: name(kind) });
			const field = fields.find((f) => f.key === failure.field);
			if (!field) return failure.message;
			const label = fieldLabel(field);
			if (failure.reason === "missing") return text("form.errors.missing", { field: label });
			if (field.choices.length === 0) return text("form.errors.invalid", { field: label });
			return text("form.errors.invalidWithChoices", {
				field: label,
				choices: format.list(
					field.choices.map((c) => choice(c).toLowerCase()),
					{ type: "disjunction" },
				),
			});
		},
		[text, name, fieldLabel, choice, format],
	);

	return useMemo(
		() => ({ t, name, description, fieldLabel, placeholder, choice, clickError }),
		[t, name, description, fieldLabel, placeholder, choice, clickError],
	);
}
