/**
 * The window that makes a video of a plan's idea, and the work it started. The work lives here and not in
 * the window, so closing the window or opening the pipeline's Generate tab does not stop it.
 */
import { create } from "zustand";
import { loadIdeaVideos, saveIdeaDraft, writeIdeaScripts } from "@/lib/business/client";
import type { IdeaDraft, Length } from "@/lib/business/idea-video";
import type { IdeaVideos } from "@/lib/business/idea-video-store";
import { type Made, makeIdeaVideo, makePicture, type Stage } from "./make-idea-video";

export interface IdeaAt {
	/** The plan's name. */
	plan: string;
	pipelineId: string;
	/** The idea: its first line. */
	opening: string;
}
type Ending = { made: Made } | { error: unknown };
interface State {
	at: IdeaAt | null;
	/** By plan. */
	videos: Record<string, IdeaVideos>;
	/** One at a time: one video, or one picture (`shot`). */
	run: (IdeaAt & { stage: Stage; shot?: number; stop: AbortController }) | null;
	/** How the last work on an idea ended, until the next starts. */
	ended: (IdeaAt & { shot?: number } & Ending) | null;
	/** A change that could not be kept. */
	unsaved: boolean;
	open: (at: IdeaAt) => void;
	close: () => void;
	load: (plan: string) => Promise<void>;
	write: (at: IdeaAt, locale: string, length: Length) => Promise<void>;
	edit: (at: IdeaAt, change: (draft: IdeaDraft) => IdeaDraft) => void;
	picture: (at: IdeaAt, shot: number) => Promise<void>;
	make: (at: IdeaAt, voice: string, note: string) => Promise<void>;
}

const SAVE_MS = 800;
const waiting = new Map<string, ReturnType<typeof setTimeout>>();
const keyOf = (at: Pick<IdeaAt, "plan" | "opening">) => `${at.plan} ${at.opening}`;

export const sameIdea = (a: Pick<IdeaAt, "plan" | "opening"> | null, b: Pick<IdeaAt, "plan" | "opening"> | null): boolean => Boolean(a && b && keyOf(a) === keyOf(b));

export const useIdeaVideoStore = create<State>((set, get) => {
	const draftAt = (at: IdeaAt): IdeaDraft | undefined => get().videos[at.plan]?.drafts[at.opening];
	const put = (at: IdeaAt, draft: IdeaDraft) =>
		set(({ videos }) => {
			const was = videos[at.plan] ?? { drafts: {}, key: null, pipelineId: at.pipelineId };
			return { videos: { ...videos, [at.plan]: { ...was, drafts: { ...was.drafts, [at.opening]: draft } } } };
		});
	const save = async (at: IdeaAt) => {
		clearTimeout(waiting.get(keyOf(at)));
		waiting.delete(keyOf(at));
		const draft = draftAt(at);
		if (!draft) return;
		// What was typed meanwhile stays: the answer is not put back.
		await saveIdeaDraft(at.plan, at.opening, draft).then(
			() => set({ unsaved: false }),
			(err) => {
				console.warn("[idea-video] not saved:", err);
				set({ unsaved: true });
			},
		);
	};
	const work = async (at: IdeaAt, shot: number | undefined, stage: Stage, task: (making: { signal: AbortSignal; on: (stage: Stage) => void }) => Promise<Made | null>) => {
		if (get().run) return;
		const stop = new AbortController();
		set({ run: { ...at, shot, stage, stop }, ended: null });
		try {
			const made = await task({ signal: stop.signal, on: (now) => set(({ run }) => (run?.stop === stop ? { run: { ...run, stage: now } } : {})) });
			set({ ended: made && { ...at, shot, made } });
		} catch (error) {
			if (!stop.signal.aborted) console.warn("[idea-video]", error);
			set({ ended: stop.signal.aborted ? null : { ...at, shot, error } });
		} finally {
			set({ run: null });
		}
	};
	return {
		at: null,
		videos: {},
		run: null,
		ended: null,
		unsaved: false,
		open: (at) => set({ at }),
		close: () => {
			const { at } = get();
			if (at && waiting.has(keyOf(at))) void save(at);
			set({ at: null });
		},
		load: async (plan) => {
			const got = await loadIdeaVideos(plan);
			// What is being worked on or was typed a moment ago is newer than what the server has.
			set(({ videos, run }) => {
				const newer = Object.entries(videos[plan]?.drafts ?? {}).filter(([opening]) => waiting.has(keyOf({ plan, opening })) || sameIdea(run, { plan, opening }));
				return { videos: { ...videos, [plan]: { ...got, drafts: { ...got.drafts, ...Object.fromEntries(newer) } } } };
			});
		},
		write: async (at, locale, length) => {
			clearTimeout(waiting.get(keyOf(at)));
			waiting.delete(keyOf(at));
			const got = await writeIdeaScripts(at.plan, locale, { opening: at.opening, length });
			set(({ videos }) => ({ videos: { ...videos, [at.plan]: { ...got, drafts: { ...got.drafts, ...videos[at.plan]?.drafts, [at.opening]: got.drafts[at.opening] } } } }));
		},
		edit: (at, change) => {
			const was = draftAt(at);
			if (!was || sameIdea(get().run, at)) return;
			put(at, change(was));
			clearTimeout(waiting.get(keyOf(at)));
			waiting.set(keyOf(at), setTimeout(() => void save(at), SAVE_MS));
		},
		picture: (at, shot) =>
			work(at, shot, { step: "image" }, async (making) => {
				const draft = draftAt(at);
				if (!draft?.shots[shot]) return null;
				const made = await makePicture(draft, draft.shots[shot], making);
				put(at, { ...draft, shots: draft.shots.map((s, i) => (i === shot ? made : s)) });
				await save(at);
				return null;
			}),
		make: (at, voice, note) =>
			work(at, undefined, { step: "voice" }, async (making) => {
				const was = draftAt(at);
				if (!was) return null;
				const draft = { ...was, voice };
				const kept = async (now: IdeaDraft) => {
					put(at, now);
					await save(at);
				};
				return makeIdeaVideo({ draft, note, opening: at.opening, pipelineId: at.pipelineId, kept }, making);
			}),
	};
});
