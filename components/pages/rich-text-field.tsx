"use client";

/**
 * The text block's words in a rich text box (the visual editor in /admin →
 * Pages): paragraphs, line breaks (Shift+Enter), bulleted lists, bold and
 * links, with Bold, Bulleted list, Link, Undo and Redo, Cmd/Ctrl+B,
 * Cmd/Ctrl+Shift+8 and Cmd/Ctrl+K. What it saves is the same plain text the
 * textarea took (lib/pages/rich-text.ts): never HTML. Pasting from Google Docs
 * or Word keeps bold, links and bulleted lists and drops the rest, because the
 * box knows nothing else. Tab leaves the box (lists have one level).
 */

import Bold from "@tiptap/extension-bold";
import Document from "@tiptap/extension-document";
import HardBreak from "@tiptap/extension-hard-break";
import Link from "@tiptap/extension-link";
import { BulletList, ListItem } from "@tiptap/extension-list";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { Extension } from "@tiptap/core";
import { UndoRedo } from "@tiptap/extensions";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { useEffect, useId, useRef, useState } from "react";
import { docToText, isLinkTarget, type RichNode, textToDoc } from "@/lib/pages/rich-text";

/** Each paragraph and list remembers the text it was read from, what came after it and its place, so untouched ones save as they were. */
const SOURCE = () => ({
	src: { default: null, keepOnSplit: false, rendered: false },
	gap: { default: null, keepOnSplit: false, rendered: false },
	at: { default: null, keepOnSplit: false, rendered: false },
});
const PlainParagraph = Paragraph.extend({ addAttributes: SOURCE });
const PlainList = BulletList.extend({ addAttributes: SOURCE });
/** Enter as usual; Tab is left to move focus on (no nested lists: the page draws one level). */
const PlainItem = ListItem.extend({
	addKeyboardShortcuts() {
		return { Enter: () => this.editor.commands.splitListItem(this.name) };
	},
});

/** A toolbar button pressed with the mouse leaves the focus in the text: typing goes on where it was. Tab still reaches the buttons. */
const keepFocus = (e: { preventDefault: () => void }) => e.preventDefault();

const BUTTON =
	"rounded border border-gray-a5 px-2 py-0.5 text-2 text-gray-12 hover:bg-gray-a3 disabled:opacity-40 aria-pressed:bg-gray-a4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-9";

