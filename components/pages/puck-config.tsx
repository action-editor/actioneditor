"use client";

/**
 * The Puck visual editor's configuration, generated from the block
 * definitions in lib/pages/blocks: one Puck component per block type a kind
 * allows, its fields from the block's `fields`, drawn by the block's own view
 * (components/pages/block-views.tsx BLOCK_VIEWS), so the canvas is the page.
 * Nothing here is per block type except the live editor's placeholder and the
 * text block's rich text box.
 *
 * Fields: text/textarea/select as Puck's own; link, email, phone and embed as
 * text; image and video with the site's file picker (FileField); lines as a
 * textarea, one per line; items as Puck's array field with the same mapping
 * inside; help text under each field. Every block also gets "Shown on the
 * page" (`hidden`).
 */

import { AutoField, type ComponentConfig, type Config, type Field, FieldLabel, type Fields } from "@puckeditor/core";
import { cloneElement, isValidElement, type ReactElement, type ReactNode, useId } from "react";
import { BLOCK_VIEWS } from "@/components/pages/block-views";
import { FileField } from "@/components/pages/file-field";
import { RichTextField } from "@/components/pages/rich-text-field";
import { SITE_CSS } from "@/components/pages/site-page";
import { GUEST_LANDING_CSS } from "@/components/guest-editor/guest-landing-css";
import { str } from "@/lib/pages/fields";
import { blockType } from "@/lib/pages/blocks";
import type { EditRules } from "@/lib/pages/kind-settings";
import type { PageKind } from "@/lib/pages/kinds";
import { HIDDEN_PROP, UNKNOWN_COMPONENT } from "@/lib/pages/puck-adapter";
import type { BlockField, BlockViewContext, PageBlock } from "@/lib/pages/types";

const INPUT =
	"w-full rounded-md border border-gray-a5 bg-gray-1 px-3 py-1.5 text-3 text-gray-12 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-9";

/** A field with its help line under it, in Puck's own look (FieldLabel, AutoField). */
function withHelp(inner: Field, label: string, help: string | undefined, inline = false): Field {
	if (!help) return { ...inner, label, ...(inline ? { contentEditable: true } : {}) } as Field;
	return {
		type: "custom",
		label,
		...(inline ? { contentEditable: true } : {}),
		render: ({ value, onChange, id }) => (
			<div>
				<FieldLabel label={label} el="div">
					<AutoField field={inner as never} value={value} onChange={onChange} id={id} />
				</FieldLabel>
				<p className="mt-1 text-2 text-gray-11">{help}</p>
			</div>
		),
	};
}

function FileInput({ label, help, accept, value, onChange }: { label: string; help?: string; accept: "image" | "video" | "any"; value: unknown; onChange: (v: string) => void }) {
	const id = useId();
	return (
		<div className="flex flex-col gap-1">
			<label htmlFor={id} className="text-2 font-medium text-gray-12">
				{label}
			</label>
			<FileField id={id} className={INPUT} label={label} accept={accept} value={typeof value === "string" ? value : ""} onChange={onChange} />
			{help ? <p className="text-2 text-gray-11">{help}</p> : null}
		</div>
	);
}

function LinesInput({ label, help, max, maxItems, value, onChange }: { label: string; help?: string; max: number; maxItems: number; value: unknown; onChange: (v: string[]) => void }) {
	const id = useId();
	const lines = Array.isArray(value) ? (value as string[]) : [];
	return (
		<div className="flex flex-col gap-1">
			<label htmlFor={id} className="text-2 font-medium text-gray-12">
				{label} (one per line)
			</label>
			<textarea id={id} className={INPUT} rows={Math.max(3, Math.min(maxItems, 8))} value={lines.join("\n")} onChange={(e) => onChange(e.target.value.split("\n"))} />
			<p className="text-2 text-gray-11">
				{help ? `${help} ` : ""}At most {maxItems} lines of {max} characters.
			</p>
		</div>
	);
}

function RichInput({ label, help, max, value, onChange }: { label: string; help?: string; max: number; value: unknown; onChange: (v: string) => void }) {
	const id = useId();
	return (
		<div className="flex flex-col gap-1">
			<span className="text-2 font-medium text-gray-12">{label}</span>
			<RichTextField id={id} label={label} help={help} max={max} value={typeof value === "string" ? value : ""} onChange={onChange} />
		</div>
	);
}

const RICH_HELP = "Enter starts a new paragraph. Bare web addresses become links on the page.";

