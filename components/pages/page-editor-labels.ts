"use client";

/**
 * The block editor's words in the reader's language (editorSettings.myPage),
 * for every page whose own people edit blocks: Settings → My page, and the
 * blocks visitors add to a promotion plan.
 */

import { useTranslations } from "use-intl";
import type { PageEditorLabels } from "./page-editor";

export function usePageEditorLabels(): { labels: PageEditorLabels; translate: (path: string, fallback: string) => string } {
	const t = useTranslations("editorSettings.myPage");
	const labels: PageEditorLabels = {
		moveUp: (n) => t("editor.moveUp", { name: n }),
		moveDown: (n) => t("editor.moveDown", { name: n }),
		hide: t("editor.hide"),
		show: t("editor.show"),
		hiddenMark: t("editor.hiddenMark"),
		delete: t("editor.delete"),
		deleteAsk: (n) => t("editor.deleteAsk", { name: n }),
		deleteYes: t("editor.delete"),
		keep: t("editor.keep"),
		remove: t("editor.remove"),
		addBlock: t("editor.addBlock"),
		chooseBlock: t("editor.chooseBlock"),
		addItem: (item) => t("editor.addItem", { item }),
		item: (item, n) => t("editor.item", { item, n }),
		oneLine: t("editor.oneLine"),
		empty: t("editor.empty"),
		siteBlock: t("editor.siteBlock"),
		pickLoading: t("editor.pickLoading"),
		pickNone: t("editor.pickNone"),
		pickFilter: t("editor.pickFilter"),
		pickGone: t("editor.pickGone"),
		pickMax: (n) => t("editor.pickMax", { n }),
		pickOff: t("editor.pickOff"),
	};
	const translate = (path: string, fallback: string) => {
		const key = `blocks.${path}`;
		return t.has(key as never) ? t(key as never) : fallback;
	};
	return { labels, translate };
}
