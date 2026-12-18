/**
 * editor_import_pptx in the tab: a
 * PowerPoint deck becomes a new template, each slide a scene and every item on
 * it its own clip, named as the deck names it ("Title 1", "Group 2 / Picture 3").
 *
 * It does what the import dialog does (services/pptx-import-store.ts keeps the
 * files the same way) and writes the template, but leaves the project open in
 * the editor alone: the result hands back the new template's id, and
 * editor_open is the next step. So the tool starts no editor session and a
 * person's open project is never replaced under them.
 *
 * With `narrateNotes`, each slide's speaker notes are spoken first (Kokoro, as
 * editor_add_voiceover) and the slide's scene grows to the speech.
 */

import type { GUEST_EDITOR_CONTEXT } from "@/lib/editor/session";
import { getEditorHost } from "@/packages/editor-host";
import {
	convertPptxDeck,
	downloadPptx,
	PPTX_SIZE_CHOICES,
	type PptxImportProgress,
	pptxNoteLine,
	type PptxSizeChoice,
	type PptxSourceRef,
	pptxVideoSize,
	readPptxDeck,
	templateNameForDeck,
} from "@/lib/template/pptx-import";
import { pptxImportStore } from "./pptx-import-store";

/** The editor's account endpoints (MediaEditorContext), named through lib so this package stays off app/. */
type MediaEditorContext = typeof GUEST_EDITOR_CONTEXT;

type Report = (p: { phase: string; message: string; progress?: number }) => void;

/** Speaker notes handed back per scene, cut to this many characters. */
const NOTES_MAX_CHARS = 1200;

function str(v: unknown): string {
	return typeof v === "string" ? v.trim() : "";
}

