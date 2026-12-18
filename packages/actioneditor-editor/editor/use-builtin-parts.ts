/**
 * Hooks over the built-in parts a plugin has hidden
 * (services/plugins/builtins.ts) and the side-panel registry
 * (./panel-registry.ts). The rules themselves are pure, in ./builtin-parts.ts.
 * A component asks these hooks and the gates there; it does not import
 * services/plugins/builtins.ts and test the set itself.
 */
import { useCallback, useSyncExternalStore } from "react";
import { useTranslations } from "use-intl";
import { useHiddenBuiltins } from "../services/plugins/builtins";
import { type BuiltinPartFamily, builtinPart, isPartHidden } from "./builtin-parts";
import { listSidePanels, type SidePanelDescriptor, type SidePanelPlacement, subscribeSidePanels } from "./panel-registry";

/**
 * Every part a plugin has hidden. Read it through `isPartHidden` /
 * `isPanelHidden` (builtin-parts.ts), which keep the Plugins tab in.
 */
export function useHiddenParts(): ReadonlySet<string> {
	return useHiddenBuiltins();
}

/** Whether one part is hidden now. */
export function usePartHidden(family: BuiltinPartFamily, id: string): boolean {
	return isPartHidden(builtinPart(family, id), useHiddenBuiltins());
}

/**
 * The registered side panels (of one placement when given), in order; redraws when the
 * registry changes. The server reads the same list: the built-ins register
 * when their file loads, on either side.
 */
export function useSidePanels(placement?: SidePanelPlacement): readonly SidePanelDescriptor[] {
	return useSyncExternalStore(
		subscribeSidePanels,
		() => listSidePanels(placement),
		() => listSidePanels(placement),
	);
}

/**
 * A panel's name in the reader's language: its phone `label` when `short`,
 * else the message at `titleKey`, else its English `title`.
 */
export function usePanelTitle(): (panel: Pick<SidePanelDescriptor, "title" | "titleKey" | "phone">, short?: boolean) => string {
	// The keys name any message file (`<file>.<path>`), so they are read from the root.
	const t = useTranslations() as unknown as { (key: string): string; has: (key: string) => boolean };
	return useCallback(
		(panel, short = false) => {
			if (short && panel.phone?.label) return panel.phone.label;
			return panel.titleKey && t.has(panel.titleKey) ? t(panel.titleKey) : panel.title;
		},
		[t],
	);
}
