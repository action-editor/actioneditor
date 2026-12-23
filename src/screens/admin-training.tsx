/**
 * /admin → Training: the site owner
 * writes courses and lessons. A lesson is an article (Markdown), a video (a
 * link, or a file uploaded to one of the owner's own storage connections:
 * a private Hugging Face bucket is the usual one) or a tour over the editor.
 * New lessons follow the default: the first of each course is free, the rest
 * locked. In English, like the Site panel.
 *
 * Content packs: a course can be saved as a JSON file and a pack file added
 * here (lib/training/pack.ts). The server checks an imported pack; its
 * courses arrive unpublished.
 */

import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { LessonBody } from "@/packages/actioneditor-editor/training/LessonBody";
import { SALES_PAGE_MAX } from "@/lib/access/types";
import { type DirectUploadAddress, isXetUpload, sendDirectUpload } from "@/lib/storage/direct-upload";
import { COURSE_COLORS, type LessonTourStep } from "@/lib/training/types";
import { CARD, INPUT, MUTED, PRIMARY, SECONDARY } from "@/src/screens/install-setup";

interface AdminCourse {
	id: string;
	title: string;
	summary: string;
	/** Absent until the database has the column. */
	sales_page?: string;
	color: string | null;
	position: number;
	published: boolean;
}

interface AdminLesson {
	id: string;
	course_id: string;
	title: string;
	summary: string;
	kind: "article" | "video" | "tour";
	body: string;
	video: { url: string } | { name: string; provider: string; content_type: string } | null;
	tour_steps: LessonTourStep[] | null;
	access: "free" | "locked";
	position: number;
	published: boolean;
}

interface Connection {
	id: string;
	provider: string;
	label: string;
}

const POSITIONS: LessonTourStep["position"][] = ["bottom", "top", "left", "right", "center"];

async function post(action: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
	const res = await fetch("/api/training/admin", {
		method: "POST",
		credentials: "same-origin",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ action, ...body }),
	});
	const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : `Not saved (${res.status}).`);
	return data;
}

export function move<T>(list: T[], index: number, by: -1 | 1): T[] | null {
	const to = index + by;
	if (to < 0 || to >= list.length) return null;
	const next = list.slice();
	[next[index], next[to]] = [next[to], next[index]];
	return next;
}

