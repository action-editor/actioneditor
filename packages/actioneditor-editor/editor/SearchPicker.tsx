"use client";

import { Input } from "@actioneditor/ui";
import { X } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useState } from "react";
import { useTranslations } from "use-intl";
import type { Option } from "@/lib/business/profile";

/**
 * Picks several from a long list by typing. `search` gives the matches for what is typed; what it
 * answers for an older text is dropped. The list opens in the page, under the field, so a window
 * that scrolls never cuts it off.
 */
export function SearchPicker({
	label,
	placeholder,
	value,
	onChange,
	search,
	max,
	disabled,
}: {
	label: string;
	placeholder: string;
	value: Option[];
	onChange: (next: Option[]) => void;
	search: (text: string) => Option[] | Promise<Option[]>;
	max: number;
	disabled?: boolean;
}) {
	const t = useTranslations("business.picker");
	const id = useId();
	const [text, setText] = useState("");
	const [open, setOpen] = useState(false);
	const [found, setFound] = useState<Option[] | null>(null);
	const [failed, setFailed] = useState(false);
	const [active, setActive] = useState(0);

	useEffect(() => {
		if (!open) return;
		let stale = false;
		setFailed(false);
		const timer = setTimeout(async () => {
			try {
				const next = await search(text);
				if (stale) return;
				setFound(next);
				setActive(0);
			} catch {
				if (!stale) setFailed(true);
			}
		}, 150);
		return () => {
			stale = true;
			clearTimeout(timer);
		};
	}, [open, text, search]);

	const picked = new Set(value.map((v) => v.id));
	const shown = (found ?? []).filter((o) => !picked.has(o.id));
	const full = value.length >= max;
	/** A field for one choice is out of the way once that is made; taking it back brings the field. */
	const settled = full && max === 1;
	const add = (option: Option | undefined) => {
		if (!option || full) return;
		onChange([...value, option]);
		setText("");
	};
	const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			if (!open) setOpen(true);
			else if (shown.length) setActive((i) => (i + (e.key === "ArrowDown" ? 1 : shown.length - 1)) % shown.length);
		} else if (e.key === "Enter") {
			e.preventDefault();
			if (open) add(shown[active]);
		}
	};
	const choosing = open && !full;
	const listed = choosing && shown.length > 0;

	// Escape closes the list, not the window it is in: a dialog listens on the document, so this
	// hears the key before it, on the window.
	useEffect(() => {
		if (!choosing) return;
		const onEscape = (e: globalThis.KeyboardEvent) => {
			if (e.key !== "Escape") return;
			e.preventDefault();
			e.stopImmediatePropagation();
			setOpen(false);
		};
		window.addEventListener("keydown", onEscape, true);
		return () => window.removeEventListener("keydown", onEscape, true);
	}, [choosing]);

	return (
		<div className="flex flex-col gap-1">
			{settled ? (
				<p className="text-2 text-text-primary">{label}</p>
			) : (
				<label htmlFor={id} className="text-2 text-text-primary">
					{label}
				</label>
			)}
			{value.length > 0 ? (
				<ul className="flex flex-wrap gap-1" aria-label={t("picked", { label })}>
					{value.map((v) => (
						<li key={v.id} className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-background-secondary py-0.5 pl-2 pr-1 text-1 text-text-primary">
							<span className="min-w-0 break-words">{v.label}</span>
							<button
								type="button"
								disabled={disabled}
								aria-label={t("remove", { name: v.label })}
								className="rounded p-1 text-text-secondary hover:text-text-primary focus-visible:outline-2 focus-visible:outline-primary"
								onClick={() => {
									onChange(value.filter((o) => o.id !== v.id));
									if (settled) requestAnimationFrame(() => document.getElementById(id)?.focus());
								}}
							>
								<X size={12} aria-hidden="true" />
							</button>
						</li>
					))}
				</ul>
			) : null}
			{settled ? null : (
				<Input
					id={id}
					role="combobox"
					aria-expanded={listed}
					aria-controls={listed ? `${id}-list` : undefined}
					aria-activedescendant={listed ? `${id}-${active}` : undefined}
					aria-autocomplete="list"
					autoComplete="off"
					placeholder={full ? t("full", { max }) : placeholder}
					value={text}
					disabled={disabled || full}
					onFocus={() => setOpen(true)}
					onBlur={() => setOpen(false)}
					onChange={(e) => {
						setText(e.target.value);
						setOpen(true);
					}}
					onKeyDown={onKeyDown}
				/>
			)}
			{listed ? (
				<div id={`${id}-list`} role="listbox" aria-label={label} className="max-h-44 overflow-y-auto rounded-md border border-border bg-background">
					{shown.map((o, i) => (
						// biome-ignore lint/a11y/useKeyWithClickEvents: the field keeps the focus and takes the arrows and Enter for the marked option (onKeyDown)
						<div
							key={o.id}
							id={`${id}-${i}`}
							role="option"
							tabIndex={-1}
							aria-selected={i === active}
							ref={i === active ? (el) => el?.scrollIntoView({ block: "nearest" }) : undefined}
							className={`cursor-pointer px-3 py-1.5 text-2 text-text-primary ${i === active ? "bg-background-elevated" : ""}`}
							// Keeps the focus in the field, so picking several needs no second click there.
							onMouseDown={(e) => e.preventDefault()}
							onMouseMove={() => setActive(i)}
							onClick={() => add(o)}
						>
							{o.label}
						</div>
					))}
				</div>
			) : open && (failed || (found !== null && text.trim().length > 1)) ? (
				<p role="status" className="text-1 text-text-secondary">
					{failed ? t("failed") : t("none")}
				</p>
			) : null}
		</div>
	);
}
