/**
 * useDirectorStudio — shared state/logic behind the AI chat studio surfaces.
 *
 * Every chat surface over a live editor session ([AiVideoChatInline](./AiVideoChatInline.tsx)
 * today) needs the same three things: one {@link DirectorSession} for their lifetime, the
 * editor engines initialized so the live `<Preview/>` can render, and a
 * "save to Review" handler with progress/result state. This hook centralizes all
 * of that so the two surfaces are pure layout.
 */

import { libraryTextText } from "@/lib/i18n/page-text";
import { useCallback, useEffect, useRef, useState } from "react";
import {
	DirectorSession,
	type DirectorSessionConfig,
} from "@/lib/ai-director/session";
import type { GenerateVideoTemplateResult } from "@/lib/video-template/generate-video-template";
import type { VideoTemplateProgress } from "@/lib/video-template/types";

export interface UseDirectorStudio {
	session: DirectorSession;
	engineReady: boolean;
	engineError: string | null;
	saving: boolean;
	saveProgress: VideoTemplateProgress | null;
	saveResult: { ok: boolean; message: string } | null;
	handleSave: () => Promise<void>;
}

export function useDirectorStudio(
	config: DirectorSessionConfig,
	onSaved?: (result: GenerateVideoTemplateResult) => void,
): UseDirectorStudio {
	// One session per surface lifetime.
	const sessionRef = useRef<DirectorSession | null>(null);
	if (!sessionRef.current) {
		sessionRef.current = new DirectorSession(config);
	}
	const session = sessionRef.current;

	const [engineReady, setEngineReady] = useState(false);
	const [engineError, setEngineError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const [saveProgress, setSaveProgress] = useState<VideoTemplateProgress | null>(null);
	const [saveResult, setSaveResult] = useState<{ ok: boolean; message: string } | null>(null);

	// Initialize the editor engines so the live preview can render.
	useEffect(() => {
		let cancelled = false;
		(async () => {
			try {
				const { waitForEditorReady } = await import("@/lib/editor/automation");
				await waitForEditorReady();
				if (!cancelled) setEngineReady(true);
			} catch (err) {
				if (!cancelled) setEngineError(err instanceof Error ? err.message : String(err));
			}
		})();
		return () => {
			cancelled = true;
		};
	}, []);

	const handleSave = useCallback(async () => {
		if (saving) return;
		setSaving(true);
		setSaveResult(null);
		setSaveProgress({ phase: "initializing", progress: 0, message: libraryTextText("directorStudio.preparing") });
		try {
			const res = await session.saveToReview((info) => setSaveProgress(info));
			if (res.ok) {
				setSaveResult({ ok: true, message: libraryTextText("directorStudio.saved") });
				onSaved?.(res);
			} else {
				setSaveResult({ ok: false, message: res.error || libraryTextText("directorStudio.saveFailed") });
			}
		} catch (err) {
			setSaveResult({
				ok: false,
				message: err instanceof Error ? err.message : libraryTextText("directorStudio.saveFailed"),
			});
		} finally {
			setSaving(false);
			setSaveProgress(null);
		}
	}, [saving, session, onSaved]);

	return { session, engineReady, engineError, saving, saveProgress, saveResult, handleSave };
}