export function TrainingSection() {
	const [courses, setCourses] = useState<AdminCourse[]>([]);
	const [lessons, setLessons] = useState<AdminLesson[]>([]);
	const [connections, setConnections] = useState<Connection[]>([]);
	const [courseId, setCourseId] = useState<string | null>(null);
	const [lessonId, setLessonId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loaded, setLoaded] = useState(false);

	const reload = useCallback(async () => {
		const res = await fetch("/api/training/admin", { credentials: "same-origin" });
		const data = (await res.json().catch(() => ({}))) as {
			courses?: AdminCourse[];
			lessons?: AdminLesson[];
			connections?: Connection[];
			error?: string;
		};
		if (!res.ok) {
			setError(data.error ?? `Training could not be read (${res.status}). Has the database been updated?`);
		} else {
			setCourses(data.courses ?? []);
			setLessons(data.lessons ?? []);
			setConnections(data.connections ?? []);
			setError(null);
		}
		setLoaded(true);
	}, []);

	useEffect(() => {
		void reload();
	}, [reload]);

	const run = useCallback(
		async (action: string, body: Record<string, unknown>) => {
			try {
				const out = await post(action, body);
				await reload();
				return out;
			} catch (e) {
				setError(e instanceof Error ? e.message : String(e));
				return null;
			}
		},
		[reload],
	);

	const course = courses.find((c) => c.id === courseId) ?? null;
	const courseLessons = useMemo(() => lessons.filter((l) => l.course_id === courseId), [lessons, courseId]);
	const lesson = lessons.find((l) => l.id === lessonId) ?? null;

	if (!loaded) return <p className={`mt-6 ${MUTED}`}>Loading…</p>;

	return (
		<section className="mt-6 flex flex-col gap-4" aria-labelledby="admin-training">
			<div>
				<h2 id="admin-training" className="text-4 font-semibold">
					Training
				</h2>
				<p className={`mt-1 ${MUTED}`}>
					Courses show as squares in the editor's Training section, after the built-in Tours. The first lesson of each course is
					free; the rest need an unlock. Unpublished courses and lessons are seen only by this site's owners.
				</p>
			</div>
			{error && (
				<p role="alert" className="text-2 text-red-11">
					{error}
				</p>
			)}
			<PackControls
				course={course}
				onExport={async (c) => {
					setError(null);
					try {
						const out = await post("exportPack", { id: c.id });
						downloadPack(out.pack);
					} catch (e) {
						setError(e instanceof Error ? e.message : String(e));
					}
				}}
				onImport={async (file) => {
					setError(null);
					// The server refuses a larger pack too; this saves the upload.
					if (file.size > PACK_FILE_MAX) {
						setError("The pack is larger than 2 MB.");
						return null;
					}
					let pack: unknown;
					try {
						pack = JSON.parse(await file.text());
					} catch {
						setError("That file is not a course pack (it is not JSON).");
						return null;
					}
					const out = await run("importPack", { pack });
					if (!out) return null;
					const made = Array.isArray(out.courses) ? (out.courses as { id?: unknown }[]) : [];
					if (typeof made[0]?.id === "string") {
						setCourseId(made[0].id);
						setLessonId(null);
					}
					return `Added ${made.length} course${made.length === 1 ? "" : "s"} and ${Number(out.lessons) || 0} lesson${Number(out.lessons) === 1 ? "" : "s"} as drafts. Publish them when they are ready.`;
				}}
			/>
			<div className="grid gap-4 md:grid-cols-[16rem_1fr]">
				<CourseList
					courses={courses}
					activeId={courseId}
					onSelect={(id) => {
						setCourseId(id);
						setLessonId(null);
					}}
					onCreate={async (title) => {
						const out = await run("createCourse", { title });
						if (out && typeof out.id === "string") setCourseId(out.id);
					}}
					onMove={(index, by) => {
						const next = move(courses, index, by);
						if (next) void run("reorderCourses", { ids: next.map((c) => c.id) });
					}}
				/>
				<div className="flex flex-col gap-4 min-w-0">
					{course ? (
						<>
							<CourseEditor
								key={course.id}
								course={course}
								onSave={(patch) => run("updateCourse", { id: course.id, ...patch })}
								onDelete={async () => {
									if (await run("deleteCourse", { id: course.id })) setCourseId(null);
								}}
							/>
							<LessonList
								lessons={courseLessons}
								activeId={lessonId}
								onSelect={setLessonId}
								onCreate={async (title) => {
									const out = await run("createLesson", { course_id: course.id, title });
									if (out && typeof out.id === "string") setLessonId(out.id);
								}}
								onMove={(index, by) => {
									const next = move(courseLessons, index, by);
									if (next) void run("reorderLessons", { ids: next.map((l) => l.id) });
								}}
							/>
							{lesson ? (
								<LessonEditor
									key={lesson.id}
									lesson={lesson}
									connections={connections}
									onSave={(patch) => run("updateLesson", { id: lesson.id, ...patch })}
									onDelete={async () => {
										if (await run("deleteLesson", { id: lesson.id })) setLessonId(null);
									}}
									onUploaded={reload}
									onError={setError}
								/>
							) : null}
						</>
					) : (
						<p className={`${CARD} ${MUTED}`}>Choose a course, or add one.</p>
					)}
				</div>
			</div>
		</section>
	);
}

const PACK_FILE_MAX = 2 * 1024 * 1024;

