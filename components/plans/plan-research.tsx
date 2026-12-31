"use client";

/**
 * What a plan's research starts from, and the button that has it made (lib/business/client-plan.ts): on
 * /plan/<name> and in a pipeline's Plan link box. Work starts only when someone presses the button, on
 * their own Claude and Apify keys (or ones shared with them), or on the site's for the one plan it gives everybody who joins the
 * newsletter. In the editor's colours: another page puts it inside `openreel-editor`.
 */

import { Button, Input } from "@actioneditor/ui";
import { type FormEvent, type ReactNode, useEffect, useId, useState } from "react";
import { useFormatter, useLocale, useTranslations } from "use-intl";
import { changeResearch, loadResearch, ResearchRefused, searchPlaces } from "@/lib/business/client";
import { addressesIn, canRead, MAX_CLIENT_ACCOUNTS, MAX_CLIENT_PAGES, type ResearchState } from "@/lib/business/client-plan";
import { type Option, WORLD } from "@/lib/business/profile";
import { addToPlan, makeResearch } from "@/lib/business/run-research";
import { joinNewsletter } from "@/lib/onboarding/client";
import { type Goal, GOALS } from "@/lib/onboarding/goals";
import { KEYS_HREF, planSignUpHref } from "@/lib/pages/plan-browser";
import { SearchPicker } from "@/packages/actioneditor-editor/editor/SearchPicker";
import { type Direction, PlanDirection } from "./plan-direction";
import { PlanWeekly } from "./plan-weekly";
import { PostsCost } from "./posts-cost";

/** How often a page that did not start the work asks whether it is done. */
const CHECK_MS = 10_000;
const PROBLEMS = ["industry", "area", "pages", "running", "used", "same"] as const;
const LINK = "text-(--brand-text) underline underline-offset-2";

interface Fields {
	goals: Goal[];
	website: string;
	/** Profiles and other pages, one address a line. */
	accounts: string;
	direction: Direction;
	place: Option[];
}

const fieldsOf = (s: ResearchState): Fields => ({
	goals: s.goals,
	website: s.website,
	accounts: [...s.accounts.map((a) => a.profileUrl), ...s.pages].join("\n"),
	direction: { chosen: s.chosen, words: s.words },
	place: s.place ? [{ id: s.area, label: s.place }] : [],
});

