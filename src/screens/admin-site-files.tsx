/**
 * The site's file picker (/admin → Pages): upload, choose one already
 * uploaded or built in, or take one from the owner's own My Files, which
 * copies it, so the page keeps its picture when the original moves. Opened by
 * the picture and video fields (components/pages/file-field.tsx). Files are
 * kept by lib/pages/site-files.ts. In English, like the rest of /admin.
 */

import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { type ChooseFiles, type ChosenFile, SiteFilesContext } from "@/components/pages/file-field";
import { BUILT_IN_FILES, fileEnding, fits, type SiteFile, type SiteFileAccept, type SiteFileType, siteFileType, titleFromFilename, uploadProblem } from "@/lib/pages/site-file-types";
import { sendHighLevelUploadWithProgress } from "@/lib/storage/direct-upload";
import { INPUT, MUTED, PRIMARY, SECONDARY } from "@/src/screens/install-setup";

const ENDPOINT = "/api/pages/admin";
const MY_FILES = "/api/ghl/media/browse-shared";
const MY_FILES_PAGE = 200;

/** One file shown in the picker. */
interface Entry {
	key: string;
	name: string;
	url: string;
	type: SiteFileType;
	/** Uploaded for the site: it can be deleted. */
	site?: SiteFile;
	/** From My Files: choosing it copies it. */
	mine?: boolean;
}

interface Ask {
	accept: SiteFileAccept;
	max: number;
	files?: File[];
	onChoose: (files: ChosenFile[]) => void;
}

class RequestError extends Error {
	constructor(
		message: string,
		readonly body: Record<string, unknown>,
	) {
		super(message);
	}
}

async function json<T>(input: string, body?: unknown, signal?: AbortSignal): Promise<T> {
	const resp = await fetch(input, {
		credentials: "same-origin",
		signal,
		...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
	});
	const out = (await resp.json().catch(() => ({}))) as T & { error?: string };
	if (!resp.ok) throw new RequestError(out.error ?? `HTTP ${resp.status}`, out as Record<string, unknown>);
	return out;
}

/**
 * Uploads one file to the site's files (the shared HighLevel location) outside the picker: the
 * Design tab's icon sizes, made in the browser. Answers its address. Throws with the reason.
 */
export async function uploadSiteBlob(file: Blob, filename: string, signal?: AbortSignal): Promise<string> {
	const to = await json<{ upload_url: string; name: string }>(ENDPOINT, { action: "file-upload", filename, contentType: file.type, sizeBytes: file.size }, signal);
	const sent = await sendHighLevelUploadWithProgress(to, file, { name: to.name, signal, onProgress: () => {} });
	return sent.url;
}

/** What went wrong, for the owner. HighLevel's refusal of a file comes with its raw answer: the status is enough. */
function said(e: unknown): string {
	const message = e instanceof Error ? e.message : String(e);
	const refused = /^GHL media upload failed \((\d+)\)/.exec(message);
	return refused ? `HighLevel refused the file (${refused[1]}).` : message;
}

export function SiteFilesProvider({ children }: { children: ReactNode }) {
	const [ask, setAsk] = useState<Ask | null>(null);
	const choose = useCallback<ChooseFiles>((wanted, onChoose) => setAsk({ ...wanted, onChoose }), []);
	return (
		<SiteFilesContext.Provider value={choose}>
			{children}
			{ask && <Picker ask={ask} onClose={() => setAsk(null)} />}
		</SiteFilesContext.Provider>
	);
}

