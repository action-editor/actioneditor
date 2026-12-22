"use client";

/**
 * Which storyline this AI Scene belongs to, and the way to switch it.
 *
 * Generating a scene has always created a storyline server-side and stamped its
 * id onto the recipe, but nothing ever showed that — so the editor accumulated
 * auto-named storylines you could neither see nor choose between. This is the
 * same list Generate Video reads (`/api/storylines`), so the two cannot
 * disagree about what exists.
 *
 * Picking one loads it: its rendered takes land as a new AI Scene after this
 * one, bound to that storyline, and the selection moves there. It is additive
 * on purpose — replacing the scene under the cursor would throw away work to
 * answer what reads like a navigation gesture. A storyline with nothing
 * rendered yet has no takes to place, so that case retargets this scene
 * instead and says so.
 *
 * Renames commit on blur or Enter rather than on a timer: this section unmounts
 * every time the selection changes, which a debounce would routinely lose.
 */

import { Loader2, Plus, Trash2 } from "lucide-react";
import { askConfirm } from "@/lib/editor/web-confirm";
import { useTranslations } from "use-intl";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { SceneLine } from "@/lib/ai-content/storyboard";
import { groupSpan } from "@/lib/ai-scene/group";
import type { AiSceneExt } from "@/lib/editor/extensions";
import { canEditStoryline, type StorylineRole } from "@/lib/storyline/access";
import {
	hopFromStorylineScene,
	type ImportedHop,
	importAiSceneFromHops,
	patchAiSceneMeta,
	placementTime,
	sceneHopTimings,
	sceneTrackId,
} from "../../services/ai-scene-actions";
import { getEditorHost } from "@/packages/editor-host";
import { localStorylineFetch, storylineFetch } from "../../services/local-storylines";
import { toast } from "../../stores/notification-store";
import { useUIStore } from "../../stores/ui-store";

const labelCls =
	"text-9px font-medium uppercase tracking-wider text-text-muted";

type StorylineListItem = {
	id: string;
	name: string;
	shared?: boolean;
	role?: StorylineRole;
};

/** One hydrated scene row, as `/api/storylines/[id]` returns it. */
type PackScene = {
	id: string;
	sortOrder: number;
	motionPrompt?: string;
	durationSec?: number;
	lines?: SceneLine[];
	startFrameUrl?: string | null;
	endFrameUrl?: string | null;
	lastFrameUrl?: string | null;
	currentSegmentId?: string | null;
	outputUrl?: string | null;
};

type HydratedPack = {
	storyline: {
		id: string;
		name: string;
		layout?: "shared_scene" | "alternate";
		selectedAvatars?: Record<string, string>;
		selectedObjects?: Record<string, string>;
		selected_avatars?: Record<string, string>;
		selected_objects?: Record<string, string>;
	};
	role?: StorylineRole;
	scenes?: PackScene[];
	generationId?: string | null;
	error?: string;
};

