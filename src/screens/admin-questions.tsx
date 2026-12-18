import { useCallback, useEffect, useId, useState } from "react";
import type { AdminHelpFact, AdminThread } from "@/integrations/highlevel-chat/learning";
import { HELP_FACT_ANSWER_MAX, HELP_FACT_QUESTION_MAX, learnedFactMatches, normalizeMatchWords } from "@/lib/help/learned";
import { CARD, INPUT, MUTED, PRIMARY, SECONDARY } from "@/src/screens/install-setup";

/**
 * Admin → Questions: the latest
 * "Ask our team" threads; Mark answered turns the last question and the team's
 * reply into a suggested help fact. Below, the facts: edit, approve (the AI
 * Director then answers matching questions with it), take back, delete.
 * In English, like the Site panel.
 */

function when(iso: string | null): string {
	if (!iso) return "";
	const d = new Date(iso);
	return Number.isFinite(d.getTime()) ? d.toLocaleString() : "";
}

export function QuestionsSection() {
	const [threads, setThreads] = useState<AdminThread[] | null>(null);
	const [facts, setFacts] = useState<AdminHelpFact[]>([]);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState<string | null>(null);

	const load = useCallback(async () => {
		const res = await fetch("/api/highlevel-chat/questions", { credentials: "same-origin" });
		const body = (await res.json().catch(() => ({}))) as { threads?: AdminThread[]; facts?: AdminHelpFact[]; error?: string };
		if (!res.ok || !body.threads) {
			setError(body.error ?? `Could not load the questions (${res.status}).`);
			return;
		}
		setError(null);
		setThreads(body.threads);
		setFacts(body.facts ?? []);
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	const markAnswered = async (userId: string) => {
		setBusy(`thread:${userId}`);
		const res = await fetch("/api/highlevel-chat/questions", {
			method: "POST",
			credentials: "same-origin",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ userId }),
		});
		const body = (await res.json().catch(() => ({}))) as { error?: string };
		setBusy(null);
		if (!res.ok) setError(body.error ?? `Could not mark it answered (${res.status}).`);
		await load();
	};

	if (error && !threads) return <p className={`mt-6 ${CARD} ${MUTED}`}>{error}</p>;
	if (!threads) return <p className={`mt-6 ${MUTED}`}>Loading…</p>;
	const suggested = facts.filter((f) => f.status === "suggested");
	const approved = facts.filter((f) => f.status === "approved");

	return (
		<div className="mt-6 space-y-6">
			{error && (
				<p role="alert" className="text-2 text-red-11">
					{error}
				</p>
			)}
			<section className={CARD}>
				<h2 className="text-4 font-semibold text-gray-12">Questions people sent</h2>
				<p className={`mt-1 ${MUTED}`}>
					What people asked in the AI Director's "Ask our team", and your team's reply from HighLevel. Mark one answered
					when the reply would help others: it becomes a suggested help fact below. Nothing reaches the Director until you
					approve it.
				</p>
				{threads.length === 0 ? (
					<p className={`mt-3 ${MUTED}`}>No questions yet.</p>
				) : (
					<ul className="mt-3 space-y-3">
						{threads.map((th) => (
							<li key={th.userId} className="rounded-md border border-gray-a4 p-3 text-2">
								<div className="flex flex-wrap items-center gap-2 text-gray-11">
									<span>{th.email ?? "An account"}</span>
									<span>{when(th.lastAt)}</span>
									{th.answeredAt && <span className="text-green-11">Marked answered {when(th.answeredAt)}</span>}
								</div>
								{th.pair ? (
									<>
										<p className="mt-2 whitespace-pre-wrap text-gray-12">
											<span className="font-medium">Asked: </span>
											{th.pair.question.body}
										</p>
										<p className="mt-1 whitespace-pre-wrap text-gray-12">
											<span className="font-medium">Your team: </span>
											{th.pair.reply.body}
										</p>
									</>
								) : null}
								{th.waiting && (
									<p className="mt-2 whitespace-pre-wrap text-amber-11">
										<span className="font-medium">Waiting for a reply: </span>
										{th.waiting}
									</p>
								)}
								{th.pair && (
									<button
										type="button"
										className={`mt-2 ${SECONDARY}`}
										disabled={busy !== null}
										onClick={() => void markAnswered(th.userId)}
									>
										{busy === `thread:${th.userId}` ? "Marking…" : th.answeredAt ? "Mark answered again" : "Mark answered"}
									</button>
								)}
							</li>
						))}
					</ul>
				)}
			</section>

			<section className={CARD}>
				<h2 className="text-4 font-semibold text-gray-12">Help facts</h2>
				<p className={`mt-1 ${MUTED}`}>
					An approved fact answers a question in the AI Director when every one of its match words starts a word in the
					question, at once and without a model. Write the answer for anyone, not for the person who asked. Approved facts
					are public: guest pages carry them.
				</p>
				<h3 className="mt-4 text-3 font-medium text-gray-12">Suggested ({suggested.length})</h3>
				{suggested.length === 0 ? (
					<p className={`mt-2 ${MUTED}`}>None. Mark a question answered above to suggest one.</p>
				) : (
					<ul className="mt-2 space-y-3">
						{suggested.map((f) => (
							<FactEditor key={f.id} fact={f} onChanged={load} onError={setError} />
						))}
					</ul>
				)}
				<h3 className="mt-6 text-3 font-medium text-gray-12">Approved ({approved.length})</h3>
				{approved.length === 0 ? (
					<p className={`mt-2 ${MUTED}`}>None yet.</p>
				) : (
					<ul className="mt-2 space-y-3">
						{approved.map((f) => (
							<FactEditor key={f.id} fact={f} onChanged={load} onError={setError} />
						))}
					</ul>
				)}
			</section>
		</div>
	);
}