/** Saves a pack the server made as a .json file. */
function downloadPack(pack: unknown): void {
	const id = pack && typeof pack === "object" && typeof (pack as { id?: unknown }).id === "string" ? (pack as { id: string }).id : "courses";
	const url = URL.createObjectURL(new Blob([JSON.stringify(pack, null, "\t")], { type: "application/json" }));
	const a = document.createElement("a");
	a.href = url;
	a.download = `${id.replace(/[^a-z0-9._-]+/gi, "-")}.course-pack.json`;
	document.body.appendChild(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Import a course pack file, or export the chosen course as one. */
function PackControls({
	course,
	onExport,
	onImport,
}: {
	course: AdminCourse | null;
	onExport: (course: AdminCourse) => Promise<void>;
	/** The sentence to show when the pack was added; null when it was not. */
	onImport: (file: File) => Promise<string | null>;
}) {
	const inputId = useId();
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);
	return (
		<div className={`${CARD} flex flex-wrap items-center gap-2`}>
			<span className="text-2 font-medium">Course packs</span>
			<label htmlFor={inputId} className={`${SECONDARY} cursor-pointer`} aria-disabled={busy}>
				Import a pack…
			</label>
			<input
				id={inputId}
				type="file"
				accept="application/json,.json"
				className="sr-only"
				disabled={busy}
				onChange={async (e) => {
					const input = e.currentTarget;
					const file = input.files?.[0];
					if (!file) return;
					setBusy(true);
					setNotice(null);
					try {
						setNotice(await onImport(file));
					} finally {
						input.value = "";
						setBusy(false);
					}
				}}
			/>
			<button
				type="button"
				className={SECONDARY}
				disabled={!course || busy}
				onClick={async () => {
					if (!course) return;
					setBusy(true);
					setNotice(null);
					try {
						await onExport(course);
					} finally {
						setBusy(false);
					}
				}}
			>
				{course ? `Export “${course.title}”` : "Export a course"}
			</button>
			<p className={`basis-full ${MUTED}`} role="status">
				{notice ?? "A pack is a JSON file of courses and lessons (text, tour steps and video links). Imported courses arrive unpublished."}
			</p>
		</div>
	);
}

export function AddRow({ label, onAdd }: { label: string; onAdd: (title: string) => void | Promise<void> }) {
	const [title, setTitle] = useState("");
	const id = useId();
	return (
		<form
			className="flex gap-2"
			onSubmit={(e) => {
				e.preventDefault();
				if (!title.trim()) return;
				void onAdd(title.trim());
				setTitle("");
			}}
		>
			<label htmlFor={id} className="sr-only">
				{label}
			</label>
			<input id={id} className={INPUT} value={title} onChange={(e) => setTitle(e.target.value)} placeholder={label} maxLength={160} />
			<button type="submit" className={SECONDARY} disabled={!title.trim()}>
				Add
			</button>
		</form>
	);
}

export function Mover({ onMove, index, count, name }: { onMove: (i: number, by: -1 | 1) => void; index: number; count: number; name: string }) {
	return (
		<span className="flex shrink-0">
			<button
				type="button"
				className="px-1 text-gray-11 hover:text-gray-12 disabled:opacity-30"
				disabled={index === 0}
				aria-label={`Move ${name} up`}
				onClick={() => onMove(index, -1)}
			>
				↑
			</button>
			<button
				type="button"
				className="px-1 text-gray-11 hover:text-gray-12 disabled:opacity-30"
				disabled={index === count - 1}
				aria-label={`Move ${name} down`}
				onClick={() => onMove(index, 1)}
			>
				↓
			</button>
		</span>
	);
}

function CourseList({
	courses,
	activeId,
	onSelect,
	onCreate,
	onMove,
}: {
	courses: AdminCourse[];
	activeId: string | null;
	onSelect: (id: string) => void;
	onCreate: (title: string) => void | Promise<void>;
	onMove: (index: number, by: -1 | 1) => void;
}) {
	return (
		<div className={`${CARD} flex flex-col gap-2 self-start`}>
			<h3 className="text-3 font-semibold">Courses</h3>
			<ol className="flex flex-col gap-1">
				{courses.map((c, i) => (
					<li key={c.id} className="flex items-center gap-1">
						<button
							type="button"
							onClick={() => onSelect(c.id)}
							aria-current={c.id === activeId ? "true" : undefined}
							className={`flex-1 min-w-0 truncate rounded-md px-2 py-1 text-left text-2 ${
								c.id === activeId ? "bg-gray-a4 font-medium text-gray-12" : "text-gray-11 hover:bg-gray-a3"
							}`}
						>
							{c.title}
							{c.published ? "" : " (draft)"}
						</button>
						<Mover onMove={onMove} index={i} count={courses.length} name={c.title} />
					</li>
				))}
			</ol>
			<AddRow label="New course title" onAdd={onCreate} />
		</div>
	);
}

function CourseEditor({
	course,
	onSave,
	onDelete,
}: {
	course: AdminCourse;
	onSave: (patch: Record<string, unknown>) => Promise<unknown>;
	onDelete: () => void;
}) {
	const [title, setTitle] = useState(course.title);
	const [summary, setSummary] = useState(course.summary);
	const base = useId();
	return (
		<div className={`${CARD} flex flex-col gap-3`}>
			<div className="flex flex-col gap-1">
				<label htmlFor={`${base}-t`} className="text-2 font-medium">
					Course title
				</label>
				<input
					id={`${base}-t`}
					className={INPUT}
					value={title}
					maxLength={120}
					onChange={(e) => setTitle(e.target.value)}
					onBlur={() => title.trim() && title !== course.title && void onSave({ title })}
				/>
			</div>
			<div className="flex flex-col gap-1">
				<label htmlFor={`${base}-s`} className="text-2 font-medium">
					Summary
				</label>
				<textarea
					id={`${base}-s`}
					className={INPUT}
					rows={2}
					value={summary}
					maxLength={600}
					onChange={(e) => setSummary(e.target.value)}
					onBlur={() => summary !== course.summary && void onSave({ summary })}
				/>
			</div>
			<SalesPageField value={course.sales_page ?? ""} what="the locked lessons" onSave={(body) => void onSave({ sales_page: body })} />
			<fieldset className="flex flex-wrap items-center gap-2">
				<legend className="mb-1 text-2 font-medium">Square color</legend>
				{COURSE_COLORS.map((c) => (
					<label key={c} className="flex items-center gap-1 text-2">
						<input type="radio" name={`${base}-c`} checked={course.color === c} onChange={() => void onSave({ color: c })} />
						{c}
					</label>
				))}
			</fieldset>
			<div className="flex flex-wrap items-center gap-3">
				<label className="flex items-center gap-2 text-2">
					<input type="checkbox" checked={course.published} onChange={(e) => void onSave({ published: e.target.checked })} />
					Published
				</label>
				<span className="flex-1" />
				<DeleteButton what="this course and all its lessons" onDelete={onDelete} />
			</div>
		</div>
	);
}

/** The owner's sales page for a locked board or course: Markdown with a preview, saved when the box loses focus. */
export function SalesPageField({ value, what, onSave }: { value: string; what: string; onSave: (body: string) => void }) {
	const [body, setBody] = useState(value);
	const [preview, setPreview] = useState(false);
	const id = useId();
	return (
		<div className="flex flex-col gap-1">
			<div className="flex items-center gap-2">
				<label htmlFor={id} className="flex-1 text-2 font-medium">
					Sales page
				</label>
				<button type="button" className={SECONDARY} aria-pressed={preview} onClick={() => setPreview(!preview)}>
					{preview ? "Write" : "Preview"}
				</button>
			</div>
			{preview ? (
				<div className="min-h-24 rounded-md border border-gray-a4 p-3">
					{body.trim() ? <LessonBody markdown={body} title="Sales page" /> : <p className={MUTED}>Nothing written yet.</p>}
				</div>
			) : (
				<textarea
					id={id}
					className={INPUT}
					rows={8}
					value={body}
					maxLength={SALES_PAGE_MAX}
					placeholder="Why join? Markdown works: ## headings, lists, images and video links."
					onChange={(e) => setBody(e.target.value)}
					onBlur={() => body !== value && onSave(body)}
				/>
			)}
			<p className={MUTED}>
				People without access see this in place of {what}, with the title, the summary and an Unlock button for each product on
				sale that opens it (Access). With no product on sale, the page says so.
			</p>
		</div>
	);
}

export function DeleteButton({ what, onDelete }: { what: string; onDelete: () => void }) {
	const [asking, setAsking] = useState(false);
	return asking ? (
		<span className="flex items-center gap-2 text-2">
			Delete {what}? This cannot be undone.
			<button type="button" className={`${SECONDARY} text-red-11`} onClick={onDelete}>
				Delete
			</button>
			<button type="button" className={SECONDARY} onClick={() => setAsking(false)}>
				Keep
			</button>
		</span>
	) : (
		<button type="button" className={`${SECONDARY} text-red-11`} onClick={() => setAsking(true)}>
			Delete
		</button>
	);
}

function LessonList({
	lessons,
	activeId,
	onSelect,
	onCreate,
	onMove,
}: {
	lessons: AdminLesson[];
	activeId: string | null;
	onSelect: (id: string) => void;
	onCreate: (title: string) => void | Promise<void>;
	onMove: (index: number, by: -1 | 1) => void;
}) {
	return (
		<div className={`${CARD} flex flex-col gap-2`}>
			<h3 className="text-3 font-semibold">Lessons</h3>
			{lessons.length === 0 ? <p className={MUTED}>No lessons yet. The first one you add is free to everyone.</p> : null}
			<ol className="flex flex-col gap-1">
				{lessons.map((l, i) => (
					<li key={l.id} className="flex items-center gap-1">
						<button
							type="button"
							onClick={() => onSelect(l.id)}
							aria-current={l.id === activeId ? "true" : undefined}
							className={`flex-1 min-w-0 truncate rounded-md px-2 py-1 text-left text-2 ${
								l.id === activeId ? "bg-gray-a4 font-medium text-gray-12" : "text-gray-11 hover:bg-gray-a3"
							}`}
						>
							{i + 1}. {l.title} · {l.kind} · {l.access}
							{l.published ? "" : " · draft"}
						</button>
						<Mover onMove={onMove} index={i} count={lessons.length} name={l.title} />
					</li>
				))}
			</ol>
			<AddRow label="New lesson title" onAdd={onCreate} />
		</div>
	);
}

function LessonEditor({
	lesson,
	connections,
	onSave,
	onDelete,
	onUploaded,
	onError,
}: {
	lesson: AdminLesson;
	connections: Connection[];
	onSave: (patch: Record<string, unknown>) => Promise<unknown>;
	onDelete: () => void;
	onUploaded: () => Promise<void>;
	onError: (message: string) => void;
}) {
	const [title, setTitle] = useState(lesson.title);
	const [summary, setSummary] = useState(lesson.summary);
	const [body, setBody] = useState(lesson.body);
	const [preview, setPreview] = useState(false);
	const [steps, setSteps] = useState<LessonTourStep[]>(lesson.tour_steps ?? []);
	const base = useId();
	const dirty = title !== lesson.title || summary !== lesson.summary || body !== lesson.body;

	return (
		<div className={`${CARD} flex flex-col gap-3`}>
			<h3 className="text-3 font-semibold">Lesson</h3>
			<div className="flex flex-col gap-1">
				<label htmlFor={`${base}-t`} className="text-2 font-medium">
					Title
				</label>
				<input id={`${base}-t`} className={INPUT} value={title} maxLength={160} onChange={(e) => setTitle(e.target.value)} />
			</div>
			<div className="flex flex-col gap-1">
				<label htmlFor={`${base}-s`} className="text-2 font-medium">
					Summary (shown in the list and to people the lesson is locked for)
				</label>
				<textarea id={`${base}-s`} className={INPUT} rows={2} value={summary} maxLength={600} onChange={(e) => setSummary(e.target.value)} />
			</div>
			<div className="flex flex-wrap gap-4">
				<fieldset className="flex items-center gap-3">
					<legend className="mb-1 text-2 font-medium">Kind</legend>
					{(["article", "video", "tour"] as const).map((k) => (
						<label key={k} className="flex items-center gap-1 text-2">
							<input type="radio" name={`${base}-k`} checked={lesson.kind === k} onChange={() => void onSave({ kind: k })} />
							{k}
						</label>
					))}
				</fieldset>
				<fieldset className="flex items-center gap-3">
					<legend className="mb-1 text-2 font-medium">Who can open it</legend>
					<label className="flex items-center gap-1 text-2">
						<input type="radio" name={`${base}-a`} checked={lesson.access === "free"} onChange={() => void onSave({ access: "free" })} />
						everyone (free)
					</label>
					<label className="flex items-center gap-1 text-2">
						<input type="radio" name={`${base}-a`} checked={lesson.access === "locked"} onChange={() => void onSave({ access: "locked" })} />
						people with an unlock
					</label>
				</fieldset>
				<label className="flex items-center gap-2 self-end text-2">
					<input type="checkbox" checked={lesson.published} onChange={(e) => void onSave({ published: e.target.checked })} />
					Published
				</label>
			</div>

			<VideoEditor lesson={lesson} connections={connections} onSave={onSave} onUploaded={onUploaded} onError={onError} />

			{lesson.kind === "tour" ? <TourStepsEditor steps={steps} setSteps={setSteps} onSave={(s) => onSave({ tour_steps: s })} /> : null}

			<div className="flex flex-col gap-1">
				<div className="flex items-center gap-2">
					<label htmlFor={`${base}-b`} className="text-2 font-medium">
						Text (Markdown: # headings, **bold**, *italic*, lists, &gt; quotes, [links](https://…), ![images](https://…); a line with
						only a YouTube or Vimeo link shows the video)
					</label>
					<span className="flex-1" />
					<button type="button" className={SECONDARY} aria-pressed={preview} onClick={() => setPreview((p) => !p)}>
						{preview ? "Edit" : "Preview"}
					</button>
				</div>
				{preview ? (
					<div className="rounded-md border border-gray-a5 bg-gray-1 p-4">
						<LessonBody markdown={body} title={title} />
					</div>
				) : (
					<textarea
						id={`${base}-b`}
						className={`${INPUT} font-mono text-2`}
						rows={16}
						value={body}
						onChange={(e) => setBody(e.target.value)}
					/>
				)}
			</div>
			<div className="flex flex-wrap items-center gap-3">
				<button
					type="button"
					className={PRIMARY}
					disabled={!dirty || !title.trim()}
					onClick={() => void onSave({ title, summary, body })}
				>
					Save lesson
				</button>
				{dirty ? <span className={MUTED}>Unsaved changes</span> : null}
				<span className="flex-1" />
				<DeleteButton what="this lesson" onDelete={onDelete} />
			</div>
		</div>
	);
}

function VideoEditor({
	lesson,
	connections,
	onSave,
	onUploaded,
	onError,
}: {
	lesson: AdminLesson;
	connections: Connection[];
	onSave: (patch: Record<string, unknown>) => Promise<unknown>;
	onUploaded: () => Promise<void>;
	onError: (message: string) => void;
}) {
	const base = useId();
	const [link, setLink] = useState(lesson.video && "url" in lesson.video ? lesson.video.url : "");
	const [connectionId, setConnectionId] = useState(connections[0]?.id ?? "");
	const [bucket, setBucket] = useState("");
	const [folder, setFolder] = useState("training");
	const [progress, setProgress] = useState<number | null>(null);
	const connection = connections.find((c) => c.id === connectionId);

	const upload = async (file: File) => {
		if (!connection) return;
		try {
			// No percentage until an upload that can report one starts: "0%" showed while the address was being asked for.
			setProgress(-1);
			const got = (await post("videoUpload", {
				id: lesson.id,
				connection_id: connection.id,
				provider: connection.provider,
				bucket: bucket.trim() || undefined,
				folder: folder.trim() || undefined,
				name: file.name,
				content_type: file.type || "video/mp4",
			})) as { upload: DirectUploadAddress; video: unknown };
			if (got.upload.upload_form || isXetUpload(got.upload)) {
				// A form, or Hugging Face's chunked upload: sent the one shared way, which cannot say how far it is.
				const sent = await sendDirectUpload(got.upload, file, { name: file.name });
				if (!sent.ok) throw new Error(`The upload failed (${sent.status}).`);
			} else {
				await new Promise<void>((resolve, reject) => {
					const xhr = new XMLHttpRequest();
					xhr.open(got.upload.upload_method || "PUT", got.upload.upload_url);
					for (const [k, v] of Object.entries(got.upload.upload_headers ?? {})) xhr.setRequestHeader(k, v);
					xhr.upload.onprogress = (e) => e.lengthComputable && setProgress(Math.round((e.loaded / e.total) * 100));
					xhr.onload = () => (xhr.status < 300 ? resolve() : reject(new Error(`The upload failed (${xhr.status}).`)));
					xhr.onerror = () => reject(new Error("The upload failed."));
					xhr.send(file);
				});
			}
			await post("confirmVideo", { id: lesson.id, video: got.video });
			await onUploaded();
		} catch (e) {
			onError(e instanceof Error ? e.message : String(e));
		} finally {
			setProgress(null);
		}
	};

	return (
		<fieldset className="flex flex-col gap-2 rounded-md border border-gray-a4 p-3">
			<legend className="px-1 text-2 font-medium">Video</legend>
			{lesson.video ? (
				<p className="text-2">
					Now: {"url" in lesson.video ? lesson.video.url : `${lesson.video.name} (in your ${lesson.video.provider} storage)`}{" "}
					<button type="button" className="underline" onClick={() => void onSave({ video_url: null })}>
						Remove
					</button>
				</p>
			) : (
				<p className={MUTED}>No video.</p>
			)}
			<div className="flex flex-col gap-1">
				<label htmlFor={`${base}-l`} className="text-2">
					A link: YouTube, Vimeo or a video file's https address
				</label>
				<div className="flex gap-2">
					<input id={`${base}-l`} className={INPUT} value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://" />
					<button type="button" className={SECONDARY} onClick={() => void onSave({ video_url: link.trim() || null })}>
						Set link
					</button>
				</div>
			</div>
			<div className="flex flex-col gap-1">
				<p className="text-2">
					Or upload a file to your own storage. A private Hugging Face bucket is the usual choice: the video plays through this
					site, so the bucket stays private.
				</p>
				{connections.length === 0 ? (
					<p className={MUTED}>
						No storage connected. Connect Hugging Face or S3 in{" "}
						<a href="/app/settings?settings=storage" className="underline">
							Settings → Storage
						</a>
						.
					</p>
				) : (
					<div className="grid gap-2 sm:grid-cols-3">
						<label className="flex flex-col gap-1 text-2">
							Storage
							<select className={INPUT} value={connectionId} onChange={(e) => setConnectionId(e.target.value)}>
								{connections.map((c) => (
									<option key={c.id} value={c.id}>
										{c.label}
									</option>
								))}
							</select>
						</label>
						<label className="flex flex-col gap-1 text-2">
							Bucket (Hugging Face, S3)
							<input className={INPUT} value={bucket} onChange={(e) => setBucket(e.target.value)} placeholder="owner/bucket" />
						</label>
						<label className="flex flex-col gap-1 text-2">
							Folder
							<input className={INPUT} value={folder} onChange={(e) => setFolder(e.target.value)} />
						</label>
						<label className="flex flex-col gap-1 text-2 sm:col-span-3">
							Video file (MP4, WebM or MOV)
							<input
								type="file"
								accept="video/mp4,video/webm,video/quicktime,video/x-m4v"
								disabled={progress !== null}
								onChange={(e) => {
									const f = e.target.files?.[0];
									e.target.value = "";
									if (f) void upload(f);
								}}
							/>
						</label>
						{progress !== null ? (
							<p role="status" className="text-2 sm:col-span-3">
								Uploading…{progress >= 0 ? ` ${progress}%` : ""}
							</p>
						) : null}
					</div>
				)}
			</div>
		</fieldset>
	);
}

function TourStepsEditor({
	steps,
	setSteps,
	onSave,
}: {
	steps: LessonTourStep[];
	setSteps: (s: LessonTourStep[]) => void;
	onSave: (s: LessonTourStep[]) => Promise<unknown>;
}) {
	const change = (i: number, patch: Partial<LessonTourStep>) => setSteps(steps.map((s, j) => (j === i ? { ...s, ...patch } : s)));
	return (
		<fieldset className="flex flex-col gap-2 rounded-md border border-gray-a4 p-3">
			<legend className="px-1 text-2 font-medium">Tour steps</legend>
			<p className={MUTED}>
				Each step points at a part of the editor by its tour name (the <code>data-tour</code> value, for example{" "}
				<code>new-pipeline-btn</code>). Leave it empty for a step in the middle of the screen.
			</p>
			{steps.map((s, i) => (
				<div key={i} className="grid gap-2 rounded-md border border-gray-a3 p-2 sm:grid-cols-[1fr_1fr_8rem_auto]">
					<input
						className={INPUT}
						aria-label={`Step ${i + 1} title`}
						placeholder="Title"
						value={s.title}
						onChange={(e) => change(i, { title: e.target.value })}
					/>
					<input
						className={INPUT}
						aria-label={`Step ${i + 1} tour name`}
						placeholder="data-tour name"
						value={s.anchor ?? ""}
						onChange={(e) => change(i, { anchor: e.target.value.trim() || null })}
					/>
					<select
						className={INPUT}
						aria-label={`Step ${i + 1} position`}
						value={s.position}
						onChange={(e) => change(i, { position: e.target.value as LessonTourStep["position"] })}
					>
						{POSITIONS.map((p) => (
							<option key={p} value={p}>
								{p}
							</option>
						))}
					</select>
					<button type="button" className={SECONDARY} onClick={() => setSteps(steps.filter((_, j) => j !== i))}>
						Remove
					</button>
					<textarea
						className={`${INPUT} sm:col-span-4`}
						aria-label={`Step ${i + 1} text`}
						placeholder="What to say"
						rows={2}
						value={s.text}
						onChange={(e) => change(i, { text: e.target.value })}
					/>
				</div>
			))}
			<div className="flex gap-2">
				<button
					type="button"
					className={SECONDARY}
					onClick={() => setSteps([...steps, { anchor: null, title: "", text: "", position: "bottom" }])}
				>
					Add step
				</button>
				<button type="button" className={PRIMARY} onClick={() => void onSave(steps)}>
					Save steps
				</button>
			</div>
		</fieldset>
	);
}
