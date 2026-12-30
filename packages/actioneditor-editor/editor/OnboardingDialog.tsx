"use client";

/**
 * The first-visit questions, before the first tour, each of which can be skipped: the newsletter
 * (for someone who has not said yes to it; a Google sign-up never saw the sign-in form's box),
 * what the person wants from the app, their website and social accounts, their industry and area
 * (Claude suggests them where the site has that on), and (off for now) their Apify key. From a website
 * or an account a pipeline is made for them, also when they leave early (lib/onboarding/first-pipeline.ts),
 * and the last window offers to have its plan written. Asked once per
 * account (`users.onboarded_at`), the first time they are in the editor signed in, so someone who
 * began as a guest is asked after signing up. Closing the window skips the rest. Connecting a
 * social account can leave the page: goals are saved by then, so the questions go on from there.
 * The Welcome tour and the model download offer wait for it (lib/onboarding/state.ts), and never
 * for long: when the answer cannot be read, nothing is asked.
 */

import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input } from "@actioneditor/ui";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { PostingConnections } from "@/components/posting-connections";
import { nobodyToAnswer } from "@/lib/editor/web-confirm";
import { serviceKey } from "@/lib/keys/service-keys";
import { loadResearch } from "@/lib/business/client";
import { LOCAL_PIPELINES_CHANGED_EVENT } from "@/lib/editor/session";
import { joinNewsletter, loadOnboarding, makeFirstPipeline, type OnboardingState, saveAccountServiceKey, saveOnboarding } from "@/lib/onboarding/client";
import type { Goal } from "@/lib/onboarding/goals";
import { settleOnboarding } from "@/lib/onboarding/state";
import { publicSite } from "@/lib/site/public-site";
import { getEditorHost } from "@/packages/editor-host";
import { BusinessProfileForm, type BusinessProfileHandle } from "./BusinessProfile";
import { type FirstPlan, FirstPlanStep } from "./FirstPlanStep";
import { GoalsPicker } from "./GoalsPicker";
import { TypedSocialAccounts, type TypedSocialAccountsHandle } from "./TypedSocialAccounts";
import { WebsiteField, type WebsiteFieldHandle } from "./WebsiteField";

const READ_TIMEOUT_MS = 8_000;
const APIFY = serviceKey("apify");
let claimed = false;

type Step = "newsletter" | "goals" | "social" | "business" | "apify" | "plan";

/** Goals on record, or a return from connecting an account: the earlier questions are behind the person. */
function firstStep(state: OnboardingState): Step {
	if (state.goals.length > 0 || new URLSearchParams(window.location.search).get("posting") === "returned") return "social";
	return state.askNewsletter ? "newsletter" : "goals";
}

