/**
 * A saved template as a livestream player draws it: the edit converted the
 * way the editor and an export convert it, its fonts loaded, its titles and
 * graphics rebuilt, its sound listed, and the plugins its clips need started
 * (./plugins/player.ts).
 *
 * Shared by the two players: the OBS Browser Source, which reads the edit
 * from the server (app/(embeds)/live/obs/player/obs-playlist-player.tsx), and
 * the player window for a playlist kept in this browser
 * (components/guest-editor/guest-live-player.tsx), which also puts the
 * template's files back from this browser (`attachMedia`).
 */
import type { Project } from "@actioneditor/core";
import { collectTemplateAudio, type TemplateAudioClip } from "@/lib/livestream/template-audio";
import { registeredIdsIn, shortPluginIdOfKind } from "@/lib/template/requires";
import { pluginClipKindsIn } from "./plugins/player-kinds";

interface MediaItemLike {
	id: string;
	type?: unknown;
	blob?: Blob | null;
	originalUrl?: string;
}

export interface PlayerTemplateBuilt {
	project: Project;
	audio: TemplateAudioClip[];
	/** Put this template's titles and graphics into the engines the page shares. */
	activate: () => void;
}

/** Footage that is not on this computer: fetched once, when its host allows it. */
async function fetchRemoteBlob(url: string): Promise<Blob | null> {
	try {
		const res = await fetch(url);
		return res.ok ? await res.blob() : null;
	} catch {
		return null;
	}
}

export async function buildPlayerTemplate(
	edit: Record<string, unknown>,
	opts: { id: string; name: string; attachMedia?: (items: MediaItemLike[]) => Promise<MediaItemLike[]> },
): Promise<PlayerTemplateBuilt> {
	const [{ shotstackToOpenReel }, { ensureTemplateFonts }, { reconstructTemplateGraphics }] = await Promise.all([
		import("@/lib/template/converter"),
		import("@/lib/fonts/render-fonts"),
		import("@/lib/editor/reconstruct-template-graphics"),
	]);
	const project = shotstackToOpenReel(edit as never, { projectName: opts.name, projectId: opts.id });
	const library = project.mediaLibrary as unknown as { items: MediaItemLike[] };
	if (opts.attachMedia) library.items = await opts.attachMedia(library.items);
	library.items = await Promise.all(
		library.items.map(async (item) => {
			const url = item.originalUrl ?? "";
			if (item.blob || !/^https:\/\//i.test(url)) return item;
			const blob = await fetchRemoteBlob(url);
			return blob ? { ...item, blob, isPlaceholder: false } : item;
		}),
	);
	await ensureTemplateFonts(project as never, { timeoutMs: 5000 });
	await reconstructTemplateGraphics(project as never);

	// Sound: each file's blob as a URL an audio element can play.
	const playable = new Map<string, string>();
	for (const item of library.items) {
		if (!item.blob || !item.originalUrl) continue;
		if (item.type !== "audio" && item.type !== "video") continue;
		playable.set(item.originalUrl, URL.createObjectURL(item.blob));
	}
	const resolveUrl = (raw: unknown): string | null => {
		if (typeof raw !== "string") return null;
		const src = raw.trim();
		return playable.get(src) ?? (/^https:\/\//i.test(src) ? src : null);
	};
	let audio = collectTemplateAudio(project, { resolveUrl, includeVideoClips: true });
	if (audio.length === 0) audio = collectTemplateAudio(edit, { resolveUrl });

	const layers = project as unknown as Record<string, unknown[] | undefined>;
	// Clips a plugin draws: their plugins' pages are started before the template first plays.
	// Only a template that has such clips fetches the plugin code.
	// The kinds are read from the clips; none is named here (./plugins/player.ts has the seam's header).
	const kinds = pluginClipKindsIn(layers.pluginClips);
	// And the transitions and animations it names that a plugin adds as data: registered before it plays too.
	// Only a plugin's ids (`plugin-<id>/<name>`): another owner's has no plugin a player could wait for.
	const all = registeredIdsIn(edit);
	const ofPlugins = (ids: string[]) => ids.filter((id) => shortPluginIdOfKind(id) !== null);
	const data = { transitions: ofPlugins(all.transitions), textAnimations: ofPlugins(all.textAnimations), captionAnimations: ofPlugins(all.captionAnimations) };
	if (kinds.length > 0 || data.transitions.length + data.textAnimations.length + data.captionAnimations.length > 0) {
		try {
			const { readyPlayerClipKinds } = await import("./plugins/player");
			await readyPlayerClipKinds(kinds, undefined, data);
		} catch (err) {
			// The template plays without those clips.
			console.warn("[live player] plugins could not be readied", err);
		}
	}

	// Titles, shapes, SVGs, stickers, Lottie layers and plugins' clips are drawn from
	// engines the page shares, not from the project handed to the renderer. Each template
	// puts its own in as it starts; an empty list clears the one before it.
	const { titleEngine, graphicsEngine } = await import("@actioneditor/core");
	const merge = Array.isArray(edit.merge) ? (edit.merge as Array<{ find: string; replace: string }>) : undefined;
	const activate = () => {
		titleEngine.setMergeFields(merge);
		titleEngine.loadTextClips((layers.textClips ?? []) as never);
		graphicsEngine.loadShapeClips((layers.shapeClips ?? []) as never);
		graphicsEngine.loadSVGClips((layers.svgClips ?? []) as never);
		graphicsEngine.loadStickerClips((layers.stickerClips ?? []) as never);
		graphicsEngine.loadLottieClips((layers.lottieClips ?? []) as never);
		graphicsEngine.loadPluginClips((layers.pluginClips ?? []) as never);
	};

	return { project: project as unknown as Project, audio, activate };
}
