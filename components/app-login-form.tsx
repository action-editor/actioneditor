"use client";

import { useTranslations } from "use-intl";
import { DesktopSiteChooser } from "@/components/desktop-site-chooser";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import {
	looksLikeAnEmailSoFar,
	type NewsletterAnswer,
	newsletterEmailKey,
	updatesBoxShown,
} from "@/lib/marketing/copy";
import { useFieldLeft } from "@/components/email-hint";
import { isBuyPath } from "@/lib/access/types";
import { emailFieldProblemCode, suggestEmailFix } from "@/lib/email/hints";
import { publicSite } from "@/lib/site/public-site";

/**
 * Sign-in: a code by email (the default), a password
 * for people who set one, and Google when the provider is on. Every path ends
 * at /api/auth/* setting the app cookie; the form then navigates to `next`.
 */

type Props = {
	next: string;
	site: string | null;
	initialUpdates: boolean;
	showGoogle: boolean;
};

type Stage = "email" | "code" | "password" | "confirm";

const MIN_PASSWORD = 8;

async function postJson(
	url: string,
	body: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
	const res = await fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify(body),
	});
	let data: Record<string, unknown> = {};
	try {
		data = (await res.json()) as Record<string, unknown>;
	} catch {
		// Not JSON (a proxy error page); the status is enough.
	}
	return { ok: res.ok, status: res.status, data };
}

function errorText(data: Record<string, unknown>, fallback: string): string {
	return typeof data.error === "string" && data.error ? data.error : fallback;
}