function num(v: unknown): number | null {
	return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function audioExt(mime: string): string {
	if (mime.includes("wav")) return "wav";
	if (mime.includes("mpeg") || mime.includes("mp3")) return "mp3";
	if (mime.includes("ogg")) return "ogg";
	if (mime.includes("webm")) return "webm";
	return "wav";
}

/** The deck the arguments name: a file on This computer, a Sources file, or an address. */
async function deckBytes(args: Record<string, unknown>): Promise<{ bytes: Uint8Array; fileName: string }> {
	const localFileId = str(args.localFileId);
	if (localFileId) {
		const { getLocalFile } = await import("./local-sources");
		const file = await getLocalFile(localFileId);
		if (!file) throw new Error(`No file ${localFileId} on This computer, or the browser lost access to it. Add the deck under Sources again.`);
		return { bytes: new Uint8Array(await file.arrayBuffer()), fileName: file.name };
	}
	const url = str(args.url);
	const fileId = str(args.fileId);
	const provider = str(args.provider);
	if (!url) {
		throw new Error(
			"Name the deck: localFileId (a file on This computer), or url (a Sources file's url or any address this page can download).",
		);
	}
	const fromUrl = url ? decodeURIComponent(url.split(/[?#]/)[0]!.split("/").pop() ?? "") : "";
	const fileName = str(args.name) || fromUrl || "Presentation.pptx";
	const source: PptxSourceRef = {
		name: fileName,
		...(url ? { url } : {}),
		...(fileId ? { fileId } : {}),
		...(provider ? { provider } : {}),
		...(str(args.sourceId) ? { sourceId: str(args.sourceId) } : {}),
	};
	return { bytes: await downloadPptx(source), fileName };
}

export async function editorImportPptx(context: MediaEditorContext, args: Record<string, unknown>, report: Report) {
	report({ phase: "download", message: "Getting the deck…", progress: 3 });
	const { bytes, fileName } = await deckBytes(args);

	const deck = await readPptxDeck(bytes, (p: PptxImportProgress) => {
		if (p.phase === "reading") report({ phase: "read", message: `Reading slide ${p.slide} of ${p.total}…`, progress: 5 + Math.round((p.slide / p.total) * 15) });
	}).catch((err: unknown) => {
		throw new Error(`Could not read ${fileName} as a .pptx deck (an older .ppt must be saved as .pptx first): ${err instanceof Error ? err.message : String(err)}`);
	});
	if (deck.slides.length === 0) throw new Error(`${fileName} has no slides.`);

	const sizeArg = str(args.size) as PptxSizeChoice;
	const size: PptxSizeChoice = PPTX_SIZE_CHOICES.includes(sizeArg) ? sizeArg : "deck";
	const dims = pptxVideoSize(deck, size);
	const seconds = num(args.slideSeconds);
	const slideSeconds = seconds ? Math.min(120, Math.max(1, seconds)) : 5;
	const slidesArg = (args.slides ?? null) as { from?: unknown; to?: unknown } | null;
	const from = Math.max(1, Math.round(num(slidesArg?.from) ?? 1));
	const to = Math.min(deck.slides.length, Math.round(num(slidesArg?.to) ?? deck.slides.length));
	if (from > to) throw new Error(`slides runs ${from} to ${to}; the deck has ${deck.slides.length} slide(s).`);

	const onDevice = !getEditorHost().storage.account;
	const { store, local } = pptxImportStore({
		guest: onDevice,
		upload: async (blob, filename, contentType) => {
			const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");
			return uploadMediaBlob({ blob, filename, contentType, templateId: "pptx-import", context });
		},
	});

	// Narration: the notes spoken slide by slide before the scenes are laid out.
	const narrateNotes = args.narrateNotes === true;
	const voiceId = str(args.voiceId) || "af_heart";
	const speed = Math.max(0.5, Math.min(2, num(args.speed) ?? 1));
	const narrationFailed: number[] = [];
	let narrated = 0;
	let narrate: Parameters<typeof convertPptxDeck>[1]["narrate"];
	if (narrateNotes) {
		const withNotes = deck.slides.filter((s) => s.number >= from && s.number <= to && s.notes.trim() && (!s.hidden || args.includeHidden === true)).length;
		if (withNotes > 0) {
			report({ phase: "voice", message: "Loading the voice…", progress: 22 });
			const { ensureTTSLoaded, generateTTS } = await import("@/lib/editor/service-bridge");
			const { isClonedVoiceId } = await import("@/lib/tts/cloned-voice-ids");
			if (!isClonedVoiceId(voiceId)) await ensureTTSLoaded();
			const { resolveSpoken } = await import("@/lib/speech/spoken-script");
			narrate = async ({ number, notes }) => {
				report({
					phase: "voice",
					message: `Speaking the notes of slide ${number} (${narrated + narrationFailed.length + 1} of ${withNotes})…`,
					progress: 25 + Math.round(((narrated + narrationFailed.length) / withNotes) * 45),
				});
				try {
					const spoken = await resolveSpoken(notes.trim(), voiceId, null);
					const { blob, duration } = await generateTTS(spoken, { voiceId, speed });
					const contentType = blob.type || "audio/wav";
					const src = await store({
						blob,
						filename: `Narration slide ${number}.${audioExt(contentType)}`,
						contentType,
						kind: "audio",
						width: 0,
						height: 0,
					});
					if (!src || !(duration > 0)) throw new Error("not kept");
					narrated += 1;
					return { src, seconds: duration };
				} catch (err) {
					console.warn("[editor_import_pptx] narration failed for slide", number, err);
					narrationFailed.push(number);
					return null;
				}
			};
		}
	}

	report({ phase: "build", message: "Building the scenes…", progress: 72 });
	const result = await convertPptxDeck(deck, {
		width: dims.width,
		height: dims.height,
		slideSeconds,
		slides: { from, to },
		includeHidden: args.includeHidden === true,
		store,
		...(narrate ? { narrate } : {}),
		onProgress: (p) => {
			if (p.phase === "building") report({ phase: "build", message: `Building slide ${p.slide} of ${p.total}…`, progress: 72 + Math.round((p.slide / p.total) * 15) });
		},
	});
	if (result.scenes.length === 0) throw new Error("No slides to bring in: the slides chosen are all hidden. Pass includeHidden: true to bring them in.");

	const name = str(args.name) || templateNameForDeck(fileName);
	report({ phase: "save", message: "Saving the template…", progress: 90 });
	let templateId: string;
	if (local) {
		const { writeLocalTemplate } = await import("./local-projects");
		const row = await writeLocalTemplate({ id: local.id, name, edit: result.edit, media: local.media, background: true });
		templateId = row.id;
	} else {
		const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";
		const res = await fetch(`${context.templatesApiBase}${qs}`, {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name, edit: result.edit }),
		});
		if (!res.ok) throw new Error(`The template could not be saved (${res.status}).`);
		const created = (await res.json().catch(() => null)) as { id?: string; templateId?: string } | null;
		const id = created?.id || created?.templateId;
		if (!id) throw new Error("The template was saved but no id came back.");
		templateId = id;
	}

	const clips = result.scenes.reduce((n, s) => n + s.items.length, 0);
	const notes = result.notes.map(pptxNoteLine);
	report({ phase: "done", message: `${result.scenes.length} scene(s), ${clips} clip(s)`, progress: 100 });
	const pipelineId = str(args.pipelineId);
	return {
		ok: true as const,
		templateId,
		name,
		width: dims.width,
		height: dims.height,
		duration: Number(result.scenes.reduce((end, s) => Math.max(end, s.start + s.length), 0).toFixed(3)),
		...(onDevice ? { savedTo: "this device" } : {}),
		scenes: result.scenes.map((s) => ({
			slide: s.slide,
			start: s.start,
			length: s.length,
			items: s.items,
			...(s.notes.trim() ? { notes: s.notes.trim().slice(0, NOTES_MAX_CHARS) } : {}),
			...(s.narrationSeconds ? { narrationSeconds: s.narrationSeconds } : {}),
		})),
		report: {
			notes,
			fontsReplaced: result.fontsReplaced,
			hiddenSkipped: result.hiddenSkipped,
			filesStored: result.stored,
			...(narrateNotes ? { narrated, ...(narrationFailed.length ? { narrationFailed } : {}) } : {}),
		},
		nextStep: {
			tool: "editor_open",
			args: { templateId, ...(pipelineId ? { pipelineId } : {}) },
			label: "Open the new template in the editor, then animate its clips by clipId (editor_animate_text, editor_set_motion, editor_set_transition).",
		},
	};
}
