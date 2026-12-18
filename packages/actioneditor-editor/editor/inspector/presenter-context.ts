/**
 * The upload and render endpoints a presenter bake needs: the host's (app or
 * HighLevel) endpoints, or none for a guest, whose work stays in the browser.
 */

import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import { getEditorHost } from "@/packages/editor-host";
import { buildFullEditorContext } from "../generate/controls";

export function buildMediaEditorContextFromUrl(): MediaEditorContext | null {
	if (typeof window === "undefined" || !getEditorHost().storage.account) return null;
	return buildFullEditorContext();
}
