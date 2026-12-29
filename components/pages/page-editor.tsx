"use client";

/**
 * The block list editor: reorder, hide, add,
 * delete and edit each block's fields, for one page of one kind. Used by the
 * site's owner for the homepage and their own pages (/admin → Pages, in English) and by members
 * for their own page (Settings → My page, in their language).
 *
 * Words come from `labels` (the editor's own buttons) and `translate` (block
 * and field names, by path: `<type>._name`, `<type>._summary`,
 * `<type>.<field>`, `<type>.<field>_help`, `<type>.<field>_<option>`,
 * `<type>.<list>_item`, and an item's field `<type>.<list>_<field>`, so no
 * message key is also a folder of keys). Each falls back to the English in
 * lib/pages/blocks.
 *
 * `rules` (lib/pages/kind-settings.ts) narrow it for a page's own editor: the
 * blocks they may add, and whether they may delete, move or hide the blocks
 * the page already had. Picture and video fields get "Choose file" where a
 * SiteFilesContext offers it (/admin). `above` and `below` are the site's locked blocks,
 * shown in place but not editable.
 */

import { createContext, type ReactNode, useContext, useEffect, useId, useState } from "react";
import { FileField, SiteFilesContext } from "@/components/pages/file-field";
import { BLOCK_TYPES, blockType } from "@/lib/pages/blocks";
import type { EditRules } from "@/lib/pages/kind-settings";
import type { PageKind } from "@/lib/pages/kinds";
import type { AppSource, BlockField, PageBlock } from "@/lib/pages/types";

export interface PageEditorLabels {
	moveUp: (name: string) => string;
	moveDown: (name: string) => string;
	hide: string;
	show: string;
	hiddenMark: string;
	delete: string;
	deleteAsk: (name: string) => string;
	deleteYes: string;
	keep: string;
	remove: string;
	addBlock: string;
	chooseBlock: string;
	addItem: (item: string) => string;
	item: (item: string, n: number) => string;
	oneLine: string;
	empty: string;
	/** Beside a locked block the site puts on every page. */
	siteBlock: string;
	/** A pick field (app blocks): loading the member's things, none yet, a filter box, a chosen thing that went away, the cap. */
	pickLoading: string;
	pickNone: string;
	pickFilter: string;
	pickGone: string;
	pickMax: (n: number) => string;
	/** Where there is no member to pick from (a kind's layout). */
	pickOff: string;
}

export const ENGLISH_EDITOR_LABELS: PageEditorLabels = {
	moveUp: (name) => `Move ${name} up`,
	moveDown: (name) => `Move ${name} down`,
	hide: "Hide",
	show: "Show",
	hiddenMark: "(hidden)",
	delete: "Delete",
	deleteAsk: (name) => `Delete this ${name.toLowerCase()} block?`,
	deleteYes: "Delete",
	keep: "Keep",
	remove: "Remove",
	addBlock: "Add a block",
	chooseBlock: "Choose a block…",
	addItem: (item) => `Add a ${item}`,
	item: (item, n) => `${item[0].toUpperCase()}${item.slice(1)} ${n}`,
	oneLine: "one per line",
	empty: "No blocks yet. Add one below.",
	siteBlock: "Set by this site",
	pickLoading: "Loading…",
	pickNone: "Nothing to choose yet.",
	pickFilter: "Filter",
	pickGone: "No longer available",
	pickMax: (n) => (n === 1 ? "Choose one." : `Choose up to ${n}.`),
	pickOff: "Chosen on a member's own page.",
};

/** One thing a pick field offers (lib/pages/app-blocks.ts AppChoice). */
export interface PickChoice {
	id: string;
	name: string;
	kind?: "video" | "image";
}

/** Loads the member's own things for a pick field; absent where nobody's things can be chosen. */
export type LoadChoices = (source: AppSource) => Promise<PickChoice[]>;

const ChoicesContext = createContext<LoadChoices | null>(null);

type Translate = (path: string, fallback: string) => string;

const english: Translate = (_path, fallback) => fallback;

const BOX = "rounded-lg border border-gray-a4 bg-gray-a2 p-4";
const FIELD = "w-full rounded-md border border-gray-a5 bg-gray-1 px-3 py-1.5 text-3 text-gray-12 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-9";
const BUTTON = "rounded-md border border-gray-a5 px-3 py-1.5 text-2 text-gray-12 hover:bg-gray-a3 disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-9";
const ARROW = "px-1 text-gray-11 hover:text-gray-12 disabled:opacity-30";
const HELP = "text-2 text-gray-11";

