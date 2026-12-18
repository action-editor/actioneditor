/**
 * A clip kind's words in the person's language.
 *
 * A first-party kind's label, field labels and option labels live under
 * `inspector.clipKinds.<name>` in lib/i18n/messages, where `<name>` is the part
 * of the kind's id after the slash. Anything without a translation falls back
 * to the English the kind itself carries, so a kind with no entry still reads.
 */

import { getClipKind, type ClipKindField, type PluginClipKind } from "@actioneditor/core";
import { useTranslations } from "use-intl";
import { useMemo } from "react";
import { pluginClipKindName } from "../services/plugins/clip-kind-names";

export interface ClipKindText {
	/**
	 * The kind's name. One not registered now takes the name an installed
	 * plugin gives it (its plugin is off), or else its id.
	 */
	label(kindId: string): string;
	field(kind: PluginClipKind<any>, field: ClipKindField): string;
	option(kind: PluginClipKind<any>, field: ClipKindField, value: string, fallback: string): string;
}

/**
 * The message group of a first-party kind (`builtin/countdown` → `countdown`).
 * Null for any other owner: a desktop plugin's `plugin-…/countdown` has its
 * own words, never the built-in countdown's.
 */
const slug = (kindId: string): string | null => {
	const [owner, name] = kindId.split("/");
	return owner === "builtin" && name ? name : null;
};

export function useClipKindText(): ClipKindText {
	const t = useTranslations("inspector.clipKinds");
	return useMemo(() => {
		const say = (group: string | null, key: string, fallback: string) => {
			const full = `${group}.${key}`;
			return group !== null && t.has(full as never) ? t(full as never) : fallback;
		};
		return {
			label: (kindId) => {
				const kind = getClipKind(kindId);
				return say(slug(kindId), "label", kind?.label ?? pluginClipKindName(kindId)?.label ?? kindId);
			},
			field: (kind, field) => say(slug(kind.kind), `fields.${field.key}`, field.label),
			option: (kind, field, value, fallback) =>
				say(slug(kind.kind), `options.${field.key}.${value.replace(/[^a-z0-9]/gi, "_")}`, fallback),
		};
	}, [t]);
}
