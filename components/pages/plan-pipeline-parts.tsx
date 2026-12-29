"use client";

/**
 * What a plan page shows of its pipeline (lib/pages/blocks/plan-pipeline.ts): clips to approve and comment
 * on, the calendar, accounts and recordings; and the links people leave there. What it holds and what the
 * reader may do with it is `BlockViewContext.plan`. Titles, texts and names are other people's: they are
 * shown as text, and an address is a plain link.
 */

import { useFormatter, useTranslations } from "use-intl";
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import type { Answer, PlanDate, PlanItem, PlanLink, PlanPipeline } from "@/lib/pages/plan-items";
import type { PlanOnPage } from "@/lib/pages/types";
import { profilePlatformLabel } from "@/lib/social/typed-accounts";
import { formatClock } from "@/lib/source/vision/details-shape";
import { PageMedia } from "./page-media";

const WORDS = "publicPages.planClient.clips";

function Out({ href, children }: { href: string; children: ReactNode }) {
	return (
		<a href={href} className="ael-cp-in" target="_blank" rel="noopener noreferrer nofollow">
			{children}
		</a>
	);
}

const never = () => () => undefined;
const zoneHere = () => new Intl.DateTimeFormat().resolvedOptions().timeZone;
/** Times are the reader's own once the page runs in their browser; until then the server's. */
const useZone = (): string | undefined => useSyncExternalStore(never, zoneHere, () => undefined);

// ── The name of someone without an account, asked once and kept in their browser ──

const NAME = "ae-plan-name";
const nameReaders = new Set<() => void>();
let nameTyped: string | null = null;
function nameNow(): string {
	if (nameTyped === null) {
		try {
			nameTyped = localStorage.getItem(NAME) ?? "";
		} catch {
			nameTyped = "";
		}
	}
	return nameTyped;
}
function typeName(name: string): void {
	nameTyped = name;
	try {
		localStorage.setItem(NAME, name);
	} catch {
		// Kept until the page is closed.
	}
	for (const read of nameReaders) read();
}
const readName = (read: () => void) => {
	nameReaders.add(read);
	return () => void nameReaders.delete(read);
};
const useName = (): string => useSyncExternalStore(readName, nameNow, () => "");

function NameField({ plan }: { plan: PlanOnPage }) {
	const t = useTranslations(WORDS);
	const id = useId();
	const name = useName();
	if (plan.signedIn) return null;
	return (
		<div className="ael-cp-field ael-cp-name">
			<label htmlFor={id}>{t("name")}</label>
			<input id={id} value={name} maxLength={80} autoComplete="name" onChange={(e) => typeName(e.target.value)} />
		</div>
	);
}

/** Runs what a form or button asks for, and says when it was not kept. */
function useSend(): { busy: boolean; failed: boolean; send: (what: () => Promise<void>) => Promise<boolean> } {
	const [state, setState] = useState<"idle" | "busy" | "failed">("idle");
	return {
		busy: state === "busy",
		failed: state === "failed",
		send: async (what) => {
			setState("busy");
			try {
				await what();
				setState("idle");
				return true;
			} catch {
				setState("failed");
				return false;
			}
		},
	};
}

function Failed({ failed }: { failed: boolean }) {
	const t = useTranslations(WORDS);
	return failed ? <p role="alert">{t("failed")}</p> : null;
}

// ── Clips to approve ─────────────────────────────────────────────────────────

/** Who approves here, for someone who may not. */
export function WhoApproves({ plan, className }: { plan: Pick<PlanOnPage, "approve" | "approvers" | "pipeline" | "signedIn" | "signInHref">; className?: string }) {
	const t = useTranslations(WORDS);
	if (plan.approve) return null;
	return (
		<p className={className} data-who-approves>
			{t(`only.${plan.approvers === "pipeline" && plan.pipeline ? "pipeline" : "owner"}`)}{" "}
			{plan.signedIn ? null : (
				<a className="ael-cp-in underline underline-offset-2" href={plan.signInHref}>
					{t("signIn")}
				</a>
			)}
		</p>
	);
}

/** `id` in the page, for a link in an email to open it at one clip. */
export const clipAnchor = (key: string): string => key.replace(":", "-");