function newId(type: string, taken: PageBlock[]): string {
	for (;;) {
		const id = `${type}-${Math.random().toString(36).slice(2, 8)}`;
		if (!taken.some((b) => b.id === id)) return id;
	}
}

function moved<T>(list: T[], index: number, by: -1 | 1): T[] | null {
	const to = index + by;
	if (to < 0 || to >= list.length) return null;
	const next = [...list];
	[next[index], next[to]] = [next[to], next[index]];
	return next;
}

/** A few words to tell blocks of the same type apart in the list. */
function blockSummary(block: PageBlock): string {
	for (const key of ["headline", "title", "text", "quote", "name", "label", "liveNote", "alt"]) {
		const value = block.props[key];
		if (typeof value === "string" && value.trim()) return value.trim().slice(0, 80);
	}
	return "";
}

function Arrows({ index, count, name, labels, onMove }: { index: number; count: number; name: string; labels: PageEditorLabels; onMove: (by: -1 | 1) => void }) {
	return (
		<span className="flex shrink-0">
			<button type="button" className={ARROW} disabled={index === 0} aria-label={labels.moveUp(name)} onClick={() => onMove(-1)}>
				↑
			</button>
			<button type="button" className={ARROW} disabled={index === count - 1} aria-label={labels.moveDown(name)} onClick={() => onMove(1)}>
				↓
			</button>
		</span>
	);
}

function DeleteBlock({ name, labels, onDelete }: { name: string; labels: PageEditorLabels; onDelete: () => void }) {
	const [asking, setAsking] = useState(false);
	return asking ? (
		<span className="flex flex-wrap items-center gap-2 text-2">
			{labels.deleteAsk(name)}
			<button type="button" className={`${BUTTON} text-red-11`} onClick={onDelete}>
				{labels.deleteYes}
			</button>
			<button type="button" className={BUTTON} onClick={() => setAsking(false)}>
				{labels.keep}
			</button>
		</span>
	) : (
		<button type="button" className={`${BUTTON} text-red-11`} onClick={() => setAsking(true)}>
			{labels.delete}
		</button>
	);
}

