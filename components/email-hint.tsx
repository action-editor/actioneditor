"use client";

import { type ComponentProps, useEffect, useId, useRef, useState } from "react";
import { emailFieldProblem, suggestEmailFix } from "@/lib/email/hints";

/**
 * The hint under an email field: what is wrong with what was typed, or "Did
 * you mean …?" for a likely typo of the domain (lib/email/hints). Hints only;
 * neither blocks a submit. Colours are inherited so it sits on any surface.
 */
export function EmailHint({
	value,
	onPick,
	id,
}: {
	value: string;
	/** The suggested address was pressed. */
	onPick: (email: string) => void;
	id?: string;
}) {
	const problem = emailFieldProblem(value);
	const fix = problem ? null : suggestEmailFix(value);
	if (problem) {
		return (
			<p id={id} role="alert" style={{ margin: "6px 0 0", fontSize: "var(--font-size-13px)", color: "var(--red-11)" }}>
				{problem}
			</p>
		);
	}
	if (!fix) return null;
	return (
		<p id={id} style={{ margin: "6px 0 0", fontSize: "var(--font-size-13px)" }}>
			Did you mean{" "}
			<button
				type="button"
				onClick={() => onPick(fix)}
				style={{
					padding: 0,
					border: "none",
					background: "none",
					color: "inherit",
					font: "inherit",
					fontWeight: 600,
					textDecoration: "underline",
					cursor: "pointer",
				}}
			>
				{fix}
			</button>
			?
		</p>
	);
}

/**
 * Whether a field's hint is on screen: shown a moment after the person leaves
 * the field, hidden again when they type. The short wait matters: a hint that
 * appeared the instant the field lost focus would push the button below it out
 * from under a click already on its way down.
 */
export function useFieldLeft(initial = false) {
	const [left, setLeft] = useState(initial);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const clear = () => {
		if (timer.current) clearTimeout(timer.current);
		timer.current = null;
	};
	useEffect(() => clear, []);
	return {
		left,
		/** Call from onBlur. */
		onLeave: () => {
			clear();
			timer.current = setTimeout(() => setLeft(true), 250);
		},
		/** Call from onChange. */
		onType: () => {
			clear();
			setLeft(false);
		},
		/** Show now (a submit was held to show the hint). */
		show: () => {
			clear();
			setLeft(true);
		},
	};
}

/**
 * An email input that shows {@link EmailHint} once the person leaves it, and
 * hides it again while they type. It keeps its own value, so it drops into a
 * plain server-rendered form: pass `name` and `defaultValue` as on an input.
 */
export function EmailHintInput({
	defaultValue,
	wrapClassName,
	...input
}: Omit<ComponentProps<"input">, "value" | "onChange" | "onBlur" | "type" | "defaultValue"> & {
	defaultValue?: string;
	wrapClassName?: string;
}) {
	const hintId = useId();
	const [value, setValue] = useState(defaultValue ?? "");
	// A value the server sent back (a form returned with an error) is checked straight away.
	const field = useFieldLeft(Boolean(defaultValue));
	return (
		<div className={wrapClassName}>
			<input
				{...input}
				type="email"
				value={value}
				onChange={(e) => {
					setValue(e.target.value);
					field.onType();
				}}
				onBlur={field.onLeave}
				aria-describedby={field.left ? hintId : undefined}
			/>
			{field.left ? <EmailHint id={hintId} value={value} onPick={setValue} /> : null}
		</div>
	);
}