export function PlanResearch({
	plan,
	own,
	href,
	onKeys,
	onMade,
	onScripts,
	onRead,
}: {
	plan: string;
	/** The plan is the viewer's. */
	own: boolean;
	/** Where the finished plan is: its page, or a place on this one. */
	href: string;
	/** Opens Settings → Keys, inside the editor. */
	onKeys?: () => void;
	/** The plan is there. This page still looks for what people ask and writes the scripts of its ideas: it must not be left or loaded again. */
	onMade: () => void;
	/** Those scripts are there. */
	onScripts?: () => void;
	/** Something was added to the plan that is there, or its numbers were read. */
	onRead?: () => void;
}) {
	const t = useTranslations("clientPlans");
	const goalWords = useTranslations("onboarding.goals");
	const locale = useLocale();
	const format = useFormatter();
	const id = useId();
	const [state, setState] = useState<ResearchState | null>(null);
	const [fields, setFields] = useState<Fields | null>(null);
	const [unread, setUnread] = useState(false);
	/** What is being done, in words. */
	const [doing, setDoing] = useState<string | null>(null);
	const [join, setJoin] = useState(false);
	const [apify, setApify] = useState(true);
	const [notes, setNotes] = useState("");
	const [ask, setAsk] = useState("");
	/** Of the plan this page made last. */
	const [scripts, setScripts] = useState<{ of: Promise<boolean>; are: "writing" | "ready" | "failed" } | null>(null);
	const [problem, setProblem] = useState("");
	const change = (part: Partial<Fields>) => {
		setProblem("");
		setFields((was) => was && { ...was, ...part });
	};

	useEffect(
		() =>
			void loadResearch(plan).then(
				(got) => {
					setState(got);
					setFields(fieldsOf(got));
				},
				() => setUnread(true),
			),
		[plan],
	);
	const elsewhere = Boolean(state?.running) && !doing;
	useEffect(() => {
		if (!elsewhere) return;
		const timer = setInterval(
			() =>
				void loadResearch(plan).then(
					(got) => {
						setState(got);
						if (!got.running && got.madeAt) onMade();
					},
					() => undefined,
				),
			CHECK_MS,
		);
		return () => clearInterval(timer);
	}, [elsewhere, plan, onMade]);

	// A key they add, or credit they buy, in another tab is there to work with when they come back.
	const lacking = state !== null && state.signedIn && (state.claude === null || !state.hasApify || Boolean(state.credit?.over));
	useEffect(() => {
		if (!lacking) return;
		const look = () => void loadResearch(plan).then(setState, () => undefined);
		window.addEventListener("focus", look);
		return () => window.removeEventListener("focus", look);
	}, [lacking, plan]);

	if (!state || !fields) {
		return (
			<p role={unread ? "alert" : "status"} className="text-2 text-text-primary">
				{t(unread ? "loadFailed" : "loading")}
			</p>
		);
	}

	/** Runs what a button asks for; what stopped it is said in words. */
	async function run(words: string, work: () => Promise<void>) {
		setDoing(words);
		setProblem("");
		setNotes("");
		setAsk("");
		setScripts(null);
		try {
			await work();
		} catch (err) {
			const known = err instanceof ResearchRefused ? PROBLEMS.find((p) => p === err.problem) : undefined;
			setProblem(err instanceof ResearchRefused && err.key ? t("keyProblem", { problem: err.problem }) : known ? t(`problems.${known}`) : t("failed"));
		} finally {
			setDoing(null);
		}
	}

	/** Keeps what was typed. An address that is none stays in its box and is named, and the answer is null: nothing is made from half of it. */
	async function keep(f: Fields): Promise<ResearchState | null> {
		const { refused, ...got } = await changeResearch(plan, {
			goals: f.goals,
			website: f.website,
			accounts: addressesIn(f.accounts),
			...f.direction,
			// Without an account there is nothing to search places with: Claude finds it.
			...(state?.signedIn ? { area: f.place[0]?.id ?? WORLD } : {}),
		});
		setState(got);
		const kept = fieldsOf(got);
		setFields({ ...kept, website: refused.website ? f.website : kept.website, accounts: [kept.accounts, ...refused.accounts].filter(Boolean).join("\n") });
		if (!refused.website && !refused.accounts.length) return got;
		const lines = refused.accounts.length ? t("refused", { lines: refused.accounts.join(", "), max: MAX_CLIENT_ACCOUNTS, pages: MAX_CLIENT_PAGES }) : "";
		setProblem([refused.website ? t("problems.website") : "", lines, t("restSaved")].filter(Boolean).join(" "));
		return null;
	}

	/** Says how the scripts are coming along. */
	function follow(of: Promise<boolean>) {
		setScripts({ of, are: "writing" });
		void of.then((written) => {
			setScripts((was) => (was?.of === of ? { of, are: written ? "ready" : "failed" } : was));
			if (written) onScripts?.();
		});
	}

	async function make(f: Fields) {
		let now = await keep(f);
		if (!now) return;
		if (now.free === "newsletter" && join) {
			await joinNewsletter();
			now = await loadResearch(plan);
			setState(now);
		}
		let { credit } = now;
		const { notRead, skipped, choose, scripts: of } = await makeResearch(plan, now, locale, {
			apify,
			step: (step, n, total) => setDoing(t(`steps.${step}`, { n, total })),
			state: (got) => {
				credit = got.credit ?? credit;
				setState(got);
				setFields(fieldsOf(got));
			},
			made: onMade,
		});
		if (choose) {
			setAsk(t("choose"));
			return;
		}
		const said = skipped.map((step) => t(`skipped.${step}`));
		if (notRead.length) said.push(t("notRead", { names: notRead.join(", ") }));
		if (credit?.over && (notRead.length || skipped.length)) said.push(t("creditUsed", { date: format.dateTime(new Date(credit.until), { dateStyle: "medium" }) }));
		setNotes([t("made"), ...said].join(" "));
		follow(of);
		onRead?.();
	}

	async function add(from: ResearchState) {
		const { skipped, scripts: of } = await addToPlan(plan, from, locale, { step: (step, n, total) => setDoing(t(`steps.${step}`, { n, total })), state: setState });
		setNotes([t("added"), ...skipped.map((step) => t(`skipped.${step}`))].join(" "));
		if (of) follow(of);
		onRead?.();
	}

	const busy = doing !== null || state.running;
	const offered = state.free === "newsletter";
	const turned = fields.direction.words.trim() !== state.words || fields.direction.chosen.join() !== state.chosen.join();
	const able = state.claude !== null || (offered && join) || (state.free === "change" && turned);
	const save = (e: FormEvent) => {
		e.preventDefault();
		void run(t("saving"), async () => {
			if (await keep(fields)) setNotes(t("saved"));
		});
	};
	const keys = (words: ReactNode) =>
		onKeys ? (
			// What was typed is there when they come back.
			<button type="button" className={LINK} onClick={() => void keep(fields).then(onKeys, onKeys)}>
				{words}
			</button>
		) : (
			<a className={LINK} href={KEYS_HREF} target="_blank" rel="noopener">
				{words}
			</a>
		);
	const input = "rounded-md border border-border bg-background px-3 py-2 text-2 text-text-primary";
	const cost = <PostsCost plan={plan} state={state} chosen={fields.direction.chosen} />;

	const form = (
		<form onSubmit={save} className="flex flex-col gap-4 text-2" data-plan-research>
			<fieldset disabled={busy} className="flex flex-col gap-2">
				<legend className="mb-1 text-2 text-text-primary">{t("goals")}</legend>
				<div className="flex flex-wrap gap-2">
					{GOALS.map((goal) => (
						<label key={goal} className="flex cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-1.5 text-2 text-text-primary has-checked:border-primary">
							<input type="checkbox" className="h-4 w-4 accent-primary" checked={fields.goals.includes(goal)} onChange={(e) => change({ goals: GOALS.filter((g) => (g === goal ? e.target.checked : fields.goals.includes(g))) })} />
							{goalWords(goal)}
						</label>
					))}
				</div>
			</fieldset>
			<label htmlFor={`${id}-website`} className="flex flex-col gap-1 text-2 text-text-primary">
				{t("website")}
				<Input id={`${id}-website`} value={fields.website} disabled={busy} inputMode="url" autoCapitalize="none" spellCheck={false} placeholder="example.com" onChange={(e) => change({ website: e.target.value })} />
			</label>
			<div className="flex flex-col gap-1">
				<label htmlFor={`${id}-accounts`} className="text-2 text-text-primary">
					{t("accounts")}
				</label>
				<textarea id={`${id}-accounts`} aria-describedby={`${id}-accounts-about`} rows={3} spellCheck={false} value={fields.accounts} disabled={busy} placeholder="instagram.com/yourname" onChange={(e) => change({ accounts: e.target.value })} className={input} />
				<p id={`${id}-accounts-about`} className="text-1 text-text-secondary">
					{t("accountsAbout", { max: MAX_CLIENT_ACCOUNTS, pages: MAX_CLIENT_PAGES })}
				</p>
			</div>
			<PlanDirection offered={state.offered} value={fields.direction} onChange={(direction) => change({ direction })} disabled={busy} ask={ask} />
			{state.signedIn ? (
				<>
					<SearchPicker label={t("place")} placeholder={t("placePlaceholder")} value={fields.place} onChange={(place) => change({ place })} search={searchPlaces} max={1} disabled={busy} />
				</>
			) : null}

			<div className="flex flex-col gap-2 text-2 text-text-primary">
				{offered ? (
					<>
						<p>{t("freeNewsletter")}</p>
						<label className="flex items-start gap-2">
							<input type="checkbox" className="mt-1 accent-primary" checked={join} disabled={busy} onChange={(e) => setJoin(e.target.checked)} />
							{t("joinNewsletter")}
						</label>
					</>
				) : null}
				{state.free === "change" ? <p>{t("freeChange")}</p> : null}
				{state.claude === "free" ? state.free === "change" ? null : <p>{t("costFree")}</p> : state.claude === "site" ? <p>{t("costSite")}</p> : state.claude === "own" ? <p>{t(state.shared.claude ? "costShared" : "cost")}</p> : null}
				{state.claude === null ? null : canRead(state) ? (
					<>
						<label className="flex items-start gap-2">
							<input type="checkbox" className="mt-1 accent-primary" checked={apify} disabled={busy} onChange={(e) => setApify(e.target.checked)} />
							{t("withApify")}
						</label>
						{apify ? cost : <p>{t("withoutApify")}</p>}
					</>
				) : (
					cost
				)}
				{state.claude === null && state.signedIn && !offered && state.free !== "change" ? <p>{t.rich(state.free === "used" ? "usedFree" : "needClaude", { keys })}</p> : null}
				{state.signedIn && !state.hasApify ? <p className="text-text-secondary">{t.rich(state.firstReading ? "needApifyMarket" : "needApify", { keys })}</p> : null}
				{state.signedIn ? null : <p>{t(state.free === "account" ? "signUpFree" : "signUpKeys")}</p>}
			</div>

			{state.adds.length && !busy ? (
				<div className="flex flex-col items-start gap-2 rounded-md border border-border p-3 text-2 text-text-primary" data-plan-adds>
					<p>{t("addNew")}</p>
					<ul className="flex list-disc flex-col gap-1 pl-5">
						{state.adds.map((what) => (
							<li key={what}>{t(`adds.${what}`)}</li>
						))}
					</ul>
					<p>{t(state.addsFree ? "addFree" : "addAbout")}</p>
					<Button type="button" size="sm" variant="outline" onClick={() => void run(t("saving"), () => add(state))}>
						{t("add")}
					</Button>
				</div>
			) : null}
			<div className="flex flex-wrap gap-2">
				{state.signedIn ? (
					<Button type="button" size="sm" disabled={busy || !able} onClick={() => void run(t("saving"), () => make(fields))}>
						{t(state.madeAt ? "update" : "make")}
					</Button>
				) : (
					<Button type="button" size="sm" disabled={busy} onClick={() => void run(t("saving"), async () => {
						// What was typed waits for them.
						if (await keep(fields)) window.location.assign(planSignUpHref(`/plan/${plan}`));
					})}>
						{t("signUp")}
					</Button>
				)}
				<Button type="submit" size="sm" variant="outline" disabled={busy}>
					{t("save")}
				</Button>
			</div>
			<div role="status" className="flex flex-col gap-1 text-2 text-text-primary empty:hidden">
				{busy ? <p>{doing ?? t("runningElsewhere")}</p> : notes ? <p>{notes}</p> : null}
				{scripts && !busy ? <p>{t(`scripts.${scripts.are}`)}</p> : null}
			</div>
			{scripts && !busy ? (
				<a className={`self-start ${LINK}`} href={href} {...(href.startsWith("#") ? {} : { target: "_blank", rel: "noopener" })}>
					{t("see")}
				</a>
			) : null}
			{problem ? (
				<p role="alert" className="break-words text-2 text-red-11">
					{problem}
				</p>
			) : null}
		</form>
	);
	if (!own || !state.signedIn) return form;
	return (
		<div className="flex flex-col gap-4">
			{form}
			<section aria-labelledby={`${id}-weekly`} className="flex flex-col gap-3 border-t border-border pt-4">
				<h3 id={`${id}-weekly`} className="text-2 font-semibold text-text-primary">
					{t("weekly.title")}
				</h3>
				{/* Again for other accounts. */}
				<PlanWeekly key={state.accounts.map((a) => a.profileUrl).join()} plan={plan} keys={keys} onRead={onRead} />
			</section>
		</div>
	);
}