/**
 * One of our fields as a Puck field. `rich`: the text block's words, in the rich text box.
 * `inline`: a block's own words (not in a list) can also be typed on the canvas (Puck's
 * contentEditable; see `inlineWords`).
 */
function puckField(field: BlockField, rich = false, inline = false): Field {
	switch (field.kind) {
		case "text":
			return withHelp({ type: "text" }, field.label, field.help, inline);
		case "textarea":
			if (rich) {
				return { type: "custom", label: field.label, render: ({ value, onChange }) => <RichInput label={field.label} help={RICH_HELP} max={field.max} value={value} onChange={onChange} /> };
			}
			return withHelp({ type: "textarea" }, field.label, field.help, inline);
		case "select":
			return withHelp({ type: "select", options: field.options.map((o) => ({ label: o.label, value: o.value })) }, field.label, field.help);
		case "number":
			return withHelp({ type: "number", min: field.min, max: field.max, step: field.step }, field.label, field.help);
		case "link":
		case "email":
		case "phone":
		case "embed":
			return withHelp({ type: "text" }, field.label, field.help);
		case "image":
		case "video": {
			const accept = field.kind === "image" && field.anyFile ? "any" : field.kind;
			return { type: "custom", label: field.label, render: ({ value, onChange }) => <FileInput label={field.label} help={field.help} accept={accept} value={value} onChange={onChange} /> };
		}
		case "lines":
			return {
				type: "custom",
				label: field.label,
				render: ({ value, onChange }) => <LinesInput label={field.label} help={field.help} max={field.max} maxItems={field.maxItems} value={value} onChange={onChange} />,
			};
		case "items": {
			const arrayFields: Fields = {};
			for (const sub of field.fields) arrayFields[sub.key] = puckField(sub);
			const first = field.fields.find((f) => f.kind === "text")?.key;
			return {
				type: "array",
				label: field.label,
				arrayFields,
				max: field.maxItems,
				defaultItemProps: {},
				getItemSummary: (item: Record<string, unknown>, index?: number) =>
					(first && typeof item[first] === "string" && item[first]) || `${field.itemLabel[0].toUpperCase()}${field.itemLabel.slice(1)} ${(index ?? 0) + 1}`,
			} as Field;
		}
		case "pick":
			return { type: "custom", label: field.label, render: () => <p className="text-2 text-gray-11">Chosen on a member's own page.</p> };
	}
}

const SHOWN_FIELD: Field = {
	type: "radio",
	label: "On the page",
	options: [
		{ label: "Shown", value: false },
		{ label: "Hidden", value: true },
	],
};

/**
 * Canvas-only rules: a hidden block, an empty one, the live editor's place. Never on a public page.
 * A block that continues the one above it (no title) is pulled up over that block's bottom
 * padding on the page (guest-landing-css.ts, .ael-flow+.ael-sec); here the space is taken
 * from the padding instead, so each block's box (and Puck's outline of it) ends where the
 * next begins. The same gap either way.
 */
const CANVAS_CSS = `
[data-ae-hidden]{position:relative;opacity:.38;outline:2px dashed #888;outline-offset:-2px}
[data-ae-hidden]::before{content:"Hidden";position:absolute;top:6px;right:8px;z-index:1;padding:2px 8px;border-radius:999px;background:#222;color:#fff;font:600 12px/1.4 system-ui}
.ae-empty{margin:12px 24px;padding:18px;border:2px dashed #bbb;border-radius:12px;color:#666;font:14px/1.4 system-ui;text-align:center}
.ae-live{margin:16px 24px;height:260px;border-radius:14px;background:#111;color:#ddd;display:flex;align-items:center;justify-content:center;font:600 16px/1.4 system-ui}
.ae-from-site{position:relative}
.ael-c .ael-flow+.ael-sec:not(:has(h2)){margin-top:0}
.ael-c .ael-flow:has(+.ael-sec:not(:has(h2))){padding-bottom:20px}
@media (max-width:900px){.ael-c .ael-flow:has(+.ael-sec:not(:has(h2))){padding-bottom:18px}}
.ae-from-site::after{content:attr(data-ae-note);position:absolute;bottom:2px;left:24px;padding:2px 8px;border-radius:999px;background:#eee;color:#444;font:12px/1.4 system-ui}
`;

/**
 * Puck's contentEditable hands a view an element (its InlineTextField) in place of a
 * word field's string, and our views read strings. So the view is drawn with a marker
 * string where each such field goes, and the marker is then swapped: for the editable
 * element where it is the words shown, for the words themselves where it ended up in
 * an attribute. No view changes, and a field left empty stays empty (not editable on
 * the canvas until it has words, as the page shows nothing for it).
 */
function inlineWords(props: Record<string, unknown>): { props: Record<string, unknown>; swap: (node: ReactNode) => ReactNode } {
	const editors = new Map<string, { element: ReactElement; text: string }>();
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(props)) {
		const inline = isValidElement(value) && typeof (value.props as Record<string, unknown>)?.propPath === "string" ? (value.props as { value?: unknown }) : null;
		if (!inline) {
			out[key] = value;
			continue;
		}
		const text = typeof inline.value === "string" ? inline.value : "";
		if (!text) {
			out[key] = "";
			continue;
		}
		const marker = `\u2063${key}\u2063`;
		editors.set(marker, { element: value as ReactElement, text });
		out[key] = marker;
	}
	if (editors.size === 0) return { props: out, swap: (node) => node };
	const words = (text: string) => {
		let t = text;
		for (const [marker, e] of editors) t = t.split(marker).join(e.text);
		return t;
	};
	const swap = (node: ReactNode): ReactNode => {
		if (typeof node === "string") return editors.get(node)?.element ?? (node.includes("\u2063") ? words(node) : node);
		if (Array.isArray(node)) return node.map(swap);
		if (!isValidElement(node)) return node;
		const old = node.props as Record<string, unknown>;
		const next: Record<string, unknown> = {};
		let changed = false;
		for (const [k, v] of Object.entries(old)) {
			const n = k === "children" ? swap(v as ReactNode) : typeof v === "string" && v.includes("\u2063") ? words(v) : v;
			if (n !== v) {
				next[k] = n;
				changed = true;
			}
		}
		if (!changed) return node;
		// Children passed as an array again would read as a list without keys: spread, as written.
		const { children, ...rest } = next;
		return Array.isArray(children) ? cloneElement(node, rest, ...children) : cloneElement(node, next);
	};
	return { props: out, swap };
}