export function PageEditor({
	kind,
	blocks,
	onChange,
	labels = ENGLISH_EDITOR_LABELS,
	translate = english,
	rules,
	above = [],
	below = [],
	blockControls,
	loadChoices,
}: {
	kind: PageKind;
	blocks: PageBlock[];
	onChange: (blocks: PageBlock[]) => void;
	labels?: PageEditorLabels;
	translate?: Translate;
	rules?: EditRules;
	above?: PageBlock[];
	below?: PageBlock[];
	/** More controls on a block's row (the owner's lock choice in a kind's layout). */
	blockControls?: (block: PageBlock, update: (patch: Partial<PageBlock>) => void) => ReactNode;
	/** The member's own things for app blocks' pick fields (Settings → My page). */
	loadChoices?: LoadChoices;
}) {
	const [open, setOpen] = useState<string | null>(null);
	const addId = useId();
	// A type the page may hold once (the homepage's header, footer and live editor) is offered again only after it is deleted.
	const addable = BLOCK_TYPES.filter(
		(b) =>
			kind.blockTypes.includes(b.type) &&
			!kind.required.includes(b.type) &&
			!(kind.once?.includes(b.type) && blocks.some((x) => x.type === b.type)) &&
			(!rules || rules.add.includes(b.type)),
	);
	const typeLabel = (type: string) => translate(`${type}._name`, blockType(type)?.label ?? type);

	function update(id: string, patch: Partial<PageBlock>) {
		onChange(blocks.map((b) => (b.id === id ? { ...b, ...patch } : b)));
	}

	function add(type: string) {
		const definition = blockType(type);
		if (!definition) return;
		const id = newId(type, blocks);
		onChange([...blocks, { id, type, props: definition.empty() }]);
		setOpen(id);
	}

	const siteRow = (block: PageBlock) => {
		const summary = blockSummary(block);
		return (
			<li key={block.id} className={`${BOX} border-dashed`}>
				<span className="text-3 font-medium">{typeLabel(block.type)}</span>
				{summary ? <span className="text-3 text-gray-11"> · {summary}</span> : null}
				<span className="text-2 text-gray-11"> · {labels.siteBlock}</span>
			</li>
		);
	};

	return (
		<ChoicesContext.Provider value={loadChoices ?? null}>
		<div className="flex flex-col gap-4">
			{above.length > 0 && <ul className="flex flex-col gap-2">{above.map(siteRow)}</ul>}
			{blocks.length === 0 ? <p className={HELP}>{labels.empty}</p> : null}
			<ol className="flex flex-col gap-2">
				{blocks.map((block, index) => {
					const definition = blockType(block.type);
					const required = kind.required.includes(block.type);
					const had = rules?.had.includes(block.id) ?? false;
					const canMove = !rules || rules.reorder || !had;
					const canHide = !required && (!rules || rules.hide);
					const canDelete = !required && (!rules || rules.remove || !had);
					const name = typeLabel(block.type);
					const isOpen = open === block.id;
					const summary = blockSummary(block);
					return (
						<li key={block.id} className={`${BOX} ${block.hidden ? "opacity-60" : ""}`}>
							<div className="flex flex-wrap items-center gap-2">
								{canMove ? (
									<Arrows
										index={index}
										count={blocks.length}
										name={name}
										labels={labels}
										onMove={(by) => {
											const next = moved(blocks, index, by);
											if (next) onChange(next);
										}}
									/>
								) : null}
								<button
									type="button"
									className="min-w-0 flex-1 basis-52 truncate text-left text-3 hover:underline"
									aria-expanded={isOpen}
									onClick={() => setOpen(isOpen ? null : block.id)}
								>
									<span className="font-medium">{name}</span>
									{summary ? <span className="text-gray-11"> · {summary}</span> : null}
									{block.hidden ? <span className="text-gray-11"> {labels.hiddenMark}</span> : null}
								</button>
								{blockControls?.(block, (patch) => update(block.id, patch))}
								{canHide && (
									<button type="button" className={BUTTON} onClick={() => update(block.id, { hidden: !block.hidden })}>
										{block.hidden ? labels.show : labels.hide}
									</button>
								)}
								{canDelete && <DeleteBlock name={name} labels={labels} onDelete={() => onChange(blocks.filter((b) => b.id !== block.id))} />}
							</div>
							{isOpen && definition && (
								<div className="mt-3 flex flex-col gap-3">
									<p className={HELP}>{translate(`${block.type}._summary`, definition.summary)}.</p>
									<Fields
										path={block.type}
										fields={definition.fields}
										values={block.props}
										labels={labels}
										translate={translate}
										onChange={(props) => update(block.id, { props: props as PageBlock["props"] })}
									/>
								</div>
							)}
						</li>
					);
				})}
			</ol>
			{below.length > 0 && <ul className="flex flex-col gap-2">{below.map(siteRow)}</ul>}

			{addable.length > 0 && (
			<label htmlFor={addId} className="flex max-w-md flex-col gap-1 text-2">
				{labels.addBlock}
				<select
					id={addId}
					className={FIELD}
					value=""
					disabled={blocks.length >= kind.maxBlocks}
					onChange={(e) => {
						if (e.target.value) add(e.target.value);
					}}
				>
					<option value="">{labels.chooseBlock}</option>
					{addable.map((b) => (
						<option key={b.type} value={b.type}>
							{typeLabel(b.type)}: {translate(`${b.type}._summary`, b.summary)}
						</option>
					))}
				</select>
			</label>
			)}
		</div>
		</ChoicesContext.Provider>
	);
}

/** A block's form, drawn from its fields (lib/pages/types.ts BlockField). */
function Fields({
	path,
	inItem = false,
	fields,
	values,
	labels,
	translate,
	onChange,
}: {
	path: string;
	/** An item's fields: their paths go `<type>.<list>_<field>`, so a message file never holds a key that is also a folder. */
	inItem?: boolean;
	fields: readonly BlockField[];
	values: Record<string, unknown>;
	labels: PageEditorLabels;
	translate: Translate;
	onChange: (values: Record<string, unknown>) => void;
}) {
	const chooser = useContext(SiteFilesContext);
	const filled = (key: string) => typeof values[key] === "string" && values[key] !== "";
	return (
		<>
			{fields.map((field) => (
				<FieldInput
					key={field.key}
					note={chooser && undescribed(field, fields, filled) ? "This picture has no description. Say what it shows, for people who can't see it." : ""}
					path={inItem ? `${path}_${field.key}` : `${path}.${field.key}`}
					field={field}
					value={values[field.key]}
					labels={labels}
					translate={translate}
					onChange={(value) => onChange({ ...values, [field.key]: value })}
				/>
			))}
		</>
	);
}

/** A description field left empty beside a picture that is set: `alt` goes with `src`, `logoAlt` with `logo`. */
function undescribed(field: BlockField, fields: readonly BlockField[], filled: (key: string) => boolean): boolean {
	const picture = field.key === "alt" ? "src" : field.key.endsWith("Alt") ? field.key.slice(0, -3) : null;
	return picture !== null && !filled(field.key) && fields.some((f) => f.key === picture && f.kind === "image") && filled(picture);
}