function Said({ item, plan }: { item: PlanItem; plan: PlanOnPage }) {
	const t = useTranslations(WORDS);
	const format = useFormatter();
	const timeZone = useZone();
	const name = useName();
	const { busy, failed, send } = useSend();
	const [comment, setComment] = useState("");
	const box = useRef<HTMLTextAreaElement>(null);
	const id = useId();
	const day = (at: string) => format.dateTime(new Date(at), { dateStyle: "medium", timeZone });
	const { answer } = item;

	async function press(status: Answer) {
		const kept = await send(() => plan.say(item.key, { status: answer?.status === status ? "" : status }, name));
		// What to change is what the pipeline's people need to read.
		if (kept && status === "rejected" && answer?.status !== status) box.current?.focus();
	}
	async function write(e: FormEvent) {
		e.preventDefault();
		if (comment.trim() && (await send(() => plan.say(item.key, { comment }, name)))) setComment("");
	}

	const last = answer ? t(answer.status === "approved" ? "approvedBy" : "changesBy", { name: answer.by, date: day(answer.at) }) : t(plan.approve ? "waiting" : "waits");

	return (
		<>
			{plan.approve ? (
				<fieldset className="ael-cp-answers">
					<legend>{last}</legend>
					<button type="button" className={`ael-btn ael-btn-sm ${answer?.status === "approved" ? "ael-btn-primary" : "ael-btn-ghost"}`} aria-pressed={answer?.status === "approved"} disabled={busy} onClick={() => void press("approved")}>
						{t("approve")}
					</button>
					<button type="button" className="ael-btn ael-btn-sm ael-btn-ghost" aria-pressed={answer?.status === "rejected"} disabled={busy} onClick={() => void press("rejected")}>
						{t("changes")}
					</button>
				</fieldset>
			) : (
				<p className="ael-cp-small">{last}</p>
			)}
			{item.comments.length ? (
				<ul className="ael-cp-comments">
					{item.comments.map((c) => (
						<li key={c.id}>
							<p className="ael-cp-small">
								{c.by} · {day(c.at)}
							</p>
							<p>{c.text}</p>
						</li>
					))}
				</ul>
			) : null}
			{plan.comments ? (
				<form className="ael-cp-field" onSubmit={(e) => void write(e)}>
					<label htmlFor={id}>{t(answer?.status === "rejected" ? "whatToChange" : "comment")}</label>
					<textarea id={id} ref={box} rows={2} maxLength={2000} value={comment} onChange={(e) => setComment(e.target.value)} />
					{comment.trim() ? (
						<button type="submit" className="ael-btn ael-btn-sm ael-btn-ghost" disabled={busy}>
							{t("send")}
						</button>
					) : null}
				</form>
			) : null}
			<Failed failed={failed} />
		</>
	);
}

function Clip({ item, plan }: { item: PlanItem; plan: PlanOnPage }) {
	const t = useTranslations(WORDS);
	const format = useFormatter();
	const timeZone = useZone();
	const facts = [
		item.kind === "clip" ? t("idea") : "",
		item.seconds ? formatClock(item.seconds) : "",
		item.source,
		item.at ? t("scheduledFor", { date: format.dateTime(new Date(item.at), { dateStyle: "medium", timeStyle: "short", timeZone }) }) : "",
		[...new Set(item.posts.map((p) => profilePlatformLabel(p.platform)))].join(", "),
	].filter(Boolean);
	const own = item.posts.filter((p) => p.text);
	return (
		<li id={clipAnchor(item.key)} className="ael-cp-post ael-cp-clip">
			{item.src ? <PageMedia media={{ id: item.key, name: "", kind: item.kind === "image" ? "image" : "video", src: item.src, poster: item.poster }} unavailable={t("gone")} /> : null}
			<div className="ael-cp-post-top">
				<h3>{item.title || t("untitled")}</h3>
				<p className="ael-cp-small">{facts.join(" · ")}</p>
			</div>
			{item.text && item.kind !== "video" && item.kind !== "image" ? <p className="ael-cp-words">{item.text}</p> : null}
			{(item.text && item.src) || own.length ? (
				<details>
					<summary>{t("postText")}</summary>
					{item.text && item.src ? <p className="ael-cp-lines">{item.text}</p> : null}
					{own.map((p) => (
						<div key={p.platform + p.account}>
							<p className="ael-cp-small">{[profilePlatformLabel(p.platform), p.account].filter(Boolean).join(" · ")}</p>
							<p className="ael-cp-lines">{p.text}</p>
						</div>
					))}
				</details>
			) : null}
			<Said item={item} plan={plan} />
		</li>
	);
}

