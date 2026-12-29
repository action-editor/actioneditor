"use client";

import { Check, MessageSquare, Undo2 } from "lucide-react";
import { useFormatter, useTranslations } from "use-intl";
import type { Said } from "@/lib/pages/plan-items";

/** The last answer, in one line. */
function Answer({ answer }: { answer: NonNullable<Said["answer"]> }) {
	const t = useTranslations("publicPages.planClient.clips");
	const format = useFormatter();
	const approved = answer.status === "approved";
	const Icon = approved ? Check : Undo2;
	return (
		<span className={`flex items-start gap-1 font-medium ${approved ? "text-emerald-11" : "text-amber-11"}`}>
			<Icon size={12} aria-hidden className="mt-0.5 shrink-0" />
			{t(approved ? "approvedBy" : "changesBy", { name: answer.by, date: format.dateTime(new Date(answer.at), { dateStyle: "medium" }) })}
		</span>
	);
}

/** What people with a plan's link said of a video or clip idea (lib/pages/plan-answers.ts), in full. */
export function PlanSaid({ said }: { said: Said }) {
	const format = useFormatter();
	return (
		<div className="space-y-1 text-1 text-text-primary" data-plan-said>
			{said.answer ? <Answer answer={said.answer} /> : null}
			{said.comments.map((c) => (
				<p key={c.id} className="whitespace-pre-wrap break-words">
					<span className="text-text-secondary">
						{c.by}, {format.dateTime(new Date(c.at), { dateStyle: "medium" })}:
					</span>{" "}
					{c.text}
				</p>
			))}
		</div>
	);
}

/** The same in the row of a list: the answer, and how many comments there are to read. */
export function PlanSaidLine({ said }: { said: Said }) {
	const t = useTranslations("pipelineSources.drawer.planLink");
	return (
		<span className="flex flex-wrap items-center gap-x-2 text-10px" data-plan-said>
			{said.answer ? <Answer answer={said.answer} /> : null}
			{said.comments.length ? (
				<span className="flex items-center gap-1 text-text-secondary">
					<MessageSquare size={11} aria-hidden />
					{t("comments", { count: said.comments.length })}
				</span>
			) : null}
		</span>
	);
}