/**
 * The site's design rule the root route printed on the /admin page (lib/site/design.ts), for the
 * canvas: it is a frame of its own, which the page's `:root` variables do not reach.
 */
function siteDesignCssOfPage(): string {
	return typeof document === "undefined" ? "" : (document.getElementById("site-design")?.textContent ?? "");
}

/** One block on the canvas: its view, with Puck's drag handle on the view's own element so the page's sibling rules still hold. */
function CanvasBlock({ type, id, props: given, context, dragRef }: { type: string; id: string; props: Record<string, unknown>; context: BlockViewContext; dragRef: ((el: Element | null) => void) | null }) {
	const { props, swap } = inlineWords(given);
	const hidden = props[HIDDEN_PROP] === true;
	const label = blockType(type)?.label ?? type;
	let element: ReactNode;
	if (type === "editor") {
		// Through swap like every view: its words arrive as inline-edit markers, shown as the key until swapped.
		element = swap(
			<div>
				<div className="ael-stage-bar">
					{str(props, "liveNote") ? <span className="ael-live">{str(props, "liveNote")}</span> : null}
					{str(props, "fullScreenLabel") ? <span className="ael-btn ael-btn-ghost ael-btn-sm">{str(props, "fullScreenLabel")}</span> : null}
				</div>
				<div className="ae-live">The live editor runs here</div>
			</div>,
		);
	} else {
		const View = Object.hasOwn(BLOCK_VIEWS, type) ? BLOCK_VIEWS[type] : null;
		element = View ? swap(View({ id, props, context })) : null;
		if (element === null || element === undefined || element === false) {
			element = <div className="ae-empty">{View ? `${label}: empty. Fill it in on the right; until then the page shows nothing here.` : `Unknown block "${type}": kept as it is.`}</div>;
		}
	}
	const extra = { ref: dragRef, ...(hidden ? { "data-ae-hidden": "" } : {}) };
	if (isValidElement(element) && typeof element.type === "string") return cloneElement(element as ReactElement<Record<string, unknown>>, extra);
	return (
		<div ref={dragRef} {...(hidden ? { "data-ae-hidden": "" } : {})}>
			{element}
		</div>
	);
}

export interface PuckConfigInput {
	kind: PageKind;
	context: BlockViewContext;
	/** A site page's title, drawn as its heading when it has no hero. */
	title?: () => string;
	/** The header and footer drawn when the page has none of its own (the homepage's, or the built-in ones). */
	fallback?: { header: PageBlock | null; footer: PageBlock | null };
	/** Every type the page holds now (a type it may hold once is not offered again). */
	present: readonly string[];
	/** The page is full (kind.maxBlocks). */
	full: boolean;
	/** A kind's rules for a page's own editor (lib/pages/kind-settings.ts), where it has them. */
	rules?: EditRules;
	site: boolean;
	/** Words typed on the canvas as well as in the panel (Puck's contentEditable). */
	inline?: boolean;
}

