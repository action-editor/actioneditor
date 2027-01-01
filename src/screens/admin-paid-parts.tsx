/**
 * What the sections of /admin → Paid workflow runs are made of (admin-paid-workflows.tsx): what the page can do, one
 * thing at a time with what came of it, its fields, and amounts.
 */
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import type { PaidAdminView } from "@/integrations/highlevel-workflows/paid-admin";
import { OWN_KEY_PROVIDERS } from "@/lib/llm/own-keys/providers";
import type { OwnKeyModel } from "@/lib/llm/own-keys/uses";
import type { SiteSettings } from "@/lib/site/settings";
import { microsFromUsd, WORKFLOW_PRICE_MAX_MICROS, workflowUsd } from "@/lib/site/workflow-paid";
import { CARD, INPUT, LINK, MUTED } from "@/src/screens/install-setup";

/** What the page does; a failed one throws the error to show. */
export interface PaidActions {
	/** Site settings: the switch, the prices, who writes the texts, the prices of the other ways, the meters, the unpaid limit, the order of the accounts. */
	save: (
		settings: Partial<
			Pick<
				SiteSettings,
				| "workflowPaid"
				| "workflowPaidAccounts"
				| "workflowPaidAiSteps"
				| "workflowPaidMeter"
				| "workflowPaidMeters"
				| "workflowPaidPrices"
				| "workflowPaidRunMeter"
				| "workflowPaidRunMicros"
				| "workflowPaidWays"
				| "workflowPaidUnpaidMicros"
			>
		>,
	) => Promise<void>;
	/** One of this site's accounts, its name, model or sizes, one run's charge, or a way that is to sell again: a PUT of the page's own route. */
	change: (body: Record<string, unknown>) => Promise<PaidAdminView>;
	/** The models an AI key can use. */
	models: (provider: string, keyId: string | null) => Promise<OwnKeyModel[]>;
	reload: () => Promise<PaidAdminView>;
}

/** Thrown for a change that went through when the page could not be read again after it. */
export class NotReadAgain extends Error {
	constructor() {
		super("That went through, but this page could not be read again. Reload it to see how things are now.");
	}
}

/**
 * What gets the focus when some work is done, because what was pressed may be gone: found in the page as it is
 * then. `line` says what came of the work.
 */
export type FocusNext = (line: HTMLElement | null) => HTMLElement | null | undefined;
export type Run = (work: () => Promise<string>, focusNext?: FocusNext) => Promise<void>;

/** One thing at a time for a part of the page, and what came of it, said beside what was pressed. */
export function useWork(): { busy: boolean; run: Run; line: ReactNode; text: string } {
	const [busy, setBusy] = useState(false);
	const [status, setStatus] = useState<{ bad: boolean; text: string } | null>(null);
	const said = useRef<HTMLParagraphElement>(null);
	const next = useRef<FocusNext | undefined>(undefined);
	const run = useCallback<Run>(async (work, focusNext) => {
		setBusy(true);
		setStatus(null);
		try {
			setStatus({ bad: false, text: await work() });
		} catch (e) {
			setStatus({ bad: !(e instanceof NotReadAgain), text: e instanceof Error ? e.message : "That did not work." });
		} finally {
			next.current = focusNext;
			setBusy(false);
		}
	}, []);
	useEffect(() => {
		if (status) next.current?.(said.current)?.focus();
	}, [status]);
	const line = status?.text ? (
		<p ref={said} tabIndex={-1} role={status.bad ? "alert" : "status"} className={status.bad ? "text-2 text-red-11" : MUTED}>
			{status.text}
		</p>
	) : null;
	return { busy, run, line, text: status?.text ?? "" };
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section className={`${CARD} flex flex-col gap-3`}>
			<h2 className="text-4 font-semibold">{title}</h2>
			{children}
		</section>
	);
}

/** One field that is typed into, with its label and what it does. `after`: what stands beside it. */
export function Field({
	label,
	hint,
	warn,
	value,
	busy,
	onChange,
	wide,
	after,
}: {
	label: string;
	hint?: string;
	warn?: boolean;
	value: string;
	busy: boolean;
	onChange: (value: string) => void;
	wide?: boolean;
	after?: ReactNode;
}) {
	const id = useId();
	const input = (
		<input
			id={id}
			className={wide ? INPUT : `${INPUT} w-32`}
			inputMode={wide ? undefined : "decimal"}
			autoComplete="off"
			spellCheck={false}
			aria-describedby={hint ? `${id}-hint` : undefined}
			value={value}
			disabled={busy}
			onChange={(e) => onChange(e.target.value)}
		/>
	);
	return (
		<div className="flex flex-col gap-1">
			<label htmlFor={id} className="text-2 font-medium">
				{label}
			</label>
			{after ? (
				<div className="flex flex-wrap items-center gap-2">
					{input}
					{after}
				</div>
			) : (
				input
			)}
			{hint && (
				<p id={`${id}-hint`} className={warn ? "text-2 text-amber-12" : MUTED}>
					{hint}
				</p>
			)}
		</div>
	);
}

/** A key is typed here and never shown again. */
export function KeyField({ label, page, value, busy, onChange }: { label: string; page: string; value: string; busy: boolean; onChange: (value: string) => void }) {
	const id = useId();
	return (
		<div className="flex flex-col gap-1">
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<label htmlFor={id} className="text-2 font-medium">
					{label}
				</label>
				<a className={`text-2 ${LINK}`} href={page} target="_blank" rel="noopener noreferrer">
					Make one
				</a>
			</div>
			<input id={id} type="password" autoComplete="off" spellCheck={false} className={INPUT} value={value} disabled={busy} onChange={(e) => onChange(e.target.value)} />
		</div>
	);
}

/** What was typed, as millionths of a dollar. */
export function amount(typed: string, label: string, max = WORKFLOW_PRICE_MAX_MICROS): number {
	const micros = microsFromUsd(typed);
	if (micros === null || micros > max) throw new Error(`“${label}” needs an amount in dollars above 0 and at most ${workflowUsd(max)}, for example 0.10.`);
	return micros;
}

/** A saved amount as a field shows it: "0.10". */
export const dollars = (micros: number | undefined) => (micros === undefined ? "" : workflowUsd(micros).replace(/[$,]/g, ""));

/** "$0.05", or "$0.05 to $0.60". Lowest first. */
export const range = (micros: readonly number[]) => [...new Set([micros[0], micros[micros.length - 1]])].map(workflowUsd).join(" to ");

export const when = (iso: string) => new Date(iso).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" });

export const LABEL: Record<string, string> = { clore: "Clore", huggingface: "Hugging Face", ...Object.fromEntries(OWN_KEY_PROVIDERS.map((p) => [p.id, p.label])) };
