"use client";

/**
 * The Puck visual editor (@puckeditor/core, MIT) for a page's blocks in
 * /admin → Pages, beside the block list editor (components/pages/
 * page-editor.tsx). Loaded only when the "Visual editor" switch is on
 * (React.lazy, src/screens/admin-visual-editor.tsx), so neither /admin's
 * first load nor any public page carries it.
 *
 * It edits the same block list: blocks go in through lib/pages/puck-adapter.ts
 * and come out the same way on every change. Save in Puck's top bar is the
 * page's own save (the same function, state and messages as the buttons under
 * the editor). The canvas is drawn by the blocks' own views with the
 * homepage's stylesheet, inside Puck's frame.
 *
 * The page's rules, where Puck can hold them: the header first and the footer
 * last (moved back after a drag), at most one of each (and of the live
 * editor): not offered again while the page has one, no Duplicate. Hidden
 * blocks are dimmed on the canvas.
 */

import "@puckeditor/core/no-external.css";
import { ActionBar, createUsePuck, type Data, Puck, type Viewport } from "@puckeditor/core";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { pagePuckConfig } from "@/components/pages/puck-config";
import { blockType } from "@/lib/pages/blocks";
import type { EditRules } from "@/lib/pages/kind-settings";
import type { PageKind } from "@/lib/pages/kinds";
import { blocksToPuck, type PuckItem, type PuckPageData, puckToBlocks } from "@/lib/pages/puck-adapter";
import type { BlockViewContext, PageBlock } from "@/lib/pages/types";

const usePuck = createUsePuck();

/** Header first, footer last: what the page draws anyway, so the canvas shows it too. */
function inOrder(content: PuckItem[]): PuckItem[] | null {
	const header = content.findIndex((c) => c.type === "header");
	const footer = content.findIndex((c) => c.type === "footer");
	const headerOk = header <= 0;
	const footerOk = footer === -1 || footer === content.length - 1;
	if (headerOk && footerOk) return null;
	const rest = content.filter((c) => c.type !== "header" && c.type !== "footer");
	return [...(header >= 0 ? [content[header]] : []), ...rest, ...(footer >= 0 ? [content[footer]] : [])];
}

function KeepOrder() {
	const content = usePuck((s) => s.appState.data.content) as PuckItem[];
	const dispatch = usePuck((s) => s.dispatch);
	useEffect(() => {
		const fixed = inOrder(content);
		if (fixed) dispatch({ type: "setData", data: { content: fixed as never }, recordHistory: false } as never);
	}, [content, dispatch]);
	return null;
}

const ROOT_ZONE = "root:default-zone";

/**
 * Puck moves and adds blocks only by dragging. These are the keyboard's way:
 * Move up / Move down on the selected block's bar, and "Add a block" in the top bar.
 */
function MoveActions({ plain = false }: { plain?: boolean }) {
	const selected = usePuck((s) => s.selectedItem);
	const getSelectorForId = usePuck((s) => s.getSelectorForId);
	const count = usePuck((s) => s.appState.data.content.length);
	const dispatch = usePuck((s) => s.dispatch);
	// One value each: a selector that returns a new object every time never settles.
	const canDrag = usePuck((s) => (s.selectedItem ? s.getPermissions({ item: s.selectedItem }).drag !== false : false));
	const canDelete = usePuck((s) => (s.selectedItem ? s.getPermissions({ item: s.selectedItem }).delete !== false : false));
	if (!selected) return null;
	const at = getSelectorForId(selected.props.id);
	if (!at || at.zone !== ROOT_ZONE) return null;
	const move = (by: -1 | 1) => {
		const to = at.index + by;
		if (to < 0 || to >= count) return;
		dispatch({ type: "reorder", sourceIndex: at.index, destinationIndex: to, destinationZone: at.zone });
		dispatch({ type: "setUi", ui: { itemSelector: { index: to, zone: at.zone } } });
	};
	if (plain) {
		const button = "rounded-md border border-gray-a5 px-3 py-1 text-2 text-gray-12 hover:bg-gray-a3 disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-9";
		const name = blockType(selected.type)?.label ?? "block";
		if (!canDrag && !canDelete) return null;
		return (
			<div className="flex flex-wrap gap-2 border-b border-gray-a4 px-4 py-3">
				{canDrag ? (
					<>
						<button type="button" className={button} disabled={at.index === 0} onClick={() => move(-1)}>
							Move up
						</button>
						<button type="button" className={button} disabled={at.index === count - 1} onClick={() => move(1)}>
							Move down
						</button>
					</>
				) : null}
				{canDelete ? (
					<button
						type="button"
						className={button}
						onClick={() => {
							if (!window.confirm(`Delete this ${name} block? Undo brings it back.`)) return;
							dispatch({ type: "remove", index: at.index, zone: at.zone });
							dispatch({ type: "setUi", ui: { itemSelector: null } });
						}}
					>
						Delete block
					</button>
				) : null}
			</div>
		);
	}
	if (!canDrag) return null;
	return (
		<>
			<ActionBar.Action label="Move up" disabled={at.index === 0} onClick={() => move(-1)}>
				↑
			</ActionBar.Action>
			<ActionBar.Action label="Move down" disabled={at.index === count - 1} onClick={() => move(1)}>
				↓
			</ActionBar.Action>
		</>
	);
}