function FactEditor({
	fact,
	onChanged,
	onError,
}: {
	fact: AdminHelpFact;
	onChanged: () => Promise<void>;
	onError: (message: string | null) => void;
}) {
	const id = useId();
	const [question, setQuestion] = useState(fact.question);
	const [answer, setAnswer] = useState(fact.answer);
	const [words, setWords] = useState(fact.matchWords.join(", "));
	const [busy, setBusy] = useState(false);
	const matchWords = normalizeMatchWords(words.split(/[,\s]+/));
	const edited = question !== fact.question || answer !== fact.answer || matchWords.join(",") !== fact.matchWords.join(",");
	const matchesOwnQuestion = learnedFactMatches({ matchWords }, question);

	const patch = async (extra: Record<string, unknown>) => {
		setBusy(true);
		const res = await fetch("/api/highlevel-chat/facts", {
			method: "PATCH",
			credentials: "same-origin",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ id: fact.id, question, answer, matchWords, ...extra }),
		});
		const body = (await res.json().catch(() => ({}))) as { error?: string };
		setBusy(false);
		onError(res.ok ? null : (body.error ?? `Could not save it (${res.status}).`));
		if (res.ok) await onChanged();
	};

	const remove = async () => {
		setBusy(true);
		const res = await fetch(`/api/highlevel-chat/facts?id=${encodeURIComponent(fact.id)}`, {
			method: "DELETE",
			credentials: "same-origin",
		});
		setBusy(false);
		onError(res.ok ? null : `Could not delete it (${res.status}).`);
		if (res.ok) await onChanged();
	};

	return (
		<li className="rounded-md border border-gray-a4 p-3 text-2">
			<label htmlFor={`${id}-q`} className="font-medium text-gray-12">
				Question
			</label>
			<input
				id={`${id}-q`}
				className={`mt-1 ${INPUT}`}
				value={question}
				maxLength={HELP_FACT_QUESTION_MAX}
				onChange={(e) => setQuestion(e.target.value)}
			/>
			<label htmlFor={`${id}-a`} className="mt-2 block font-medium text-gray-12">
				Answer the Director gives
			</label>
			<textarea
				id={`${id}-a`}
				className={`mt-1 ${INPUT}`}
				rows={4}
				value={answer}
				maxLength={HELP_FACT_ANSWER_MAX}
				onChange={(e) => setAnswer(e.target.value)}
			/>
			<p className={MUTED}>
				{answer.trim().length} / {HELP_FACT_ANSWER_MAX}
			</p>
			<label htmlFor={`${id}-w`} className="mt-2 block font-medium text-gray-12">
				Match words
			</label>
			<input
				id={`${id}-w`}
				className={`mt-1 ${INPUT}`}
				value={words}
				placeholder="export, captions"
				onChange={(e) => setWords(e.target.value)}
			/>
			<p className={MUTED}>
				Separated by commas. Fewer words match more questions; "export" also matches "exporting".
				{matchWords.length === 0
					? " Add at least one word."
					: matchesOwnQuestion
						? ""
						: " These words do not all appear in the question above, so it would not match it."}
			</p>
			<div className="mt-2 flex flex-wrap gap-2">
				{fact.status === "suggested" ? (
					<button
						type="button"
						className={PRIMARY}
						disabled={busy || matchWords.length === 0 || !answer.trim()}
						onClick={() => void patch({ status: "approved" })}
					>
						Approve
					</button>
				) : (
					<button type="button" className={SECONDARY} disabled={busy} onClick={() => void patch({ status: "suggested" })}>
						Take back to suggested
					</button>
				)}
				<button type="button" className={SECONDARY} disabled={busy || !edited} onClick={() => void patch({})}>
					Save changes
				</button>
				<button type="button" className={SECONDARY} disabled={busy} onClick={() => void remove()}>
					Delete
				</button>
			</div>
			{fact.status === "approved" && fact.approvedAt && <p className={`mt-1 ${MUTED}`}>Approved {when(fact.approvedAt)}</p>}
		</li>
	);
}
