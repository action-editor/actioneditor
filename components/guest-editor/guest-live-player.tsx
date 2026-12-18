"use client";

/**
 * The player window for a livestream playlist saved in this browser
 * (/guest/live?id=<playlist id>). It is the same player the OBS Browser Source
 * runs, fed from this browser's own storage instead of the server: the
 * playlist from IndexedDB, files from Sources → This computer, templates from
 * the local template store. It calls none of our API routes.
 *
 * An OBS Browser Source is another browser with its own empty storage, so it
 * cannot open this page usefully. This window is what gets streamed: OBS
 * captures the window, or the desktop app records it and sends it out
 * (./desktop-live-capture.ts).
 */

import { useTranslations } from "use-intl";
import { useEffect, useMemo } from "react";
import {
	PlaylistPlayer,
	type PlayerSlot,
	type PlayerState,
	type PlaylistPlayerSource,
} from "@/app/(embeds)/live/obs/player/obs-playlist-player";
import { installGuestFetchGuard } from "@/components/action-editor-backdrop/guest-fetch-guard";
import {
	isLocalLivestreamId,
	isLocalTemplateId,
	localSourceIdOf,
	setEditorSessionMode,
} from "@/lib/editor/session";
import { editWithMergeRow, localPlayerState, type LocalPlaySlot } from "@/lib/livestream/local-playlist";
import {
	localGroupLookup,
	patchLocalLivestreamRow,
	resolveLocalPlayableUrl,
	subscribeLocalLivestreams,
	tickLocalLivestreamRow,
} from "@/packages/actioneditor-editor/services/local-livestreams";
import { attachLocalMediaBlobs, readLocalTemplate } from "@/packages/actioneditor-editor/services/local-projects";
import { getLocalFile, readLocalSource } from "@/packages/actioneditor-editor/services/local-sources";
import { buildPlayerTemplate } from "@/packages/actioneditor-editor/services/player-template";
import { startPlayerPlugins } from "@/packages/actioneditor-editor/services/plugins/player";
import { installDesktopLiveCapture } from "./desktop-live-capture";

/**
 * A local template as the compositor draws it: the saved edit (with one merge
 * row's values, when the group has rows), its files put back from this
 * browser (packages/actioneditor-editor/services/player-template.ts).
 */
async function loadLocalTemplate(templateId: string, rowValues: Record<string, string> | null) {
	if (!isLocalTemplateId(templateId)) return null;
	const row = await readLocalTemplate(templateId);
	if (!row?.edit) return null;
	const edit = editWithMergeRow(row.edit, rowValues);
	return buildPlayerTemplate(edit as Record<string, unknown>, {
		id: row.id,
		name: row.name,
		attachMedia: (items) => attachLocalMediaBlobs(items as never) as never,
	});
}

/** The player's own lines, in the reader's language (guest.livePlayer). */
interface LocalPlayerText {
	notHere: string;
	gestureDetail: string;
	offDetail: string;
}

function localPlayerSource(playlistId: string, copy: LocalPlayerText): PlaylistPlayerSource {
	const listeners = new Set<() => void>();
	/** The merge row each template slot plays, from the last read. */
	const rowValues = new Map<string, Record<string, string> | null>();
	/** Files the browser will hand over only after a click in this window. */
	let lockedIds: string[] = [];
	/** Above zero while this window is writing: its own change is not news to it. */
	let writing = 0;
	const slotKey = (slot: Pick<PlayerSlot, "itemId" | "rowId">) => `${slot.itemId}:${slot.rowId ?? ""}`;

	const playable = async (slots: LocalPlaySlot[]): Promise<{ slots: PlayerSlot[]; locked: string[] }> => {
		const locked: string[] = [];
		const out = await Promise.all(
			slots.map(async (slot): Promise<PlayerSlot> => {
				if (slot.mode === "preview") {
					rowValues.set(slotKey(slot), slot.rowValues ?? null);
					return { ...slot, missing: slot.missing || !isLocalTemplateId(slot.templateId) };
				}
				const url = await resolveLocalPlayableUrl(slot.url);
				if (!url) {
					const sourceId = localSourceIdOf(slot.url);
					// A file kept by its handle is still there; the browser wants a click first.
					if (sourceId && (await readLocalSource(sourceId).catch(() => null))?.handle) locked.push(sourceId);
				}
				return { ...slot, url, missing: !url };
			}),
		);
		return { slots: out, locked };
	};

	return {
		async poll() {
			const row = await tickLocalLivestreamRow(playlistId);
			if (!row) return { kind: "gone", message: copy.notHere };
			const state = localPlayerState(row, await localGroupLookup());
			const { slots, locked } = await playable(state.slots);
			lockedIds = locked;
			return { kind: "ok", state: { ...state, slots, locked: locked.length > 0 } satisfies PlayerState };
		},
		async ended() {
			writing++;
			try {
				const lookup = await localGroupLookup();
				const row = await patchLocalLivestreamRow(playlistId, { op: "ended" }, lookup);
				const { slots } = await playable(localPlayerState(row, lookup).slots);
				return { playhead: row.playhead, slots };
			} catch {
				return null;
			} finally {
				writing--;
			}
		},
		async template(slot) {
			if (!slot.templateId) return null;
			return loadLocalTemplate(slot.templateId, rowValues.get(slotKey(slot)) ?? null);
		},
		subscribe(onChange) {
			listeners.add(onChange);
			const unsubscribe = subscribeLocalLivestreams((id) => {
				if (writing > 0) return;
				if (!id || id === playlistId) onChange();
			});
			return () => {
				listeners.delete(onChange);
				unsubscribe();
			};
		},
		async unlock() {
			// Inside the click: this is where the browser shows its permission prompt.
			for (const id of lockedIds) await getLocalFile(id).catch(() => null);
			for (const listener of listeners) listener();
		},
		text: { gestureDetail: copy.gestureDetail, offDetail: copy.offDetail },
	};
}

export function GuestLivePlayer({ playlistId }: { playlistId: string | null }) {
	const t = useTranslations("guest.livePlayer");
	const notHere = t("notHere");
	const gestureDetail = t("gestureDetail");
	const offDetail = t("offDetail");
	const windowTitle = t("windowTitle");
	const valid = isLocalLivestreamId(playlistId);
	// A guest from the first client render: nothing on this page may reach our API.
	if (typeof window !== "undefined") setEditorSessionMode("guest");
	const source = useMemo(
		() => (valid ? localPlayerSource(playlistId as string, { notHere, gestureDetail, offDetail }) : null),
		[valid, playlistId, notHere, gestureDetail, offDetail],
	);

	useEffect(() => {
		setEditorSessionMode("guest");
		const uninstall = installGuestFetchGuard({ quiet: true });
		const stopCapture = installDesktopLiveCapture();
		// Clips a plugin draws (an overlay, a clock): the plugins switched on in the app draw them here too.
		// What a player page must do for that is in packages/actioneditor-editor/services/plugins/player.ts.
		const stopPlugins = startPlayerPlugins();
		return () => {
			stopPlugins();
			stopCapture();
			uninstall();
		};
	}, []);

	useEffect(() => {
		// The name OBS lists this window under.
		document.title = windowTitle;
	}, [windowTitle]);

	if (!source) {
		return <div style={{ color: "#fff", fontFamily: "sans-serif", padding: 24 }}>{notHere}</div>;
	}
	return <PlaylistPlayer source={source} />;
}