function AddBlock() {
	const config = usePuck((s) => s.config);
	const content = usePuck((s) => s.appState.data.content) as PuckItem[];
	const selected = usePuck((s) => s.selectedItem);
	const getSelectorForId = usePuck((s) => s.getSelectorForId);
	const dispatch = usePuck((s) => s.dispatch);
	const choices = Object.entries(config.components).filter(([, c]) => c.permissions?.insert !== false);
	if (choices.length === 0) return null;
	return (
		<select
			aria-label="Add a block"
			className="rounded-md border border-gray-a5 bg-gray-1 px-2 py-1 text-2"
			value=""
			onChange={(e) => {
				const type = e.target.value;
				if (!type) return;
				const after = selected ? getSelectorForId(selected.props.id) : undefined;
				const footer = content.findIndex((c) => c.type === "footer");
				const end = footer >= 0 && type !== "footer" ? footer : content.length;
				const index = after && after.zone === ROOT_ZONE ? Math.min(after.index + 1, end) : end;
				dispatch({ type: "insert", componentType: type, destinationIndex: index, destinationZone: ROOT_ZONE });
				dispatch({ type: "setUi", ui: { itemSelector: { index, zone: ROOT_ZONE } } });
			}}
		>
			<option value="">Add a block…</option>
			{choices.map(([type, c]) => (
				<option key={type} value={type}>
					{c.label ?? type}
				</option>
			))}
		</select>
	);
}

/** Puck's Outline and Blocks tabs can't be reached by Tab: this chooses a block from the keyboard. */
function ChooseBlock() {
	const content = usePuck((s) => s.appState.data.content) as PuckItem[];
	const selected = usePuck((s) => s.selectedItem);
	const dispatch = usePuck((s) => s.dispatch);
	return (
		<select
			aria-label="Choose a block to edit"
			className="max-w-52 rounded-md border border-gray-a5 bg-gray-1 px-2 py-1 text-2"
			value={selected?.props.id ?? ""}
			onChange={(e) => {
				const index = content.findIndex((c) => c.props.id === e.target.value);
				dispatch({ type: "setUi", ui: { itemSelector: index >= 0 ? { index, zone: ROOT_ZONE } : null } });
			}}
		>
			<option value="">Choose a block…</option>
			{content.map((c, i) => {
				const words = ["text", "headline", "title", "quote", "label", "liveNote"].map((k) => c.props[k]).find((v) => typeof v === "string" && v.trim());
				return (
					<option key={c.props.id} value={c.props.id}>
						{i + 1}. {blockType(c.type)?.label ?? String(c.props._type ?? c.type)}
						{typeof words === "string" ? `: ${words.slice(0, 40)}` : ""}
					</option>
				);
			})}
		</select>
	);
}

/** One of the page's save buttons, as the page shows it under the editor. */
export interface SaveAction {
	label: string;
	disabled: boolean;
	onClick: () => void;
	primary?: boolean;
}

/** The page's save buttons, shown in Puck's top bar, and what it says of saving, shown above it. */
export interface SaveState {
	actions: SaveAction[];
	busy: boolean;
	dirty: boolean;
	error: string;
	notice: string;
}

