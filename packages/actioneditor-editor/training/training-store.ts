/**
 * The editor's Training section:
 * the site's courses from /api/training, which course's panel is open and
 * which lesson fills the main area. The rail, the panel and the lesson view
 * read this store; choosing a pipeline or a livestream closes it.
 *
 * Tours is a built-in course on every site: its lessons are the editor's own
 * walkthroughs (TourRegistry), always free, started in place.
 *
 * Action Editor's own courses follow this site's (from /api/ae/training, marked
 * `source`; lib/learn/types.ts). Their progress is kept on the linked Action
 * Editor account, or in this browser until the member links it.
 *
 * The sources are a registry (lib/learn/sources.ts): this site's, Action
 * Editor's, then any other remote site the owner allowed (Action Editor's
 * answer names them; their courses are added when they arrive). A source that
 * cannot be read shows nothing; only this site's own failing is an error.
 * A new source is added there, not here: this store asks every source the
 * same way (`loadLearnLists`) and has no address of its own
 * (test/learn-sources.test.ts checks that). `aeLinked` is the one field kept
 * for Action Editor by name; `linked` holds every remote's.
 */

import { create } from "zustand";
import { ACTION_EDITOR_SOURCE, BUILT_IN_LEARN_SOURCES, isRemoteLearnSource, type LearnLists, loadLearnLists } from "@/lib/learn/sources";
import { learnApiBase } from "@/lib/learn/types";
import { getEditorHost } from "@/packages/editor-host";
import { courseHasLocked, type CourseWithLessons } from "@/lib/training/types";

/** The built-in Tours course's id: no database row has it. */
export const TOURS_COURSE_ID = "tours";

const GUEST_FINISHED_KEY = "ae:training:finished";

function readGuestFinished(): Set<string> {
	try {
		const raw = window.localStorage.getItem(GUEST_FINISHED_KEY);
		const list = raw ? (JSON.parse(raw) as unknown) : [];
		return new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : []);
	} catch {
		return new Set();
	}
}

function writeGuestFinished(ids: Set<string>): void {
	try {
		window.localStorage.setItem(GUEST_FINISHED_KEY, JSON.stringify([...ids].slice(-2000)));
	} catch {
		/* localStorage unavailable — progress is not kept */
	}
}

type TrainingState = {
	courses: CourseWithLessons[];
	loaded: boolean;
	loading: boolean;
	error: string | null;
	signedIn: boolean;
	owner: boolean;
	/** The member linked their Action Editor account here. */
	aeLinked: boolean;
	/** Per remote source id (`action-editor`, `remote:<host>`): the member linked their account there. */
	linked: Record<string, boolean>;
	activeCourseId: string | null;
	activeLessonId: string | null;
	/** The course panel is folded away while its course stays chosen. */
	panelCollapsed: boolean;
	/** The chosen course's sales page is wanted (shown only while it has locked lessons). */
	salesOpen: boolean;
	load: (force?: boolean) => Promise<void>;
	selectCourse: (id: string | null) => void;
	openLesson: (id: string | null) => void;
	setPanelCollapsed: (collapsed: boolean) => void;
	setSalesOpen: (open: boolean) => void;
	/** Marks a lesson finished or not: on the account when signed in, else in this browser. */
	setFinished: (lessonId: string, finished: boolean) => Promise<void>;
	close: () => void;
};

/** The course whose sales page shows now: chosen, with locked lessons, and no lesson open. */
export function courseForSale(
	s: Pick<TrainingState, "courses" | "activeCourseId" | "activeLessonId" | "salesOpen">,
): CourseWithLessons | undefined {
	if (!s.salesOpen || s.activeLessonId) return undefined;
	const course = s.courses.find((c) => c.id === s.activeCourseId);
	return courseHasLocked(course) ? course : undefined;
}

let inflight: Promise<void> | null = null;
/** Counts loads, so a slow extra source of an earlier load never lands on a later one's list. */
let generation = 0;

const failMessage = (status: number) => `Training could not be read (${status}).`;

/** The ids of the courses this site lists itself. */
const ownIds = (courses: readonly CourseWithLessons[]) => new Set(courses.filter((c) => !isRemoteLearnSource(c.source)).map((c) => c.id));

/**
 * The answers' courses, each source's progress read from this browser while it
 * is not kept on an account. A course this site already lists (`own`) is not
 * added again from a remote: a local dev server reads Action Editor's own
 * data, so its courses come back from both lists.
 */