export function RichTextField({ id, label, help, value, onChange, max }: { id: string; label: string; help?: string; value: string; onChange: (text: string) => void; max: number }) {
	const [asking, setAsking] = useState<null | { href: string; error: string }>(null);
	const emitted = useRef(value);
	const box = useRef<HTMLDivElement>(null);
	const helpId = useId();
	const linkInput = useRef<HTMLInputElement>(null);
	const openLink = useRef<() => void>(() => {});

	const editor = useEditor({
		immediatelyRender: false,
		extensions: [
			Document,
			PlainParagraph,
			Text,
			Bold,
			HardBreak,
			PlainList,
			PlainItem,
			UndoRedo,
			Link.configure({ openOnClick: false, autolink: false, linkOnPaste: true, HTMLAttributes: { target: null, rel: null } }),
			Extension.create({
				name: "linkShortcut",
				addKeyboardShortcuts: () => ({
					"Mod-k": () => {
						openLink.current();
						return true;
					},
				}),
			}),
		],
		content: textToDoc(value) as never,
		editorProps: {
			attributes: {
				id,
				role: "textbox",
				"aria-multiline": "true",
				"aria-label": label,
				...(help ? { "aria-describedby": helpId } : {}),
				class: "min-h-40 max-h-96 overflow-y-auto rounded-b-md border border-gray-a5 bg-gray-1 px-3 py-2 text-3 text-gray-12 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-9 [&_p+p]:mt-3 [&_p+ul]:mt-3 [&_ul+p]:mt-3 [&_ul]:list-disc [&_ul]:pl-6 [&_a]:text-accent-11 [&_a]:underline",
			},
		},
		onUpdate: ({ editor: e }) => {
			const text = docToText(e.getJSON() as RichNode);
			if (text === emitted.current) return;
			emitted.current = text;
			onChange(text);
		},
	});

	// Puck's undo, or another change from outside: show what is stored now. Not while the
	// person works in this box (its text, toolbar or link form): Puck hands back what the
	// box sent a moment later, and an older value then would undo their typing.
	useEffect(() => {
		if (!editor || value === emitted.current || box.current?.contains(document.activeElement)) return;
		emitted.current = value;
		editor.commands.setContent(textToDoc(value) as never, { emitUpdate: false });
	}, [editor, value]);

	const state = useEditorState({
		editor,
		selector: ({ editor: e }) =>
			e
				? { bold: e.isActive("bold"), list: e.isActive("bulletList"), link: e.isActive("link"), href: (e.getAttributes("link").href as string | undefined) ?? "", undo: e.can().undo(), redo: e.can().redo() }
				: { bold: false, list: false, link: false, href: "", undo: false, redo: false },
	});

	openLink.current = () => {
		if (!editor) return;
		setAsking({ href: (editor.getAttributes("link").href as string | undefined) ?? "", error: "" });
		setTimeout(() => linkInput.current?.focus(), 0);
	};

	function applyLink() {
		if (!editor || !asking) return;
		const href = asking.href.trim();
		if (!href) {
			editor.chain().focus().extendMarkRange("link").unsetLink().run();
			setAsking(null);
			return;
		}
		if (!isLinkTarget(href)) {
			setAsking({ ...asking, error: "Use an https:// address, a path on this site (/press), an email address, or example.com." });
			return;
		}
		const chain = editor.chain().focus().extendMarkRange("link");
		if (editor.state.selection.empty && !editor.isActive("link")) {
			chain.insertContent({ type: "text", text: href, marks: [{ type: "link", attrs: { href } }] }).run();
		} else chain.setLink({ href }).run();
		setAsking(null);
	}

	const length = value.length;
	return (
		<div ref={box} className="flex flex-col gap-1">
			<div className="flex flex-wrap items-center gap-1 rounded-t-md border border-b-0 border-gray-a5 bg-gray-a2 p-1" role="toolbar" aria-label={`${label}: formatting`}>
				<button type="button" className={`${BUTTON} font-bold`} aria-pressed={state?.bold} aria-keyshortcuts="Meta+B Control+B" title="Bold (Cmd/Ctrl+B)" onMouseDown={keepFocus} disabled={!editor} onClick={() => editor?.chain().focus().toggleBold().run()}>
					Bold
				</button>
				<button type="button" className={BUTTON} aria-pressed={state?.list} aria-keyshortcuts="Meta+Shift+8 Control+Shift+8" title="Bulleted list (Cmd/Ctrl+Shift+8)" onMouseDown={keepFocus} disabled={!editor} onClick={() => editor?.chain().focus().toggleBulletList().run()}>
					Bulleted list
				</button>
				<button type="button" className={BUTTON} aria-pressed={state?.link} aria-keyshortcuts="Meta+K Control+K" title="Link (Cmd/Ctrl+K)" disabled={!editor} onClick={() => openLink.current()}>
					Link
				</button>
				<span className="mx-1 h-4 w-px bg-gray-a5" aria-hidden="true" />
				<button type="button" className={BUTTON} title="Undo (Cmd/Ctrl+Z)" onMouseDown={keepFocus} disabled={!state?.undo} onClick={() => editor?.chain().focus().undo().run()}>
					Undo
				</button>
				<button type="button" className={BUTTON} title="Redo (Cmd/Ctrl+Shift+Z)" onMouseDown={keepFocus} disabled={!state?.redo} onClick={() => editor?.chain().focus().redo().run()}>
					Redo
				</button>
			</div>
			{asking && (
				<div className="flex flex-col gap-1 rounded-md border border-gray-a5 bg-gray-a2 p-2 text-2">
					<label htmlFor={`${id}-href`}>Link address</label>
					<input
						ref={linkInput}
						id={`${id}-href`}
						className="rounded-md border border-gray-a5 bg-gray-1 px-2 py-1 text-3"
						inputMode="url"
						value={asking.href}
						placeholder="https://example.com, /press or name@example.com"
						aria-invalid={Boolean(asking.error)}
						onChange={(e) => setAsking({ href: e.target.value, error: "" })}
						onKeyDown={(e) => {
							e.stopPropagation();
							if (e.key === "Enter") {
								e.preventDefault();
								applyLink();
							}
							if (e.key === "Escape") {
								setAsking(null);
								editor?.commands.focus();
							}
						}}
					/>
					{asking.error ? (
						<span role="alert" className="text-red-11">
							{asking.error}
						</span>
					) : null}
					<div className="flex gap-2">
						<button type="button" className={BUTTON} onClick={applyLink}>
							Apply
						</button>
						{state?.link ? (
							<button
								type="button"
								className={BUTTON}
								onClick={() => {
									editor?.chain().focus().extendMarkRange("link").unsetLink().run();
									setAsking(null);
								}}
							>
								Remove link
							</button>
						) : null}
						<button
							type="button"
							className={BUTTON}
							onClick={() => {
								setAsking(null);
								editor?.commands.focus();
							}}
						>
							Cancel
						</button>
					</div>
				</div>
			)}
			<EditorContent editor={editor} />
			<span id={helpId} className="text-2 text-gray-11">
				{help ? `${help} ` : ""}Shift+Enter starts a new line in the same paragraph. Tab leaves the box.
			</span>
			<span className={`text-2 ${length > max ? "text-red-11" : "text-gray-11"}`}>
				{length} / {max} characters (as saved)
			</span>
		</div>
	);
}