export const StorylineField: React.FC<{
	sceneId: string;
	scene: AiSceneExt;
}> = ({ sceneId, scene }) => {
	const t = useTranslations("inspectorSections.storylineField");
	const select = useUIStore((s) => s.select);
	const currentId = scene.sourceStorylineId ?? null;

	const [storylines, setStorylines] = useState<StorylineListItem[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [name, setName] = useState("");
	/** The last name we know the server has, so blur can skip a no-op PATCH. */
	const savedNameRef = useRef("");

	const current = storylines.find((s) => s.id === currentId) ?? null;
	const role: StorylineRole = current?.role ?? "owner";
	const editable = canEditStoryline(role);

	const refresh = useCallback(async () => {
		// A guest's storylines, and an account's on a pipeline kept on this device, live in
		// this browser (services/local-storylines.ts): list them beside the account's own.
		const kept = await localStorylineFetch("/api/storylines", { credentials: "include" })
			.then(async (r) => (r.ok ? ((await r.json()) as { storylines?: StorylineListItem[] }).storylines ?? [] : []))
			.catch(() => [] as StorylineListItem[]);
		let own: StorylineListItem[] = [];
		if (getEditorHost().libraries.account) {
			const res = await fetch("/api/storylines", { credentials: "include" });
			if (res.ok) own = ((await res.json()) as { storylines?: StorylineListItem[] }).storylines ?? [];
		}
		const json = { storylines: [...kept, ...own] };
		setStorylines(json.storylines);
		return json;
	}, []);

	useEffect(() => {
		void refresh().catch(() => {
			/* the picker is not worth an error banner on mount */
		});
	}, [refresh]);

	// Follow the bound storyline's name, including when a generate run creates
	// one and stamps it on while this section is open.
	useEffect(() => {
		const next = current?.name ?? "";
		setName(next);
		savedNameRef.current = next;
	}, [current?.name]);

	const openStoryline = useCallback(
		async (id: string) => {
			setBusy(true);
			setError(null);
			try {
				const res = await storylineFetch(`/api/storylines/${encodeURIComponent(id)}`, {
					credentials: "include",
				});
				const pack = (await res.json()) as HydratedPack;
				if (!res.ok) {
					throw new Error(pack.error || t("loadFailed"));
				}
				const selectedAvatars =
					pack.storyline.selectedAvatars ??
					pack.storyline.selected_avatars ??
					{};
				const selectedObjects =
					pack.storyline.selectedObjects ??
					pack.storyline.selected_objects ??
					{};
				const layout = pack.storyline.layout;
				const generationId = pack.generationId ?? undefined;

				const hops = [...(pack.scenes ?? [])]
					.sort((a, b) => a.sortOrder - b.sortOrder)
					.map(hopFromStorylineScene)
					.filter((hop): hop is ImportedHop => hop !== null);

				// Nothing rendered means nothing to place, so the pick can only be a
				// change of where this scene's next generation is filed.
				if (hops.length === 0) {
					patchAiSceneMeta(sceneId, {
						sourceStorylineId: id,
						sourceGenerationId: generationId,
						...(Object.keys(selectedAvatars).length ? { selectedAvatars } : {}),
						...(Object.keys(selectedObjects).length ? { selectedObjects } : {}),
						...(layout ? { layout } : {}),
					});
					toast.info(
						t("nothingRendered"),
						t("nothingRenderedBody"),
					);
					return;
				}

				const trackId = sceneTrackId(scene) ?? undefined;
				const span = groupSpan(sceneHopTimings(scene));
				const after = span?.end ?? 0;
				const startTime = trackId
					? placementTime(trackId, after, new Set(scene.clipIds))
					: after;

				const { clipIds } = await importAiSceneFromHops({
					hops,
					trackId,
					startTime,
					selectedAvatars,
					selectedObjects,
					layout,
					sourceStorylineId: id,
					sourceGenerationId: generationId,
				});
				if (clipIds[0]) select({ type: "clip", id: clipIds[0] });
				toast.success(
					pack.storyline.name || t("fallbackName"),
					t("placed", { count: hops.length, time: startTime.toFixed(1) }),
				);
			} catch (e) {
				setError(e instanceof Error ? e.message : t("loadFailedShort"));
			} finally {
				setBusy(false);
			}
		},
		[scene, sceneId, select, t],
	);

	const createStoryline = useCallback(async () => {
		setBusy(true);
		setError(null);
		try {
			// Made where this scene's storyline is kept: next to a kept one, in this browser.
			const keptHere = !getEditorHost().libraries.account || /^lstory_/.test(currentId ?? "");
			const res = await (keptHere ? localStorylineFetch : fetch)("/api/storylines", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: "Untitled storyline" }),
			});
			const pack = (await res.json()) as HydratedPack;
			if (!res.ok) {
				throw new Error(pack.error || t("createFailed"));
			}
			// Bind this scene to the empty storyline rather than placing anything:
			// a fresh one has no takes, and its point is to be generated into.
			patchAiSceneMeta(sceneId, {
				sourceStorylineId: pack.storyline.id,
				sourceGenerationId: undefined,
			});
			await refresh();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("createFailed"));
		} finally {
			setBusy(false);
		}
	}, [currentId, refresh, sceneId, t]);

	const deleteStoryline = useCallback(async () => {
		if (!currentId || role !== "owner") return;
		if (
			!(await askConfirm(
				t("confirmDelete", { name: name || t("thisStoryline") }),
				"delete",
			))
		) {
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const res = await storylineFetch(
				`/api/storylines/${encodeURIComponent(currentId)}`,
				{ method: "DELETE", credentials: "include" },
			);
			const json = (await res.json()) as { error?: string };
			if (!res.ok) throw new Error(json.error || t("deleteFailed"));
			patchAiSceneMeta(sceneId, { sourceStorylineId: undefined });
			await refresh();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("deleteFailed"));
		} finally {
			setBusy(false);
		}
	}, [currentId, name, refresh, role, sceneId, t]);

	const commitName = useCallback(async () => {
		const trimmed = name.trim();
		if (!currentId || !editable) return;
		if (!trimmed || trimmed === savedNameRef.current) {
			setName(savedNameRef.current);
			return;
		}
		savedNameRef.current = trimmed;
		try {
			await storylineFetch(`/api/storylines/${encodeURIComponent(currentId)}`, {
				method: "PATCH",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: trimmed }),
			});
			setStorylines((prev) =>
				prev.map((s) => (s.id === currentId ? { ...s, name: trimmed } : s)),
			);
		} catch {
			/* the name is still on screen; the next blur retries */
		}
	}, [currentId, editable, name]);

	return (
		<div className="space-y-1.5">
			<div className="flex items-center justify-between">
				<span className={labelCls}>{t("label")}</span>
				{busy ? (
					<Loader2 size={10} className="animate-spin text-text-muted" />
				) : null}
			</div>

			<div className="flex items-center gap-1">
				<select
					value={currentId ?? ""}
					disabled={busy}
					onChange={(e) => {
						const id = e.target.value;
						if (!id || id === currentId) return;
						void openStoryline(id);
					}}
					className="flex-1 min-w-0 text-11px px-2 py-1.5 rounded-lg border border-border bg-background text-text-primary disabled:opacity-60"
				>
					{!currentId ? <option value="">{t("notSaved")}</option> : null}
					{/*
					 * A bound id the list does not contain — deleted elsewhere, or the
					 * list request failed — would otherwise render as whichever storyline
					 * happens to sort first, which reads as the wrong name rather than as
					 * a missing one.
					 */}
					{currentId && !current ? (
						<option value={currentId}>{t("unavailable")}</option>
					) : null}
					{storylines.map((s) => (
						<option key={s.id} value={s.id}>
							{s.shared ? t("sharedOption", { name: s.name }) : s.name}
						</option>
					))}
				</select>
				<button
					type="button"
					disabled={busy}
					onClick={() => void createStoryline()}
					title={t("new")}
					className="p-1.5 rounded-lg border border-border text-text-secondary hover:text-text-primary disabled:opacity-40"
				>
					<Plus size={11} />
				</button>
				{current && role === "owner" ? (
					<button
						type="button"
						disabled={busy}
						onClick={() => void deleteStoryline()}
						title={t("delete")}
						className="p-1.5 rounded-lg border border-border text-text-muted hover:text-red-11 disabled:opacity-40"
					>
						<Trash2 size={11} />
					</button>
				) : null}
			</div>

			{current ? (
				<input
					value={name}
					disabled={!editable || busy}
					onChange={(e) => setName(e.target.value)}
					onBlur={() => void commitName()}
					onKeyDown={(e) => {
						if (e.key === "Enter") e.currentTarget.blur();
						if (e.key === "Escape") setName(savedNameRef.current);
					}}
					placeholder={t("namePlaceholder")}
					className="w-full text-11px px-2 py-1.5 rounded-lg border border-border bg-background text-text-primary disabled:opacity-60"
				/>
			) : (
				<p className="text-9px text-text-muted leading-relaxed">
					{currentId
						? t("lostAccess")
						: t("hint")}
				</p>
			)}

			{current && !editable ? (
				<p className="text-9px text-text-muted">
					{t("readOnly")}
				</p>
			) : null}

			{error ? <p className="text-10px text-red-11">{error}</p> : null}
		</div>
	);
};

export default StorylineField;