function coursesOf(lists: LearnLists<CourseWithLessons>, signedIn: boolean, own: ReadonlySet<string> = ownIds(lists.items)): CourseWithLessons[] {
	const everyKept = signedIn && lists.answers.every((a) => !isRemoteLearnSource(a.source) || a.linked);
	const guestFinished = everyKept ? null : readGuestFinished();
	return lists.answers.flatMap((a) => {
		const keptHere = isRemoteLearnSource(a.source) ? !a.linked : !signedIn;
		const items = isRemoteLearnSource(a.source) ? a.items.filter((c) => !own.has(c.id)) : a.items;
		return items.map((c) => ({
			...c,
			lessons: c.lessons.map((l) => (keptHere && guestFinished ? { ...l, finished: guestFinished.has(l.id) } : l)),
		}));
	});
}

export const useTrainingStore = create<TrainingState>((set, get) => ({
	courses: [],
	loaded: false,
	loading: false,
	error: null,
	signedIn: false,
	owner: false,
	aeLinked: false,
	linked: {},
	activeCourseId: null,
	activeLessonId: null,
	panelCollapsed: false,
	salesOpen: false,
	load: (force = false) => {
		if (inflight) return inflight;
		if (get().loaded && !force) return Promise.resolve();
		// No site behind the page (the desktop app's own copy): Tours is all the training there is.
		if (!getEditorHost().site.api) {
			set({ courses: [], signedIn: false, aeLinked: false, linked: {}, owner: false, loaded: true, error: null });
			return Promise.resolve();
		}
		set({ loading: true });
		inflight = (async () => {
			const mine = ++generation;
			try {
				const lists = await loadLearnLists<CourseWithLessons>(BUILT_IN_LEARN_SOURCES, "courses", { failMessage });
				const signedIn = lists.signedIn;
				set({
					courses: coursesOf(lists, signedIn),
					signedIn,
					aeLinked: lists.linked[ACTION_EDITOR_SOURCE] === true,
					linked: lists.linked,
					owner: lists.owner,
					loaded: true,
					error: null,
				});
				// Other remote sites are extra: their courses follow when (and if) they answer.
				if (lists.more.length) {
					void loadLearnLists<CourseWithLessons>(lists.more, "courses")
						.then((extra) => {
							if (mine !== generation) return;
							const ids = new Set<string>(extra.answers.map((a) => a.source));
							set({
								courses: [...get().courses.filter((c) => !c.source || !ids.has(c.source)), ...coursesOf(extra, signedIn, ownIds(get().courses))],
								linked: { ...get().linked, ...extra.linked },
							});
						})
						.catch(() => {});
				}
			} catch (e) {
				set({ error: e instanceof Error ? e.message : String(e), loaded: true });
			} finally {
				set({ loading: false });
				inflight = null;
			}
		})();
		return inflight;
	},
	selectCourse: (id) => set({ activeCourseId: id, activeLessonId: null, panelCollapsed: false, salesOpen: true }),
	openLesson: (id) => set({ activeLessonId: id }),
	setPanelCollapsed: (collapsed) => set({ panelCollapsed: collapsed }),
	setSalesOpen: (open) => set({ salesOpen: open, activeLessonId: open ? null : get().activeLessonId }),
	setFinished: async (lessonId, finished) => {
		const mark = (courses: CourseWithLessons[], value: boolean) =>
			courses.map((c) => ({ ...c, lessons: c.lessons.map((l) => (l.id === lessonId ? { ...l, finished: value } : l)) }));
		set({ courses: mark(get().courses, finished) });
		const course = get().courses.find((c) => c.lessons.some((l) => l.id === lessonId));
		const remote = isRemoteLearnSource(course?.source);
		if (remote ? get().linked[course?.source ?? ""] !== true : !get().signedIn) {
			const ids = readGuestFinished();
			if (finished) ids.add(lessonId);
			else ids.delete(lessonId);
			writeGuestFinished(ids);
			return;
		}
		const res = await fetch(`${learnApiBase(course?.source)}/training/progress`, {
			method: "POST",
			credentials: "same-origin",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ lessonId, finished }),
		}).catch(() => null);
		// Not saved: show it as it was.
		if (!res?.ok) set({ courses: mark(get().courses, !finished) });
	},
	close: () => set({ activeCourseId: null, activeLessonId: null }),
}));

/** Guest progress for the built-in Tours course (its lessons are tours, not rows). */
export function tourLessonFinished(tourId: string): boolean {
	return readGuestFinished().has(`tour:${tourId}`);
}

export function markTourLessonFinished(tourId: string): void {
	const ids = readGuestFinished();
	ids.add(`tour:${tourId}`);
	writeGuestFinished(ids);
}