const SaveContext = createContext<SaveState | null>(null);

const BAR_BUTTON =
	"whitespace-nowrap rounded-md border px-3 py-1 text-2 font-medium disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-9";

function SaveBar() {
	const save = useContext(SaveContext);
	if (!save) return null;
	return (
		<>
			{save.actions.map((a) => (
				<button
					key={a.label}
					type="button"
					className={`${BAR_BUTTON} ${a.primary ? "border-transparent bg-gray-12 text-gray-1 hover:opacity-90" : "border-gray-a6 bg-gray-1 text-gray-12 hover:bg-gray-a3"}`}
					disabled={a.disabled}
					onClick={a.onClick}
				>
					{a.label}
				</button>
			))}
		</>
	);
}

/**
 * What the page says of saving, on a line of its own above Puck's top bar: inside the
 * bar it was squeezed to a word a line. The line is always there, so nothing below it moves.
 */
function SaveLine({ save }: { save: SaveState }) {
	const said = save.busy ? "Saving…" : save.notice || (save.dirty ? "Not saved yet." : "No unsaved changes.");
	return (
		<div className="flex min-h-8 shrink-0 items-center justify-end border-b border-gray-a5 px-4 py-1 text-right text-1 leading-snug">
			<output className="text-gray-11">{save.error ? "" : said}</output>
			{save.error ? (
				<span role="alert" className="text-red-11">
					{save.error}
				</span>
			) : null}
		</div>
	);
}

/**
 * Names Puck leaves off (its preview frame, its zoom choice), given here, and Puck's
 * drawer headings darker so they read (WCAG contrast). What Puck draws inside its own
 * parts is otherwise its own.
 */
function NameControls() {
	useEffect(() => {
		const root = document.querySelector(".ae-puck");
		if (!root) return;
		const name = () => {
			for (const frame of root.querySelectorAll("iframe:not([title])")) frame.setAttribute("title", "The page, as visitors see it");
			for (const zoom of root.querySelectorAll('select[class*="zoomSelect"]:not([aria-label])')) zoom.setAttribute("aria-label", "Zoom");
		};
		name();
		const watch = new MutationObserver(name);
		watch.observe(root, { subtree: true, childList: true });
		return () => watch.disconnect();
	}, []);
	return null;
}

const HOST_CSS = '.ae-puck button[aria-controls^="puck-drawer-category"]>div:first-child{color:#4a4a4a}';

const known = (type: string) => blockType(type) !== undefined;

/** Puck's overrides: made once, so its bars keep their focus while the page above re-renders. */
/** Somewhere a key types: a field, or words on the canvas. */
function typesText(target: EventTarget | null): boolean {
	if (!(target instanceof Element)) return false;
	const tag = target.tagName.toLowerCase();
	if (tag === "input" || tag === "textarea" || tag === "select") return true;
	if ((target as HTMLElement).isContentEditable) return true;
	return target.closest("[contenteditable]:not([contenteditable=false])") !== null;
}

/**
 * Puck deletes the selected block on Backspace or Delete whenever no field has the cursor, with
 * no question asked: a Backspace pressed after clicking off a heading took a whole block away.
 * Those keys are stopped before Puck hears them (on the page and on the canvas frame); a block
 * goes only by its trash button or "Delete block". Typing is untouched.
 */
function useNoKeyDelete(target: Window | null | undefined) {
	useEffect(() => {
		if (!target) return;
		const stop = (e: KeyboardEvent) => {
			if ((e.key === "Backspace" || e.key === "Delete") && !typesText(e.target)) e.stopPropagation();
		};
		target.addEventListener("keydown", stop, true);
		return () => target.removeEventListener("keydown", stop, true);
	}, [target]);
}

function NoKeyDelete({ frame }: { frame?: Document }) {
	useNoKeyDelete(frame ? frame.defaultView : typeof window === "undefined" ? null : window);
	return null;
}