function FieldInput({
	path,
	field,
	value,
	note = "",
	labels,
	translate,
	onChange,
}: {
	path: string;
	/** A reminder under the field. */
	note?: string;
	field: BlockField;
	value: unknown;
	labels: PageEditorLabels;
	translate: Translate;
	onChange: (value: unknown) => void;
}) {
	const id = useId();
	const chooser = useContext(SiteFilesContext);
	const text = typeof value === "string" ? value : "";
	const label = translate(path, field.label);
	const help = field.help ? <span className={HELP}>{translate(`${path}_help`, field.help)}</span> : null;

	if (field.kind === "pick") {
		return <PickInput field={field} value={value} label={label} help={help} labels={labels} onChange={onChange} />;
	}

	if (field.kind === "items") {
		const list = Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
		const item = translate(`${path}_item`, field.itemLabel);
		return (
			<fieldset className="flex flex-col gap-2 rounded-md border border-gray-a4 p-3">
				<legend className="px-1 text-2 font-medium">{label}</legend>
				{help}
				{list.map((entry, index) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: items have no id of their own; the list is edited whole
					<div key={index} className="flex flex-col gap-2 rounded-md border border-gray-a3 p-3">
						<div className="flex items-center gap-2 text-2">
							<span className="flex-1 font-medium">{labels.item(item, index + 1)}</span>
							<Arrows
								index={index}
								count={list.length}
								name={labels.item(item, index + 1)}
								labels={labels}
								onMove={(by) => {
									const next = moved(list, index, by);
									if (next) onChange(next);
								}}
							/>
							<button type="button" className={`${BUTTON} text-red-11`} onClick={() => onChange(list.filter((_, i) => i !== index))}>
								{labels.remove}
							</button>
						</div>
						<Fields
							path={path}
							inItem
							fields={field.fields}
							values={entry}
							labels={labels}
							translate={translate}
							onChange={(next) => onChange(list.map((it, i) => (i === index ? next : it)))}
						/>
					</div>
				))}
				{list.length < field.maxItems && (
					<div className="flex flex-wrap gap-2">
						<button type="button" className={BUTTON} onClick={() => onChange([...list, {}])}>
							{labels.addItem(item)}
						</button>
						{chooser && field.fromFiles ? (
							<button
								type="button"
								className={BUTTON}
								onClick={() => {
									const { name, image, other } = field.fromFiles as NonNullable<typeof field.fromFiles>;
									chooser({ accept: "any", max: field.maxItems - list.length }, (files) =>
										onChange([...list, ...files.map((f) => ({ [name]: f.name, [f.type === "image" ? image : other]: f.url }))]),
									);
								}}
							>
								Add several files
							</button>
						) : null}
					</div>
				)}
			</fieldset>
		);
	}

	let input: ReactNode;
	switch (field.kind) {
		case "textarea":
			input = <textarea id={id} className={FIELD} rows={3} maxLength={field.max} value={text} onChange={(e) => onChange(e.target.value)} />;
			break;
		case "lines": {
			const lines = Array.isArray(value) ? (value as string[]).join("\n") : "";
			input = <textarea id={id} className={FIELD} rows={Math.max(3, field.maxItems)} value={lines} onChange={(e) => onChange(e.target.value.split("\n"))} />;
			break;
		}
		case "select":
			input = (
				<select id={id} className={FIELD} value={text || field.options[0]?.value} onChange={(e) => onChange(e.target.value)}>
					{field.options.map((o) => (
						<option key={o.value} value={o.value}>
							{translate(`${path}_${o.value}`, o.label)}
						</option>
					))}
				</select>
			);
			break;
		case "text":
			input = <input id={id} className={FIELD} maxLength={field.max} value={text} onChange={(e) => onChange(e.target.value)} />;
			break;
		case "number":
			input = (
				<input
					id={id}
					className={FIELD}
					type="number"
					min={field.min}
					max={field.max}
					step={field.step ?? "any"}
					value={typeof value === "number" ? value : ""}
					onChange={(e) => onChange(e.target.value === "" ? "" : Number(e.target.value))}
				/>
			);
			break;
		case "email":
		case "phone":
			input = (
				<input
					id={id}
					className={FIELD}
					type={field.kind === "email" ? "email" : "tel"}
					maxLength={field.kind === "email" ? 200 : 60}
					autoComplete="off"
					value={text}
					onChange={(e) => onChange(e.target.value)}
				/>
			);
			break;
		case "image":
		case "video":
			input = <FileField id={id} className={FIELD} label={label} accept={field.kind === "image" && field.anyFile ? "any" : field.kind} value={text} onChange={onChange} />;
			break;
		default:
			input = <input id={id} className={FIELD} inputMode="url" value={text} onChange={(e) => onChange(e.target.value)} />;
	}
	return (
		<div className="flex flex-col gap-1 text-2">
			<label htmlFor={id}>
				{label}
				{field.kind === "lines" ? ` (${labels.oneLine})` : ""}
			</label>
			{input}
			{help}
			{note ? <span className="text-2 text-amber-11">{note}</span> : null}
		</div>
	);
}