/** `askApify`: off, so sign-up asks for no key; Settings → Keys takes one (integrations/apify/README.md says what uses it). */
export function OnboardingDialog({ askApify = false }: { askApify?: boolean }) {
	const t = useTranslations("onboarding");
	const keyId = useId();
	const typedAccounts = useRef<TypedSocialAccountsHandle>(null);
	const website = useRef<WebsiteFieldHandle>(null);
	const business = useRef<BusinessProfileHandle>(null);
	// The editor can be mounted twice in a page: one of them asks.
	const [mine] = useState(() => {
		if (claimed) return false;
		claimed = true;
		return true;
	});
	const [open, setOpen] = useState(false);
	const [step, setStep] = useState<Step>("goals");
	const [goals, setGoals] = useState<Goal[]>([]);
	const [apifyKey, setApifyKey] = useState("");
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [first, setFirst] = useState<(FirstPlan & { name: string }) | null>(null);
	const making = useRef<ReturnType<typeof makeFirstPipeline> | null>(null);

	useEffect(() => {
		if (!mine) return;
		if (getEditorHost().identity.promptForAccount || nobodyToAnswer(window as Parameters<typeof nobodyToAnswer>[0])) {
			settleOnboarding();
			return;
		}
		let gone = false;
		let poll: ReturnType<typeof setInterval> | undefined;
		loadOnboarding(AbortSignal.timeout(READ_TIMEOUT_MS))
			.then((state) => {
				if (gone) return;
				if (!state.signedIn || state.onboarded) {
					settleOnboarding();
					return;
				}
				setGoals(state.goals);
				setStep(firstStep(state));
				// Not over a window the address opened (an import, Settings).
				const ask = () => {
					if (document.querySelector("[role='dialog'][data-state='open']")) return;
					clearInterval(poll);
					setOpen(true);
				};
				poll = setInterval(ask, 500);
				ask();
			})
			.catch(() => {
				if (!gone) settleOnboarding();
			});
		return () => {
			gone = true;
			clearInterval(poll);
		};
	}, [mine]);

	if (!mine) return null;

	const go = (next: Step) => {
		setError(null);
		setStep(next);
	};

	/** Their pipeline, asked for once: two at a time would be two pipelines. */
	const pipeline = () => {
		making.current ??= makeFirstPipeline().then((made) => {
			// The list beside the editor was read before there was one.
			if (made) window.dispatchEvent(new Event(LOCAL_PIPELINES_CHANGED_EVENT));
			return made;
		});
		return making.current;
	};

	/** Never keeps the person here: if it is not saved, they are asked again another day. */
	const finish = () => {
		if (saving) return;
		leave();
	};
	const leave = () => {
		void saveOnboarding({ done: true }).catch(() => undefined);
		void pipeline().catch(() => undefined);
		setOpen(false);
		settleOnboarding();
	};

	/** Their pipeline is made, and its plan offered; without one there is nothing more to ask. */
	const offerPlan = async () => {
		setSaving(true);
		try {
			const made = await pipeline();
			if (!made) return leave();
			setFirst({ name: made.name, plan: made.plan, research: await loadResearch(made.plan) });
			go("plan");
		} catch {
			leave();
		} finally {
			setSaving(false);
		}
	};
	const afterBusiness = () => (askApify ? go("apify") : void offerPlan());

	/** Both are saved before the industry is asked, so Claude has them to read. */
	const saveSocial = async () => {
		if ((await website.current?.save()) === false) return;
		if ((await typedAccounts.current?.save()) === false) return;
		go("business");
	};

	/** Saves this step's answer, then goes on; a failure is said here and can be tried again or skipped. */
	const save = async (work: () => Promise<void>, failed: string, then: () => void) => {
		setSaving(true);
		setError(null);
		try {
			await work();
			then();
		} catch (e) {
			setError((step === "apify" && e instanceof Error && e.message) || failed);
		} finally {
			setSaving(false);
		}
	};

	const problem = error ? (
		<p role="alert" className="text-2 text-red-11">
			{error}
		</p>
	) : null;

	return (
		<Dialog open={open} onOpenChange={(next) => (next ? undefined : finish())}>
			{/* A click beside it is not an answer; Escape, the cross and the buttons are. */}
			<DialogContent
				data-onboarding={step}
				onInteractOutside={(e) => e.preventDefault()}
				// On the window, not its first button ("No thanks"): Enter answers nothing by accident.
				onOpenAutoFocus={(e) => {
					e.preventDefault();
					(e.currentTarget as HTMLElement).focus();
				}}
				className="max-h-[90dvh] grid-cols-[minmax(0,1fr)] overflow-y-auto"
			>
				<DialogHeader>
					<DialogTitle>{step === "goals" ? t("title") : t(`${step}.title`)}</DialogTitle>
					<DialogDescription>{step === "goals" ? t("hint") : step === "plan" ? t("plan.body", { name: first?.name ?? "" }) : t(`${step}.body`, { site: publicSite().name })}</DialogDescription>
				</DialogHeader>
				{step === "newsletter" ? (
					<>
						{problem}
						<DialogFooter className="gap-2">
							<Button variant="ghost" disabled={saving} onClick={() => go("goals")}>
								{t("newsletter.no")}
							</Button>
							<Button disabled={saving} onClick={() => void save(joinNewsletter, t("newsletter.failed"), () => go("goals"))}>
								{saving ? t("saving") : t("newsletter.yes")}
							</Button>
						</DialogFooter>
					</>
				) : step === "goals" ? (
					<>
						<GoalsPicker legend={t("title")} value={goals} disabled={saving} onChange={setGoals} />
						{problem}
						<DialogFooter className="gap-2">
							<Button variant="ghost" disabled={saving} onClick={() => go("social")}>
								{t("skip")}
							</Button>
							<Button disabled={saving || goals.length === 0} onClick={() => void save(() => saveOnboarding({ goals }), t("saveFailed"), () => go("social"))}>
								{saving ? t("saving") : t("continue")}
							</Button>
						</DialogFooter>
					</>
				) : step === "social" ? (
					<>
						<WebsiteField ref={website} />
						<TypedSocialAccounts ref={typedAccounts} />
						<section className="flex flex-col gap-2 border-t border-border pt-4">
							<h3 className="text-3 font-semibold text-text-primary">{t("social.autoTitle")}</h3>
							<p className="text-2 text-text-secondary">{t("social.autoBody")}</p>
							<PostingConnections />
						</section>
						<DialogFooter className="gap-2">
							<Button variant="ghost" onClick={() => go("business")}>
								{t("skip")}
							</Button>
							<Button onClick={() => void saveSocial()}>{t("continue")}</Button>
						</DialogFooter>
					</>
				) : step === "business" ? (
					<>
						<BusinessProfileForm ref={business} lookUpFirst />
						<DialogFooter className="gap-2">
							<Button variant="ghost" disabled={saving} onClick={afterBusiness}>
								{t("skip")}
							</Button>
							<Button disabled={saving} onClick={() => void business.current?.save().then((ok) => ok && afterBusiness())}>
								{saving ? t("saving") : t("continue")}
							</Button>
						</DialogFooter>
					</>
				) : step === "plan" ? (
					first && <FirstPlanStep first={first} onDone={leave} />
				) : (
					<form
						className="flex flex-col gap-4"
						onSubmit={(e) => {
							e.preventDefault();
							// `saving` is still true in this render's finish: end the questions without its guard.
							void save(() => saveAccountServiceKey("apify", apifyKey.trim()), t("apify.failed"), leave);
						}}
					>
						<p className="text-2">
							<a href={APIFY?.signupPage.url} target="_blank" rel="noopener noreferrer sponsored" className="text-(--brand-text) underline underline-offset-2">
								{t("apify.signUp")}
							</a>
							{" · "}
							<a href={APIFY?.keyPage} target="_blank" rel="noopener noreferrer" className="text-(--brand-text) underline underline-offset-2">
								{t("apify.getKey")}
							</a>
						</p>
						<div className="flex flex-col gap-1">
							<label htmlFor={keyId} className="text-2 text-text-primary">
								{t("apify.keyLabel")}
							</label>
							<Input id={keyId} type="password" autoComplete="off" spellCheck={false} value={apifyKey} disabled={saving} onChange={(e) => setApifyKey(e.target.value)} />
							<p className="text-1 text-text-secondary">{t("apify.kept")}</p>
						</div>
						{problem}
						<DialogFooter className="gap-2">
							<Button type="button" variant="ghost" disabled={saving} onClick={finish}>
								{t("skip")}
							</Button>
							<Button type="submit" disabled={saving || !apifyKey.trim()}>
								{saving ? t("saving") : t("apify.save")}
							</Button>
						</DialogFooter>
					</form>
				)}
			</DialogContent>
		</Dialog>
	);
}