/** Words never typed on the canvas: descriptions read aloud (not shown), and labels of the live editor's frame. */
const INLINE_NEVER = /(^alt$|Alt$|stageLabel)/;

export function pagePuckConfig({ kind, context, title, fallback, present, full, rules, site, inline = true }: PuckConfigInput): Config {
	const components: Record<string, ComponentConfig> = {};
	for (const type of kind.blockTypes) {
		const definition = blockType(type);
		if (!definition) continue;
		const fields: Fields = {};
		for (const f of definition.fields) fields[f.key] = puckField(f, type === "text" && f.key === "text", inline && !INLINE_NEVER.test(f.key));
		if (!kind.required.includes(type) && (!rules || rules.hide)) fields[HIDDEN_PROP] = SHOWN_FIELD;
		const once = kind.once?.includes(type) ?? false;
		const canAdd = !full && !(once && present.includes(type)) && (!rules || rules.add.includes(type));
		components[type] = {
			label: definition.label,
			fields,
			defaultProps: { ...definition.empty(), [HIDDEN_PROP]: false } as never,
			inline: true,
			permissions: { insert: canAdd, duplicate: canAdd && !once, delete: !kind.required.includes(type) },
			...(rules
				? {
						resolvePermissions: (data: { props: { id: string } }) => {
							const had = rules.had.includes(data.props.id);
							return { drag: rules.reorder || !had, delete: rules.remove || !had };
						},
					}
				: {}),
			render: ({ puck, id, ...props }) => <CanvasBlock type={type} id={id} props={props} context={context} dragRef={puck.dragRef} />,
		};
	}
	components[UNKNOWN_COMPONENT] = {
		label: "Unknown block",
		fields: {},
		inline: true,
		permissions: { insert: false, duplicate: false },
		render: ({ puck, id, ...props }) => <CanvasBlock type={String(props._type)} id={id} props={{}} context={context} dragRef={puck.dragRef} />,
	};
	const chrome = (block: PageBlock | null | undefined, note: string) =>
		block ? (
			<div className="ae-from-site" data-ae-note={note}>
				{BLOCK_VIEWS[block.type]?.({ id: block.id, props: block.props, context })}
			</div>
		) : null;
	return {
		components,
		categories: {
			top: { title: "Top and bottom", components: ["header", "hero", "editor", "footer"].filter((t) => components[t]) },
			words: { title: "Words", components: ["heading", "text", "quote", "facts", "faq", "contact"].filter((t) => components[t]) },
			media: { title: "Pictures and video", components: ["image", "video", "embed", "downloads"].filter((t) => components[t]) },
			sell: { title: "Buttons and sections", components: ["button", "features", "cards", "plans", "packages", "estimator", "cta"].filter((t) => components[t]) },
			other: { title: "Other", visible: Object.keys(components).some((t) => t !== UNKNOWN_COMPONENT && !["header", "hero", "editor", "footer", "heading", "text", "quote", "facts", "faq", "contact", "image", "video", "embed", "downloads", "button", "features", "cards", "plans", "packages", "estimator", "cta"].includes(t)) },
		},
		root: {
			fields: {},
			render: ({ children }: { children: ReactNode }) => {
				const own = (type: string) => present.includes(type);
				const heading = site && title && !own("hero") ? title() : "";
				return (
					<>
						{/* biome-ignore lint/security/noDangerouslySetInnerHtml: the page's own constant stylesheets, inside the editor's frame */}
						<style dangerouslySetInnerHTML={{ __html: GUEST_LANDING_CSS + (site ? SITE_CSS : "") + CANVAS_CSS + siteDesignCssOfPage() }} />
						<div className={site ? `ael ael-site${context.clientPlan ? " ael-for-client" : ""}` : "ael"}>
							<div className="ael-c">
								{own("header") ? null : chrome(fallback?.header, site ? "The homepage's header" : "The built-in header")}
								{heading ? (
									<div className="ael-title">
										<h1>{heading}</h1>
									</div>
								) : null}
								{children}
								{own("footer") ? null : chrome(fallback?.footer, site ? "The homepage's footer" : "The built-in footer")}
							</div>
						</div>
					</>
				);
			},
		},
	} as Config;
}