export function AppLoginForm({ next, site, initialUpdates, showGoogle }: Props) {
	const t = useTranslations("login.form");
	const tHints = useTranslations("statusText.emailHints");
	const ids = { email: useId(), emailHint: useId(), code: useId(), password: useId(), updates: useId() };
	const [stage, setStage] = useState<Stage>("email");
	const [email, setEmail] = useState("");
	const [code, setCode] = useState("");
	const [password, setPassword] = useState("");
	const [createAccount, setCreateAccount] = useState(false);
	const [updates, setUpdates] = useState(initialUpdates);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	// Somebody on their way to buy something is not asked about the newsletter: it comes with what they buy, which the checkout says.
	const buying = isBuyPath(next);
	// The newsletter box is asked once per person. When a complete address is typed the form
	// asks the server whether that address has already answered; the box shows only when it
	// has not. It counts only when it was on screen: nobody is subscribed by a box they never saw.
	const [answer, setAnswer] = useState<NewsletterAnswer | null>(null);
	const [held, setHeld] = useState(false);
	// Hints under the email field show once the person leaves it, and hide again while they type.
	const emailHints = useFieldLeft();
	const emailLeft = emailHints.left;
	const emailProblemCode = emailLeft ? emailFieldProblemCode(email) : null;
	const emailProblem = emailProblemCode ? tHints(emailProblemCode) : null;
	const emailFix = emailLeft && !emailProblem ? suggestEmailFix(email) : null;
	const lookups = useRef(new Map<string, Promise<boolean>>());
	const latestEmail = useRef(email);
	latestEmail.current = email;

	/** Whether to ask this address (one request per address; a failed lookup asks). */
	const lookUp = (value: string): Promise<boolean> => {
		const key = newsletterEmailKey(value);
		let pending = lookups.current.get(key);
		if (!pending) {
			pending = postJson("/api/auth/newsletter-choice", { email: key })
				.then(({ ok, data }) => !ok || data.ask !== false)
				.catch(() => true);
			lookups.current.set(key, pending);
		}
		return pending.then((ask: boolean) => {
			if (newsletterEmailKey(latestEmail.current) === key) setAnswer({ email: key, ask });
			return ask;
		});
	};

	// Look up shortly after typing stops; leaving the field looks up at once.
	// biome-ignore lint/correctness/useExhaustiveDependencies: lookUp only reads refs
	useEffect(() => {
		if (buying || !looksLikeAnEmailSoFar(email)) return;
		const timer = setTimeout(() => void lookUp(email), 600);
		return () => clearTimeout(timer);
	}, [email]);

	const updatesShown = updatesBoxShown(email, answer);

	/**
	 * Before a submit that can make an account: if the box should be asked but has not been on
	 * screen yet (Enter pressed before the lookup came back), show it and hold this one submit.
	 */
	const boxWasOffered = async (): Promise<boolean> => {
		if (buying || updatesShown || !looksLikeAnEmailSoFar(email)) return true;
		if (!(await lookUp(email))) return true;
		setHeld(true);
		return false;
	};
	const ctx = { next, site, updates: updatesShown && updates };
	const googleParams = new URLSearchParams({ next });
	if (site) googleParams.set("site", site);
	if (updatesShown && updates) googleParams.set("updates", "1");

	const text = "text-gray-11";
	const muted = "text-gray-11";
	const link = "text-[var(--site-accent-11,var(--indigo-11))] font-semibold";
	const input = "block w-full rounded-xl border border-gray-6 bg-gray-1 px-4 py-3 text-gray-12 placeholder:text-gray-10 focus:border-[var(--site-accent-8,var(--indigo-8))] focus:outline-none";
	const primary = "block w-full py-4 px-6 rounded-xl bg-[var(--site-accent-9,var(--indigo-9))] hover:bg-[var(--site-accent-10,var(--indigo-10))] text-[var(--site-accent-contrast,#fff)] font-bold text-center transition-colors shadow-lg disabled:opacity-60";
	const secondary = "block w-full py-3 px-6 rounded-xl border border-gray-6 bg-gray-1 text-gray-12 font-semibold text-center hover:border-gray-7 disabled:opacity-60";
	const errorBox = "mb-4 text-2 text-red-11 bg-red-2 border border-red-6 rounded-xl px-4 py-3";
	const noticeBox = "mb-4 text-2 text-gray-11 bg-gray-2 border border-gray-6 rounded-xl px-4 py-3";

	const run = async (work: () => Promise<void>) => {
		setBusy(true);
		setError(null);
		try {
			await work();
		} catch {
			setError(t("genericError"));
		} finally {
			setBusy(false);
		}
	};

	const sendCode = (event: FormEvent) => {
		event.preventDefault();
		void run(async () => {
			if (fixNotYetShown()) return;
			if (!(await boxWasOffered())) return;
			const { ok, data } = await postJson("/api/auth/otp/send", { email, ...ctx });
			if (!ok) {
				setError(errorText(data, t("sendFailed")));
				return;
			}
			setNotice(t("codeSent", { email: email.trim() }));
			setCode("");
			setStage("code");
		});
	};

	const verifyCode = (event: FormEvent) => {
		event.preventDefault();
		void run(async () => {
			const { ok, data } = await postJson("/api/auth/otp/verify", { email, token: code, ...ctx });
			if (!ok) {
				setError(errorText(data, t("codeWrong")));
				return;
			}
			window.location.assign(typeof data.next === "string" ? data.next : next);
		});
	};

	const submitPassword = (event: FormEvent) => {
		event.preventDefault();
		if (password.length < MIN_PASSWORD) {
			setError(t("passwordTooShort", { min: MIN_PASSWORD }));
			return;
		}
		void run(async () => {
			if (createAccount && fixNotYetShown()) return;
			if (createAccount && !(await boxWasOffered())) return;
			const { ok, data } = await postJson("/api/auth/password", {
				mode: createAccount ? "sign-up" : "sign-in",
				email,
				password,
				...ctx,
			});
			if (!ok) {
				setError(errorText(data, t("passwordWrong")));
				return;
			}
			if (data.pending === "confirm_email") {
				setNotice(t("confirmEmail"));
				setCode("");
				setStage("confirm");
				return;
			}
			window.location.assign(typeof data.next === "string" ? data.next : next);
		});
	};

	/**
	 * Enter pressed without leaving the field: if the address has a likely typo the person has
	 * not been shown, show the suggestion and hold this one submit. The next press goes through.
	 */
	const fixNotYetShown = (): boolean => {
		if (emailLeft || !suggestEmailFix(email)) return false;
		emailHints.show();
		return true;
	};

	const updatesBox = !updatesShown ? null : (
		<label htmlFor={ids.updates} className={`flex gap-3 items-start text-2 mb-6 ${text}`}>
			<input
				id={ids.updates}
				type="checkbox"
				name="updates"
				value="1"
				checked={updates}
				onChange={(e) => setUpdates(e.target.checked)}
				className="mt-1"
			/>
			<span>
				{t("updatesLabel", { site: publicSite().name })}
				{held ? <span className={`block mt-1 ${muted}`}>{t("updatesHeld")}</span> : null}
			</span>
		</label>
	);

	const emailField = (
		<div className="mb-4">
			<label htmlFor={ids.email} className={`block text-2 font-semibold mb-1 ${text}`}>
				{t("emailLabel")}
			</label>
			<input
				id={ids.email}
				type="email"
				name="email"
				autoComplete="email"
				required
				value={email}
				onChange={(e) => {
					setEmail(e.target.value);
					emailHints.onType();
				}}
				onBlur={() => {
					emailHints.onLeave();
					if (!buying && looksLikeAnEmailSoFar(email)) void lookUp(email);
				}}
				placeholder="you@example.com"
				aria-invalid={emailProblem ? true : undefined}
				aria-describedby={emailProblem || emailFix ? ids.emailHint : undefined}
				className={input}
			/>
			{emailProblem ? (
				<p id={ids.emailHint} role="alert" className="mt-2 text-2 text-red-11">
					{emailProblem}
				</p>
			) : emailFix ? (
				<p id={ids.emailHint} className={`mt-2 text-2 ${text}`}>
					{t.rich("didYouMean", {
						suggestion: emailFix,
						fix: (chunks) => (
							<button
								type="button"
								className={`${link} underline`}
								onClick={() => {
									setEmail(emailFix);
									emailHints.onType();
								}}
							>
								{chunks}
							</button>
						),
					})}
				</p>
			) : null}
		</div>
	);

	return (
		<div className="text-left">
			{error ? <p className={errorBox}>{error}</p> : null}
			{notice && stage !== "email" ? <p className={noticeBox}>{notice}</p> : null}

			{stage === "email" ? (
				<form onSubmit={sendCode}>
					{emailField}
					{updatesBox}
					<button type="submit" disabled={busy} className={primary}>
						{busy ? t("sending") : t("emailMeCode")}
					</button>
					{showGoogle ? (
						<a href={`/api/auth/google?${googleParams}`} className={`${secondary} mt-3`}>
							{t("continueWithGoogle")}
						</a>
					) : null}
					<p className={`mt-6 text-2 text-center ${muted}`}>
						<button
							type="button"
							onClick={() => {
								setError(null);
								setStage("password");
							}}
							className={link}
						>
							{t("usePassword")}
						</button>
					</p>
				</form>
			) : null}

			{stage === "code" || stage === "confirm" ? (
				<form onSubmit={verifyCode}>
					{stage === "confirm" ? <p className={`mb-4 text-2 ${text}`}>{t("confirmBody")}</p> : null}
					<div className="mb-4">
						<label htmlFor={ids.code} className={`block text-2 font-semibold mb-1 ${text}`}>
							{t("codeLabel")}
						</label>
						<input
							id={ids.code}
							type="text"
							name="token"
							inputMode="numeric"
							autoComplete="one-time-code"
							pattern="[0-9]*"
							maxLength={10}
							required
							autoFocus
							value={code}
							onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
							placeholder="12345678"
							className={`${input} tracking-[0.3em] text-center text-4`}
						/>
					</div>
					<button type="submit" disabled={busy || code.length < 6} className={primary}>
						{busy ? t("signingIn") : t("signIn")}
					</button>
					{stage === "code" ? (
						<p className={`mt-6 text-2 text-center ${muted}`}>
							{t("noEmail")}{" "}
							<button type="button" onClick={sendCode} disabled={busy} className={link}>
								{t("sendAnother")}
							</button>
							{" · "}
							<button
								type="button"
								onClick={() => {
									setError(null);
									setNotice(null);
									setStage("email");
								}}
								className={link}
							>
								{t("changeEmail")}
							</button>
						</p>
					) : (
						<p className={`mt-6 text-2 text-center ${muted}`}>
							{t("alreadyConfirmed")}{" "}
							<button
								type="button"
								onClick={() => {
									setError(null);
									setNotice(null);
									setCreateAccount(false);
									setStage("password");
								}}
								className={link}
							>
								{t("signIn")}
							</button>
						</p>
					)}
				</form>
			) : null}

			{stage === "password" ? (
				<form onSubmit={submitPassword}>
					{emailField}
					<div className="mb-4">
						<label htmlFor={ids.password} className={`block text-2 font-semibold mb-1 ${text}`}>
							{t("passwordLabel")}
						</label>
						<input
							id={ids.password}
							type="password"
							name="password"
							autoComplete={createAccount ? "new-password" : "current-password"}
							minLength={MIN_PASSWORD}
							required
							value={password}
							onChange={(e) => setPassword(e.target.value)}
							className={input}
						/>
						{createAccount ? (
							<p className={`mt-1 text-1 ${muted}`}>{t("passwordHint", { min: MIN_PASSWORD })}</p>
						) : null}
					</div>
					{createAccount ? updatesBox : null}
					<button type="submit" disabled={busy} className={primary}>
						{busy ? t("pleaseWait") : createAccount ? t("createAccount") : t("signIn")}
					</button>
					<p className={`mt-4 text-2 text-center ${muted}`}>
						{createAccount ? t("havePassword") : t("noPasswordYet")}{" "}
						<button
							type="button"
							onClick={() => {
								setError(null);
								setCreateAccount((v) => !v);
							}}
							className={link}
						>
							{createAccount ? t("signIn") : t("createAccount")}
						</button>
					</p>
					<p className={`mt-2 text-2 text-center ${muted}`}>
						<button
							type="button"
							onClick={() => {
								setError(null);
								setStage("email");
							}}
							className={link}
						>
							{t("emailCodeInstead")}
						</button>
					</p>
				</form>
			) : null}

			<DesktopSiteChooser />
		</div>
	);
}