function Picker({ ask, onClose }: { ask: Ask; onClose: () => void }) {
	const dialog = useRef<HTMLDialogElement>(null);
	const upload = useRef<HTMLInputElement>(null);
	const work = useRef<AbortController | null>(null);
	const titleId = useId();
	const [tab, setTab] = useState<"site" | "mine">("site");
	const [site, setSite] = useState<{ ready: boolean; files: SiteFile[] } | null>(null);
	const [chosen, setChosen] = useState<Entry[]>([]);
	const [filter, setFilter] = useState("");
	const [progress, setProgress] = useState("");
	const [problems, setProblems] = useState<string[]>([]);
	const [over, setOver] = useState(false);
	const many = ask.max > 1;
	const busy = progress !== "";

	useEffect(() => {
		dialog.current?.showModal();
		const controller = new AbortController();
		json<{ ready: boolean; files: SiteFile[] }>(`${ENDPOINT}?section=files`, undefined, controller.signal).then(
			// One uploaded while the list was on its way stays first: HighLevel may not list it yet.
			(out) => setSite((now) => ({ ready: out.ready, files: [...(now?.files ?? []).filter((f) => !out.files.some((o) => o.id === f.id)), ...out.files] })),
			(e) => {
				if (controller.signal.aborted) return;
				setSite((now) => now ?? { ready: true, files: [] });
				setProblems((p) => [...p, `The site's files could not be listed. ${said(e)}`]);
			},
		);
		return () => {
			controller.abort();
			work.current?.abort();
		};
	}, []);

	function done(entries: Entry[]) {
		ask.onChoose(entries.slice(0, ask.max).map((e) => ({ name: e.name, url: e.url, type: e.type })));
		onClose();
	}

	/** Sends one file and answers it as an entry of the site's files. */
	async function send(file: Blob, filename: string, signal: AbortSignal, step: string): Promise<Entry> {
		const to = await json<{ upload_url: string; name: string }>(ENDPOINT, { action: "file-upload", filename, contentType: file.type, sizeBytes: file.size }, signal);
		const sent = await sendHighLevelUploadWithProgress(to, file, {
			name: to.name,
			signal,
			onProgress: (bytes) => setProgress(bytes < file.size ? `${step}: ${Math.floor((bytes / file.size) * 100)}%` : `${step}: saving…`),
		});
		const kept: SiteFile = { id: sent.fileId || sent.url, name: to.name, url: sent.url, size: file.size, type: siteFileType(filename), usedOn: [] };
		setSite((now) => ({ ready: true, files: [kept, ...(now?.files ?? [])] }));
		return { key: kept.id, name: titleFromFilename(filename), url: kept.url, type: kept.type, site: kept };
	}

	/** Runs `jobs` one after another; what failed is told, the rest is kept. */
	async function run(jobs: { label: string; go: (signal: AbortSignal, step: string) => Promise<Entry> }[], first: string[] = []): Promise<Entry[]> {
		const controller = new AbortController();
		work.current = controller;
		const failed = [...first];
		const out: Entry[] = [];
		setProblems(failed);
		for (const [index, job] of jobs.entries()) {
			const step = `${jobs.length > 1 ? `${index + 1} of ${jobs.length}, ` : ""}${job.label}`;
			setProgress(step);
			try {
				out.push(await job.go(controller.signal, step));
			} catch (e) {
				if (controller.signal.aborted) break;
				failed.push(`${job.label}: ${said(e)}`);
			}
		}
		setProgress("");
		setProblems(failed);
		return out;
	}

	async function add(files: File[]) {
		if (busy || files.length === 0) return;
		setTab("site");
		const refused: string[] = [];
		const good = files.filter((file) => {
			const problem = uploadProblem(file, ask.accept);
			if (problem) refused.push(problem);
			return !problem;
		});
		const sent = await run(
			good.map((file) => ({ label: `Uploading ${file.name}`, go: (signal, step) => send(file, file.name, signal, step) })),
			refused,
		);
		if (!many && sent.length === 1 && refused.length === 0) return done(sent);
		if (many) setChosen((now) => [...now, ...sent].slice(0, ask.max));
	}

	// Files dropped or pasted on the field itself: once, after the mount has settled (React may mount twice, and leaving stops an upload).
	const first = useRef(() => void add(ask.files ?? []));
	useEffect(() => {
		const timer = setTimeout(() => first.current(), 0);
		return () => clearTimeout(timer);
	}, []);

	/** Hands the files over, first copying those from My Files. */
	async function use(entries: Entry[]) {
		const mine = entries.filter((e) => e.mine);
		if (mine.length === 0) return done(entries);
		const copied = new Map<string, Entry>();
		await run(
			mine.map((entry) => ({
				label: `Copying ${entry.name}`,
				go: async (signal, step) => {
					const resp = await fetch(entry.url, { signal });
					if (!resp.ok) throw new Error(`the file could not be read (${resp.status}).`);
					const blob = await resp.blob();
					const problem = uploadProblem({ name: entry.name, size: blob.size }, ask.accept);
					if (problem) throw new Error(problem);
					const kept = await send(blob, entry.name, signal, step);
					copied.set(entry.key, kept);
					return kept;
				},
			})),
		);
		const ready = entries.map((e) => (e.mine ? copied.get(e.key) : e)).filter((e): e is Entry => e !== undefined);
		if (ready.length === entries.length) return done(ready);
		// Some failed: keep the copies made, so trying again doesn't copy them twice.
		if (many) setChosen(entries.map((e) => copied.get(e.key) ?? e));
	}

	function press(entry: Entry) {
		if (busy) return;
		if (!many) return void use([entry]);
		setChosen((now) => (now.some((c) => c.key === entry.key) ? now.filter((c) => c.key !== entry.key) : now.length < ask.max ? [...now, entry] : now));
	}

	/** Deletes a file; one a saved page shows only after the owner was told which (the list may be older than the page). */
	async function remove(file: SiteFile) {
		setProblems([]);
		try {
			await json(ENDPOINT, { action: "file-delete", id: file.id, anyway: file.usedOn.length > 0 });
			setSite((now) => now && { ...now, files: now.files.filter((f) => f.id !== file.id) });
			setChosen((now) => now.filter((c) => c.key !== file.id));
		} catch (e) {
			const usedOn = e instanceof RequestError && Array.isArray(e.body.usedOn) ? (e.body.usedOn as string[]) : null;
			if (usedOn) setSite((now) => now && { ...now, files: now.files.map((f) => (f.id === file.id ? { ...f, usedOn } : f)) });
			setProblems([`${file.name} was not deleted. ${said(e)}${usedOn ? " Delete it again if you still want to." : ""}`]);
		}
	}

	const needle = filter.trim().toLowerCase();
	const entries: Entry[] = [
		...(site?.files ?? []).map((f) => ({ key: f.id, name: titleFromFilename(f.name), url: f.url, type: f.type, site: f })),
		...BUILT_IN_FILES.map((f) => ({ key: f.url, name: f.name, url: f.url, type: "image" as const })),
	].filter((e) => fits(ask.accept, e.type) && (!needle || e.name.toLowerCase().includes(needle) || e.url.toLowerCase().includes(needle)));
	const canUpload = site?.ready !== false;
	const grid = (shown: Entry[]) => (
		<ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
			{shown.map((entry) => (
				<Tile key={entry.key} entry={entry} chosen={many ? chosen.some((c) => c.key === entry.key) : null} disabled={busy} onPress={() => press(entry)} onDelete={entry.site ? remove : undefined} />
			))}
		</ul>
	);

	return (
		// biome-ignore lint/a11y/noNoninteractiveElementInteractions: pasting or dropping a file is an extra way; Upload does the same
		<dialog
			ref={dialog}
			aria-labelledby={titleId}
			className="m-auto h-[min(44rem,90dvh)] w-[min(56rem,94vw)] rounded-lg border border-gray-a5 bg-gray-1 p-0 text-gray-12 backdrop:bg-black/50"
			onClose={onClose}
			onPaste={(e) => {
				if (e.clipboardData.files.length === 0) return;
				e.preventDefault();
				void add([...e.clipboardData.files]);
			}}
			onDragOver={(e) => {
				if (!e.dataTransfer.types.includes("Files")) return;
				e.preventDefault();
				setOver(true);
			}}
			onDragLeave={(e) => {
				if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
			}}
			onDrop={(e) => {
				e.preventDefault();
				setOver(false);
				void add([...e.dataTransfer.files]);
			}}
		>
			<div className={`flex h-full flex-col ${over ? "bg-accent-a3" : ""}`}>
				<div className="flex flex-col gap-3 border-b border-gray-a4 p-4">
					<div className="flex items-center gap-2">
						<h2 id={titleId} className="flex-1 text-4 font-semibold">
							{many ? "Choose files" : ask.accept === "video" ? "Choose a video" : ask.accept === "image" ? "Choose a picture" : "Choose a file"}
						</h2>
						<button type="button" className={SECONDARY} onClick={() => dialog.current?.close()}>
							{busy ? "Stop and close" : "Close"}
						</button>
					</div>
					<div className="flex flex-wrap items-center gap-2">
						{(["site", "mine"] as const).map((t) => (
							<button key={t} type="button" aria-pressed={tab === t} className={`${SECONDARY} ${tab === t ? "bg-gray-a4 font-medium" : ""}`} onClick={() => setTab(t)}>
								{t === "site" ? "Site files" : "My Files"}
							</button>
						))}
						<input className={`${INPUT} min-w-40 flex-1`} type="search" aria-label="Find a file" placeholder="Find a file" value={filter} onChange={(e) => setFilter(e.target.value)} />
						<button type="button" className={PRIMARY} disabled={busy || !canUpload} onClick={() => upload.current?.click()}>
							Upload
						</button>
						<input
							ref={upload}
							type="file"
							hidden
							multiple={many}
							accept={ask.accept === "image" ? "image/*" : ask.accept === "video" ? "video/mp4,video/webm" : undefined}
							onChange={(e) => {
								void add([...(e.target.files ?? [])]);
								e.target.value = "";
							}}
						/>
					</div>
					<p className={MUTED}>
						{!canUpload
							? "This site has no HighLevel location to keep files in, so only the built-in pictures are here. Paste the address of anything else in the field."
							: tab === "site"
								? "Drop or paste files anywhere here to upload them. Site files are public: anyone with a file's address can open it."
								: "Choosing one of your own files makes a public copy of it in Site files."}
					</p>
					<output className="text-2 empty:hidden">{progress}</output>
					{problems.length > 0 && (
						<div role="alert" className="text-2 text-red-11">
							{problems.map((p) => (
								<p key={p}>{p}</p>
							))}
						</div>
					)}
				</div>
				<div className="flex-1 overflow-y-auto p-4">
					{tab === "mine" ? (
						<MyFiles accept={ask.accept} filter={needle} disabled={busy} grid={grid} />
					) : (
						<>
							{site === null && <p className={MUTED}>Loading the site's files…</p>}
							{site !== null && entries.length === 0 && <p className={MUTED}>{needle ? "No file has that name." : "Nothing here yet. Upload one to start."}</p>}
							{grid(entries)}
						</>
					)}
				</div>
				{many && (
					<div className="flex flex-wrap items-center gap-3 border-t border-gray-a4 p-4">
						<button type="button" className={PRIMARY} disabled={busy || chosen.length === 0} onClick={() => void use(chosen)}>
							{chosen.length === 0 ? "Add" : `Add ${chosen.length} ${chosen.length === 1 ? "file" : "files"}`}
						</button>
						<span className={MUTED}>{chosen.length >= ask.max ? `That is the most this block holds.` : "Press the files you want."}</span>
					</div>
				)}
			</div>
		</dialog>
	);
}

function Tile({
	entry,
	chosen,
	disabled,
	onPress,
	onDelete,
}: {
	entry: Entry;
	/** null: one is chosen by pressing it. */
	chosen: boolean | null;
	disabled: boolean;
	onPress: () => void;
	onDelete?: (file: SiteFile) => Promise<void>;
}) {
	const [asking, setAsking] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const usedOn = entry.site?.usedOn ?? [];
	return (
		<li className={`flex flex-col gap-1 rounded-md border p-2 text-2 ${chosen ? "border-accent-9 bg-accent-a3" : "border-gray-a4"}`}>
			<button
				type="button"
				className="flex flex-col gap-1 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-9 disabled:opacity-60"
				aria-pressed={chosen ?? undefined}
				disabled={disabled || !entry.url}
				onClick={onPress}
			>
				<span className="flex h-24 w-full items-center justify-center overflow-hidden rounded bg-gray-a3">
					{entry.type === "image" ? (
						<img src={entry.url} alt="" loading="lazy" className="max-h-full max-w-full object-contain" />
					) : entry.type === "video" ? (
						<video src={entry.url} muted preload="metadata" tabIndex={-1} className="max-h-full max-w-full" />
					) : (
						<span className="text-4 font-medium uppercase text-gray-11">{fileEnding(entry.url) || fileEnding(entry.name) || "file"}</span>
					)}
				</span>
				<span className="w-full truncate" title={entry.name}>
					{entry.name}
				</span>
			</button>
			{usedOn.length > 0 && <span className={MUTED}>Used on {usedOn.join(", ")}</span>}
			{!entry.site && !entry.mine && <span className={MUTED}>Built in</span>}
			{entry.site && onDelete ? (
				asking ? (
					<span className="flex flex-wrap items-center gap-1">
						<span className="w-full">{usedOn.length > 0 ? "Delete for good? Those pages will miss it." : "Delete for good? No saved page uses it."}</span>
						<button
							type="button"
							className={`${SECONDARY} text-red-11`}
							disabled={deleting}
							aria-label={`Delete ${entry.name} for good`}
							onClick={async () => {
								setDeleting(true);
								await onDelete(entry.site as SiteFile);
								setDeleting(false);
								setAsking(false);
							}}
						>
							Delete
						</button>
						<button type="button" className={SECONDARY} onClick={() => setAsking(false)}>
							Keep
						</button>
					</span>
				) : (
					<button type="button" className="self-start text-gray-11 underline hover:text-gray-12" disabled={disabled} aria-label={`Delete ${entry.name}`} onClick={() => setAsking(true)}>
						Delete
					</button>
				)
			) : null}
		</li>
	);
}

interface MyItem {
	id: string;
	type: "file" | "folder";
	name: string;
	url: string;
}

/** The owner's own library (the editor's My Files), a folder at a time. */
function MyFiles({ accept, filter, disabled, grid }: { accept: SiteFileAccept; filter: string; disabled: boolean; grid: (entries: Entry[]) => ReactNode }) {
	const [path, setPath] = useState<{ id: string; name: string }[]>([]);
	const [items, setItems] = useState<MyItem[]>([]);
	const [state, setState] = useState<{ loading: boolean; more: boolean; error: string }>({ loading: true, more: false, error: "" });
	const request = useRef<AbortController | null>(null);
	const folder = path.at(-1)?.id ?? "";

	const load = useCallback(async (parent: string, offset: number) => {
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		if (offset === 0) setItems([]);
		setState({ loading: true, more: false, error: "" });
		try {
			const query = new URLSearchParams({ offset: String(offset), limit: String(MY_FILES_PAGE), ...(parent ? { parent_id: parent } : {}) });
			const out = await json<{ items: MyItem[]; has_more?: boolean; _error?: string }>(`${MY_FILES}?${query}`, undefined, controller.signal);
			setItems((now) => [...now, ...out.items]);
			setState({ loading: false, more: out.has_more === true, error: out._error ?? "" });
		} catch (e) {
			if (!controller.signal.aborted) setState({ loading: false, more: false, error: said(e) });
		}
	}, []);

	useEffect(() => {
		void load(folder, 0);
		return () => request.current?.abort();
	}, [folder, load]);

	const named = items.filter((i) => !filter || i.name.toLowerCase().includes(filter));
	const folders = named.filter((i) => i.type === "folder");
	const files = named
		.filter((i) => i.type === "file" && i.url)
		.map((i): Entry => ({ key: `mine-${i.id}`, name: i.name, url: i.url, type: siteFileType(i.name), mine: true }))
		.filter((e) => fits(accept, e.type));
	return (
		<div className="flex flex-col gap-3">
			<nav aria-label="Folder" className="flex flex-wrap items-center gap-1 text-2">
				{[{ id: "", name: "My Files" }, ...path].map((part, index) => (
					<span key={part.id || "root"}>
						{index > 0 ? " / " : ""}
						{index === path.length ? (
							<span aria-current="page">{part.name}</span>
						) : (
							<button type="button" className="underline" disabled={disabled} onClick={() => setPath(path.slice(0, index))}>
								{part.name}
							</button>
						)}
					</span>
				))}
			</nav>
			{folders.length > 0 && (
				<ul className="flex flex-wrap gap-2">
					{folders.map((f) => (
						<li key={f.id}>
							<button type="button" className={SECONDARY} disabled={disabled} onClick={() => setPath([...path, { id: f.id, name: f.name }])}>
								<span aria-hidden="true">📁 </span>
								{f.name}
							</button>
						</li>
					))}
				</ul>
			)}
			{grid(files)}
			{state.loading && <p className={MUTED}>Loading your files…</p>}
			{state.error && (
				<p role="alert" className="text-2 text-red-11">
					{state.error}
				</p>
			)}
			{!state.loading && !state.error && files.length === 0 && folders.length === 0 && (
				<p className={MUTED}>{accept === "image" ? "No pictures here." : accept === "video" ? "No MP4 or WebM videos here." : "No files here."}</p>
			)}
			{state.more && !state.loading && (
				<button type="button" className={`${SECONDARY} self-start`} onClick={() => void load(folder, items.length)}>
					Show more
				</button>
			)}
		</div>
	);
}
