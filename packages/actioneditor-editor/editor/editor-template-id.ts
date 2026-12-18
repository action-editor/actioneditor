import { useSyncExternalStore } from "react";
import {
	getLiveEditorTemplateId,
	subscribeLiveEditorTemplateId,
} from "./live-editor-template";

/** The template open in this editor: the live one, else the one in the address. */
export function getEditorTemplateId(): string | null {
	if (typeof window === "undefined") return null;
	const fromPath = window.location.pathname.match(/\/media\/editor\/([^/?#]+)/)?.[1] ?? null;
	return getLiveEditorTemplateId() || fromPath;
}

/** getEditorTemplateId as a hook: re-renders when the live template changes. */
export function useEditorTemplateId(): string | null {
	const liveId = useSyncExternalStore(
		subscribeLiveEditorTemplateId,
		getLiveEditorTemplateId,
		() => null,
	);
	if (typeof window === "undefined") return liveId;
	const fromPath = window.location.pathname.match(/\/media\/editor\/([^/?#]+)/)?.[1] ?? null;
	return liveId || fromPath;
}