const OVERRIDES = {
	headerActions: (): ReactNode => (
		<>
			<KeepOrder />
			<NoKeyDelete />
			<NameControls />
			<ChooseBlock />
			<AddBlock />
			<SaveBar />
		</>
	),
	iframe: ({ children, document }: { children: ReactNode; document?: Document }) => (
		<>
			<NoKeyDelete frame={document} />
			{children}
		</>
	),
	fields: ({ children }: { children: ReactNode }) => (
		<>
			<MoveActions plain />
			{children}
		</>
	),
	actionBar: ({ label, children, parentAction, dragHandle }: { label?: string; children: ReactNode; parentAction: ReactNode; dragHandle?: ReactNode }) => (
		<ActionBar>
			<ActionBar.Group>
				{parentAction}
				{label ? <ActionBar.Label label={label} /> : null}
			</ActionBar.Group>
			<ActionBar.Group>
				<MoveActions />
				{children}
			</ActionBar.Group>
			{dragHandle ? <ActionBar.Group>{dragHandle}</ActionBar.Group> : null}
		</ActionBar>
	),
};

/**
 * Puck's canvas puts its viewport into its first undo step each time these change, and
 * with the page as it is then: new objects on every render made a first edit overwrite
 * the page it started from, so undo had nothing to go back to. Constants, never inline.
 */
const IFRAME = { enabled: true, syncHostStyles: false, waitForStyles: false } as const;
const VIEWPORTS: Viewport[] = [
	{ width: 1280, label: "Desktop", icon: "Monitor" },
	{ width: 820, label: "Tablet", icon: "Tablet" },
	{ width: 390, label: "Phone", icon: "Smartphone" },
];

export default function PuckPageEditor({
	kind,
	blocks,
	onChange,
	context,
	title,
	fallback,
	site = false,
	rules,
	label,
	save,
}: {
	kind: PageKind;
	blocks: PageBlock[];
	onChange: (blocks: PageBlock[]) => void;
	context: BlockViewContext;
	/** A site page's title, its heading on the canvas when it has no hero. */
	title?: string;
	fallback?: { header: PageBlock | null; footer: PageBlock | null };
	site?: boolean;
	rules?: EditRules;
	/** In Puck's top bar. */
	label: string;
	/** The page's save buttons and messages. */
	save: SaveState;
}) {
	const emitted = useRef<PageBlock[]>(blocks);
	const [start, setStart] = useState<{ key: number; data: PuckPageData }>(() => ({ key: 0, data: blocksToPuck(blocks, known) }));
	// Blocks from outside (another language, Discard changes): start again from them. The
	// same blocks back (read again after Save) change nothing: Puck keeps its place and focus.
	if (blocks !== emitted.current) {
		const same = JSON.stringify(blocks) === JSON.stringify(emitted.current);
		emitted.current = blocks;
		if (!same) setStart((s) => ({ key: s.key + 1, data: blocksToPuck(blocks, known) }));
	}
	const titleRef = useRef(title ?? "");
	titleRef.current = title ?? "";

	const present = [...new Set(blocks.map((b) => b.type))].sort();
	const presentKey = present.join(",");
	const full = blocks.length >= kind.maxBlocks;
	// biome-ignore lint/correctness/useExhaustiveDependencies: rebuilt only when what it offers changes
	const config = useMemo(
		() => pagePuckConfig({ kind, context, title: () => titleRef.current, fallback, present, full, rules, site }),
		[kind, context, fallback, presentKey, full, rules, site],
	);

	return (
		// The whole window's width, out of /admin's narrow column: Puck has three panes.
		<SaveContext.Provider value={save}>
		<div className="ae-puck relative flex flex-col overflow-hidden border-y border-gray-a5" style={{ height: "min(90vh, 1000px)", width: "calc(100vw - 32px)", left: "50%", marginLeft: "calc(-50vw + 16px)" }}>
			<style>{HOST_CSS}</style>
			<SaveLine save={save} />
			<div className="min-h-0 flex-1">
				<Puck
					key={start.key}
					config={config}
					data={start.data as unknown as Data}
					height="100%"
					headerTitle={label}
					iframe={IFRAME}
					viewports={VIEWPORTS}
					overrides={OVERRIDES as never}
					onChange={(data) => {
						const next = puckToBlocks(data as unknown as PuckPageData);
						if (inOrder((data as unknown as PuckPageData).content)) return; // about to be put in order
						if (JSON.stringify(next) === JSON.stringify(emitted.current)) return;
						emitted.current = next;
						onChange(next);
					}}
				/>
			</div>
		</div>
		</SaveContext.Provider>
	);
}