/** Choices are loaded once per source while the editor is open. */
const choiceCache = new WeakMap<LoadChoices, Map<AppSource, Promise<PickChoice[]>>>();

function useChoices(source: AppSource): { state: "off" | "loading" | "error" | "ok"; choices: PickChoice[] } {
	const load = useContext(ChoicesContext);
	const [result, setResult] = useState<{ state: "loading" | "error" | "ok"; choices: PickChoice[] }>({ state: "loading", choices: [] });
	useEffect(() => {
		if (!load) return;
		let cache = choiceCache.get(load);
		if (!cache) {
			cache = new Map();
			choiceCache.set(load, cache);
		}
		let promise = cache.get(source);
		if (!promise) {
			promise = load(source);
			cache.set(source, promise);
			promise.catch(() => cache?.delete(source));
		}
		let live = true;
		promise.then(
			(choices) => live && setResult({ state: "ok", choices }),
			() => live && setResult({ state: "error", choices: [] }),
		);
		return () => {
			live = false;
		};
	}, [load, source]);
	return load ? result : { state: "off", choices: [] };
}

function PickInput({
	field,
	value,
	label,
	help,
	labels,
	onChange,
}: {
	field: Extract<BlockField, { kind: "pick" }>;
	value: unknown;
	label: string;
	help: ReactNode;
	labels: PageEditorLabels;
	onChange: (value: unknown) => void;
}) {
	const { state, choices } = useChoices(field.source);
	const [filter, setFilter] = useState("");
	const filterId = useId();
	const chosen = Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
	const byId = new Map(choices.map((c) => [c.id, c]));
	const toggle = (id: string, on: boolean) => {
		if (!on) return onChange(chosen.filter((c) => c !== id));
		if (field.max === 1) return onChange([id]);
		if (chosen.length < field.max) onChange([...chosen, id]);
	};
	const needle = filter.trim().toLowerCase();
	const shown = choices.filter((c) => !needle || c.name.toLowerCase().includes(needle));
	return (
		<fieldset className="flex flex-col gap-2 rounded-md border border-gray-a4 p-3 text-2">
			<legend className="px-1 font-medium">{label}</legend>
			{help}
			{state === "off" ? (
				<p className={HELP}>{labels.pickOff}</p>
			) : (
				<>
					<p className={HELP}>{labels.pickMax(field.max)}</p>
					{chosen
						.filter((id) => state === "ok" && !byId.has(id))
						.map((id) => (
							<div key={id} className="flex items-center gap-2">
								<span className="flex-1 text-gray-11">{labels.pickGone}</span>
								<button type="button" className={`${BUTTON} text-red-11`} onClick={() => toggle(id, false)}>
									{labels.remove}
								</button>
							</div>
						))}
					{state === "loading" ? <p className={HELP}>{labels.pickLoading}</p> : null}
					{state === "error" || (state === "ok" && choices.length === 0) ? <p className={HELP}>{labels.pickNone}</p> : null}
					{choices.length > 8 ? (
						<>
							<label htmlFor={filterId} className="sr-only">
								{labels.pickFilter}
							</label>
							<input id={filterId} className={FIELD} placeholder={labels.pickFilter} value={filter} onChange={(e) => setFilter(e.target.value)} />
						</>
					) : null}
					{shown.length ? (
						<div className="flex max-h-60 flex-col gap-1 overflow-y-auto">
							{shown.map((c) => {
								const on = chosen.includes(c.id);
								return (
									<label key={c.id} className="flex items-center gap-2">
										<input
											type={field.max === 1 ? "radio" : "checkbox"}
											checked={on}
											disabled={!on && field.max > 1 && chosen.length >= field.max}
											onChange={(e) => toggle(c.id, e.target.checked)}
										/>
										<span className="truncate">{c.name}</span>
									</label>
								);
							})}
						</div>
					) : null}
				</>
			)}
		</fieldset>
	);
}