const WAITS = { none: 0, rejected: 1, approved: 2 } as const;

export function PlanClips({ items, plan, max }: { items: PlanItem[]; plan: PlanOnPage; max: number }) {
	const t = useTranslations(WORDS);
	const [all, setAll] = useState(false);
	// Without an answer first, as it was when the page opened: a card does not move from under the button pressed on it.
	const [order] = useState(() => new Map([...items].sort((a, b) => WAITS[a.answer?.status ?? "none"] - WAITS[b.answer?.status ?? "none"]).map((i, at) => [i.key, at])));
	const sorted = [...items].sort((a, b) => (order.get(a.key) ?? order.size) - (order.get(b.key) ?? order.size));
	const shown = all ? sorted : sorted.slice(0, max);
	// biome-ignore lint/correctness/useExhaustiveDependencies: only the address the page was opened at
	useEffect(() => {
		const at = sorted.findIndex((i) => `#${clipAnchor(i.key)}` === window.location.hash);
		if (at >= max) setAll(true);
	}, []);
	useEffect(() => {
		if (all) document.getElementById(window.location.hash.slice(1))?.scrollIntoView();
	}, [all]);
	const waiting = items.filter((i) => !i.answer).length;
	return (
		<>
			<p className="ael-cp-count" aria-live="polite">
				{t(plan.approve ? "count" : "countWaits", { count: waiting })}
			</p>
			{plan.approve ? <p className="ael-cp-small ael-cp-only">{t("approveTells")}</p> : <WhoApproves plan={plan} className="ael-cp-small ael-cp-only" />}
			{plan.approve || plan.comments ? <NameField plan={plan} /> : null}
			<ul className="ael-cp-posts">
				{shown.map((item) => (
					<Clip key={item.key} item={item} plan={plan} />
				))}
			</ul>
			{shown.length < items.length ? (
				<button type="button" className="ael-btn ael-btn-ghost ael-cp-more" onClick={() => setAll(true)}>
					{t("more", { count: items.length - shown.length })}
				</button>
			) : null}
		</>
	);
}

// ── Calendar ─────────────────────────────────────────────────────────────────

function Days({ title, dates }: { title: string; dates: PlanDate[] }) {
	const t = useTranslations(WORDS);
	const format = useFormatter();
	const timeZone = useZone();
	const days = new Map<string, PlanDate[]>();
	for (const d of dates) {
		const day = format.dateTime(new Date(d.at), { dateStyle: "full", timeZone });
		days.set(day, [...(days.get(day) ?? []), d]);
	}
	if (!dates.length) return null;
	return (
		<section>
			<h3>{title}</h3>
			<ol className="ael-cp-days">
				{[...days].map(([day, on]) => (
					<li key={day}>
						<p>{day}</p>
						<ul>
							{on.map((d) => (
								<li key={d.id}>
									<time dateTime={d.at}>{format.dateTime(new Date(d.at), { timeStyle: "short", timeZone })}</time>
									<div>
										<p>{d.title || t("untitled")}</p>
										<ul className="ael-cp-small">
											{d.places.map((p) => (
												<li key={p.platform + p.account}>
													{[profilePlatformLabel(p.platform), p.account].filter(Boolean).join(" · ")} {p.url ? <Out href={p.url}>{t("seePost")}</Out> : null}
												</li>
											))}
										</ul>
									</div>
								</li>
							))}
						</ul>
					</li>
				))}
			</ol>
		</section>
	);
}

export function PlanCalendar({ dates, max }: { dates: PlanDate[]; max: number }) {
	const t = useTranslations(WORDS);
	const sorted = [...dates].sort((a, b) => (a.at < b.at ? -1 : 1));
	return (
		<div className="ael-cp-calendar">
			<Days title={t("next")} dates={sorted.filter((d) => !d.posted).slice(0, max)} />
			<Days title={t("posted")} dates={sorted.filter((d) => d.posted).reverse().slice(0, max)} />
		</div>
	);
}

// ── Accounts and recordings ──────────────────────────────────────────────────

function Avatar({ name, url }: { name: string; url: string }) {
	const [gone, setGone] = useState(false);
	return (
		<span className="ael-cp-avatar" aria-hidden="true">
			{url && !gone ? (
				// biome-ignore lint/performance/noImgElement: a profile picture on its network's own server
				// biome-ignore lint/a11y/noNoninteractiveElementInteractions: onError is a load failure, not an interaction
				<img src={url} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setGone(true)} />
			) : (
				(name.replace(/^@/, "")[0] ?? "").toUpperCase()
			)}
		</span>
	);
}

export function PlanAccounts({ accounts }: Pick<PlanPipeline, "accounts">) {
	return (
		<ul className="ael-cp-accounts">
			{accounts.map((a) => {
				const place = profilePlatformLabel(a.platform);
				return (
					<li key={a.platform + a.name}>
						<Avatar name={a.name || place} url={a.avatarUrl} />
						<div>
							<p>{a.profileUrl ? <Out href={a.profileUrl}>{a.name || place}</Out> : a.name || place}</p>
							<p className="ael-cp-small">{place}</p>
						</div>
					</li>
				);
			})}
		</ul>
	);
}

export function PlanSources({ sources }: Pick<PlanPipeline, "sources">) {
	return (
		<ul className="ael-cp-list">
			{sources.map((s, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: two recordings can have the same name
				<li key={i}>
					<span>{s.name}</span>
					{s.seconds ? <span className="ael-cp-small">{formatClock(s.seconds)}</span> : null}
				</li>
			))}
		</ul>
	);
}

// ── Links people leave ───────────────────────────────────────────────────────

const bare = (url: string) => url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");

function Link({ link, plan }: { link: PlanLink; plan: PlanOnPage }) {
	const t = useTranslations(WORDS);
	const format = useFormatter();
	const timeZone = useZone();
	const { busy, failed, send } = useSend();
	return (
		<li>
			<div>
				<p>
					<Out href={link.url}>{bare(link.url)}</Out>
				</p>
				{link.note ? <p>{link.note}</p> : null}
				<p className="ael-cp-small">
					{link.by} · {format.dateTime(new Date(link.at), { dateStyle: "medium", timeZone })}
				</p>
				<Failed failed={failed} />
			</div>
			{plan.edit || link.mine ? (
				<button type="button" className="ael-btn ael-btn-ghost ael-btn-sm" disabled={busy} aria-label={t("removeLink", { link: bare(link.url) })} onClick={() => void send(() => plan.removeLink(link.id))}>
					{t("remove")}
				</button>
			) : null}
		</li>
	);
}

export function PlanLinks({ plan }: { plan: PlanOnPage }) {
	const t = useTranslations(WORDS);
	const id = useId();
	const name = useName();
	const { busy, failed, send } = useSend();
	const [url, setUrl] = useState("");
	const [note, setNote] = useState("");
	async function add(e: FormEvent) {
		e.preventDefault();
		if (!url.trim() || !(await send(() => plan.addLink({ url, note }, name)))) return;
		setUrl("");
		setNote("");
	}
	return (
		<>
			{plan.links.length ? (
				<ul className="ael-cp-list">
					{plan.links.map((link) => (
						<Link key={link.id} link={link} plan={plan} />
					))}
				</ul>
			) : null}
			{plan.adding ? (
				<form className="ael-cp-card ael-cp-send" onSubmit={(e) => void add(e)}>
					<div className="ael-cp-field">
						<label htmlFor={`${id}-url`}>{t("link")}</label>
						<input id={`${id}-url`} type="text" inputMode="url" autoComplete="off" spellCheck={false} placeholder="https://" required value={url} onChange={(e) => setUrl(e.target.value)} />
					</div>
					<div className="ael-cp-field">
						<label htmlFor={`${id}-note`}>{t("linkNote")}</label>
						<input id={`${id}-note`} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
					</div>
					<NameField plan={plan} />
					<button type="submit" className="ael-btn ael-btn-primary" disabled={busy}>
						{t("addLink")}
					</button>
					<Failed failed={failed} />
				</form>
			) : null}
		</>
	);
}

/** Said to whoever edits the plan of a block with nothing in it yet; visitors see nothing of it. */
export function PlanWaits({ what }: { what: "pipeline" | "clips" | "calendar" | "accounts" | "sources" | "numbers" }) {
	const t = useTranslations(`${WORDS}.empty`);
	return <p className="ael-cp-missing">{t(what)}</p>;
}
