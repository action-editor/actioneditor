"use client";

import { type ReactNode, useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import { DEVELOPER_EMAIL, DEVELOPER_NAME, DeveloperLinks } from "@/components/developed-by";
import { LanguageSelect } from "@/components/language-select";
import { useThemeStore } from "@/packages/actioneditor-editor/stores/theme-store";
import { type AiStudioProject, aiStudioProjectUrl, newSetupToken, parseAiStudioProjectUrl } from "@/lib/setup/ai-studio-link";
import type { KeyState, SetupKeySection } from "@/lib/setup/keys";
import { InstallKeyField, InstallKeyGroupCopy, useInstallKeyVault } from "@/src/screens/install-key-vault";

/**
 * The install's setup steps, shared by /admin (src/routes/admin.tsx) and the
 * /setup address that leads there (docs/self-host-ai-studio.md):
 * - Setup token: made in the browser, stored by the owner as the project's
 *   SETUP_TOKEN secret (with a link to the project's Secrets page and a
 *   drawing of it), then checked.
 * - Keys: every secret the install can be given, what it is for and where
 *   to get it (lib/setup/keys.ts), each marked added or missing (names only).
 * - Database: runs supabase/schema.sql into the project's Cloud through
 *   /api/setup/database, then the updates a newer version brings
 *   (lib/setup/upgrades.ts).
 * - Editor files: copies the editor's heavy files into the project's Cloud
 *   storage through /api/setup/assets; only missing or changed files.
 *
 * Text in the app's languages (lib/i18n/messages/<locale>/installSetup.json);
 * colours are the app's Radix scales, so it follows light and dark mode.
 */

export const FOCUS = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-9";
export const PRIMARY = `rounded-md bg-gray-12 px-4 py-2 text-2 font-medium text-gray-1 hover:opacity-90 disabled:opacity-50 ${FOCUS}`;
export const SECONDARY = `rounded-md border border-gray-a5 px-3 py-1.5 text-2 text-gray-12 hover:bg-gray-a3 disabled:opacity-50 ${FOCUS}`;
export const LINK = `text-accent-11 underline underline-offset-2 hover:text-accent-12 ${FOCUS}`;
export const CARD = "rounded-lg border border-gray-a4 bg-gray-a2 p-4";
export const INPUT = `w-full rounded-md border border-gray-a5 bg-gray-1 px-3 py-1.5 text-3 text-gray-12 ${FOCUS}`;
export const MUTED = "text-2 text-gray-11";
export const CODE = "rounded bg-gray-a3 px-1 font-mono text-gray-12";

type DbState = {
	state: "ready" | "needs-function" | "done";
	batches: number;
	done: number;
	setupFunctionSql: string;
	note?: string;
	upgrades?: Upgrades;
};

type Upgrades = { pending: { version: string; name: string }[]; needsFunction: boolean };

/**
 * How the steps reach the setup routes: the setup token typed on /setup, or, on /admin, the admin
 * cookie the browser sends by itself (lib/admin/session.ts).
 */
export type SetupAuth = { token: string; admin?: boolean };

const ready = (auth: SetupAuth) => Boolean(auth.admin || auth.token);

async function setupCall(auth: SetupAuth, path: string, method: "GET" | "POST", body?: unknown) {
	const resp = await fetch(path, {
		method,
		credentials: "same-origin",
		headers: { ...(auth.token ? { "x-setup-token": auth.token } : {}), ...(body ? { "content-type": "application/json" } : {}) },
		body: body ? JSON.stringify(body) : undefined,
	});
	const data = await resp.json().catch(() => ({ error: `HTTP ${resp.status}` }));
	if (!resp.ok && !data.results) throw new Error(data.error ?? `HTTP ${resp.status}`);
	return data;
}

function ErrorText({ children }: { children: ReactNode }) {
	return (
		<p role="alert" className="mt-3 text-2 text-red-11">
			{children}
		</p>
	);
}

function Progress({ label, done, total }: { label: string; done: number; total: number }) {
	const t = useTranslations("installSetup.db");
	return (
		<div className="mt-3">
			<progress className="w-full accent-[var(--accent-9)]" aria-label={label} max={total} value={done} />
			<p className={`mt-1 ${MUTED}`}>{t("progress", { done, total })}</p>
		</div>
	);
}

export function DatabaseSection({ auth }: { auth: SetupAuth }) {
	const t = useTranslations("installSetup.db");
	const [db, setDb] = useState<DbState | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [copied, setCopied] = useState(false);

	async function check() {
		setError("");
		setBusy(true);
		try {
			setDb((await setupCall(auth, "/api/setup/database", "GET")) as DbState);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
		setBusy(false);
	}

	async function run() {
		if (!db) return;
		setError("");
		setBusy(true);
		try {
			for (let n = db.done; n < db.batches; n++) {
				const r = (await setupCall(auth, "/api/setup/database", "POST", { batch: n })) as { done: number };
				setDb((d) => (d ? { ...d, done: r.done } : d));
			}
			setDb((await setupCall(auth, "/api/setup/database", "GET")) as DbState);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
		setBusy(false);
	}

	async function update() {
		setError("");
		setBusy(true);
		try {
			let pending = db?.upgrades?.pending ?? [];
			while (pending[0]) {
				const r = (await setupCall(auth, "/api/setup/database", "POST", { upgrade: pending[0].version })) as { upgrades: Upgrades };
				pending = r.upgrades.pending;
				setDb((d) => (d ? { ...d, upgrades: r.upgrades } : d));
			}
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
		setBusy(false);
	}

	const due = db?.state === "done" ? (db.upgrades?.pending ?? []) : [];
	const functionSql = db && (db.state === "needs-function" || (due.length > 0 && db.upgrades?.needsFunction)) ? db.setupFunctionSql : null;

	return (
		<section className={`mt-6 ${CARD}`} aria-labelledby="setup-db-title" aria-live="polite">
			<h2 id="setup-db-title" className="text-4 font-semibold text-gray-12">
				{t("title")}
			</h2>
			<p className={`mt-1 ${MUTED}`}>{t("hint")}</p>
			<button type="button" className={`mt-3 ${SECONDARY}`} disabled={!ready(auth) || busy} onClick={check}>
				{t("check")}
			</button>
			{error && <ErrorText>{error}</ErrorText>}
			{db?.state === "done" && (
				<div className="mt-3 text-3 text-gray-12">
					<p>{db.note ? t("alreadyThere") : t("done")}</p>
					{due.length === 0 ? (
						<p className={`mt-1 ${MUTED}`}>{t("upToDate")}</p>
					) : (
						<>
							<p className="mt-2">{t("updatesDue", { count: due.length })}</p>
							<ul className="mt-1 list-disc pl-5 text-2">
								{due.map((u) => (
									<li key={u.version}>
										<code className={CODE}>{u.version}</code> {u.name.replace(/_/g, " ")}
									</li>
								))}
							</ul>
							{!db.upgrades?.needsFunction && (
								<button type="button" className={`mt-3 ${PRIMARY}`} disabled={busy} onClick={update}>
									{busy ? t("updating") : t("update")}
								</button>
							)}
							<p className={`mt-2 ${MUTED}`}>{t("updateHint")}</p>
						</>
					)}
				</div>
			)}
			{functionSql && (
				<div className="mt-3 text-3 text-gray-12">
					<p>{t.rich("functionIntro", { q: (c) => <q className="italic">{c}</q> })}</p>
					<pre className="mt-2 max-h-48 overflow-auto rounded-md border border-gray-a4 bg-gray-1 p-3 text-1 text-gray-12">
						{functionSql}
					</pre>
					<button
						type="button"
						className={`mt-2 ${SECONDARY}`}
						onClick={() => {
							void navigator.clipboard.writeText(functionSql).then(() => setCopied(true));
						}}
					>
						{copied ? t("copiedSql") : t("copySql")}
					</button>
					<p className={`mt-2 ${MUTED}`}>{t("functionHint")}</p>
				</div>
			)}
			{db?.state === "ready" &&
				(busy ? (
					<Progress label={t("progressLabel")} done={db.done} total={db.batches} />
				) : (
					<button type="button" className={`mt-3 ${PRIMARY}`} onClick={run}>
						{db.done > 0 ? t("continue") : t("setUp")}
					</button>
				))}
		</section>
	);
}

type Plan = { total: number; pending: string[]; pendingBytes: number; source: string; destination: string; batch: number };

/**
 * A drawing of AI Studio's More → Cloud → Secrets page with the Add secret
 * form filled in: where to click, without anyone's real secrets. It shows AI
 * Studio's own light page, so its colours are fixed; the labels are AI
 * Studio's (Dec 2026).
 */
function SecretsPicture() {
	const t = useTranslations("installSetup.picture");
	const nav = ["Analytics", "Cloud", "Overview", "Database", "Users", "Storage", "Secrets", "Payments", "Git"];
	const sub = new Set(["Overview", "Database", "Users", "Storage", "Secrets"]);
	const ring = "ring-2 ring-offset-1 ring-amber-400";
	return (
		<figure className="mt-3">
			<div
				role="img"
				aria-label={t("label")}
				className="overflow-hidden rounded-lg border border-gray-a5 bg-white text-[11px] text-neutral-700 shadow-sm"
			>
				<div aria-hidden="true">
					<div className="flex items-center justify-between border-b border-neutral-200 px-3 py-1.5">
						<span className={`rounded border border-violet-300 px-1.5 py-0.5 text-violet-700 ${ring}`}>◎ More</span>
						<span className="text-neutral-500">More</span>
						<span className="text-neutral-400">✕</span>
					</div>
					<div className="flex">
						<ul className="w-28 shrink-0 space-y-0.5 border-r border-neutral-100 p-2">
							{nav.map((n) => (
								<li
									key={n}
									className={`rounded px-1.5 py-0.5 ${sub.has(n) ? "ml-3" : ""} ${n === "Secrets" ? `bg-neutral-100 font-medium ${ring}` : ""}`}
								>
									{n}
								</li>
							))}
						</ul>
						<div className="flex-1 p-3">
							<div className="flex items-start justify-between gap-2">
								<div>
									<p className="text-[13px] font-semibold text-neutral-900">Secrets</p>
									<p className="text-neutral-500">API keys and tokens your server code can read.</p>
								</div>
								<span className={`whitespace-nowrap rounded-md bg-violet-600 px-2 py-1 font-medium text-white ${ring}`}>+ Add secret</span>
							</div>
							<div className="mt-3 rounded-md border border-neutral-200 p-2.5">
								<p className="font-medium text-neutral-900">Add new secret</p>
								<div className="mt-1.5 flex gap-1.5">
									<span className={`flex-1 rounded border border-neutral-300 bg-neutral-50 px-1.5 py-1 font-mono text-neutral-900 ${ring}`}>
										SETUP_TOKEN
									</span>
									<span className={`flex-1 rounded border border-neutral-300 bg-neutral-50 px-1.5 py-1 text-neutral-400 ${ring}`}>
										{t("valuePlaceholder")}
									</span>
								</div>
								<div className="mt-2 flex justify-end gap-1.5">
									<span className="rounded px-1.5 py-0.5 text-neutral-600">Cancel</span>
									<span className={`rounded-md bg-violet-600 px-2 py-0.5 font-medium text-white ${ring}`}>Save</span>
								</div>
							</div>
						</div>
					</div>
				</div>
			</div>
			<figcaption className="mt-1 text-1 text-gray-11">{t("caption")}</figcaption>
		</figure>
	);
}

/** Where this browser keeps the owner's AI Studio project (location + project), to link to its secrets. */
const PROJECT_KEY = "ae-setup-ai-studio-project";
/** A token made on this page and not yet confirmed, so a reload before saving it does not lose it. */
const DRAFT_KEY = "ae-setup-token-draft";
/** The build's own project id: AI Studio writes VITE_PROJECT_ID into each project's .env. */
const BUILD_PROJECT = (import.meta.env.VITE_PROJECT_ID as string | undefined) || null;

type TokenStatus = "unknown" | "missing" | "set";
type TokenCheck = "idle" | "checking" | "works" | "wrong" | "refused";

/**
 * What the site says to a token. Without the right one it answers the same
 * whether or not a SETUP_TOKEN is set (lib/setup/setup-token.ts), so the page
 * cannot ask "is there one?" and does not try.
 */
async function tokenStatus(token: string): Promise<{ status: number; code?: string; error?: string }> {
	const resp = await fetch("/api/setup/database", { headers: { "x-setup-token": token } });
	const data = (await resp.json().catch(() => ({}))) as { code?: string; error?: string };
	return { status: resp.status, code: data.code, error: data.error };
}

export function TokenSection({
	token,
	setToken,
	onConfirmed,
}: { token: string; setToken: (t: string) => void; onConfirmed?: (token: string) => void }) {
	const t = useTranslations("installSetup.token");
	const [secret, setSecret] = useState<TokenStatus>("unknown");
	const [open, setOpen] = useState(false);
	const [made, setMade] = useState("");
	const [project, setProject] = useState<AiStudioProject | null>(null);
	const [address, setAddress] = useState("");
	const [copied, setCopied] = useState<"" | "token" | "name">("");
	const [check, setCheck] = useState<TokenCheck>("idle");
	const [refusal, setRefusal] = useState("");

	useEffect(() => {
		try {
			const saved = JSON.parse(localStorage.getItem(PROJECT_KEY) ?? "null") as AiStudioProject | null;
			if (saved && (!BUILD_PROJECT || saved.project === BUILD_PROJECT)) setProject(saved);
			const draft = sessionStorage.getItem(DRAFT_KEY);
			if (draft) {
				setMade(draft);
				setToken(draft);
				setOpen(true);
			}
		} catch {}
	}, [setToken]);

	function generate() {
		const fresh = newSetupToken();
		setMade(fresh);
		setToken(fresh);
		setCheck("idle");
		setCopied("");
		try {
			sessionStorage.setItem(DRAFT_KEY, fresh);
		} catch {}
	}

	function copyText(text: string, what: "token" | "name") {
		void navigator.clipboard.writeText(text).then(() => setCopied(what));
	}

	function rememberProject(text: string) {
		setAddress(text);
		const p = parseAiStudioProjectUrl(text);
		if (!p || (BUILD_PROJECT && p.project !== BUILD_PROJECT)) return;
		setProject(p);
		try {
			localStorage.setItem(PROJECT_KEY, JSON.stringify(p));
		} catch {}
	}

	function forgetProject() {
		setProject(null);
		setAddress("");
		try {
			localStorage.removeItem(PROJECT_KEY);
		} catch {}
	}

	async function confirm() {
		setCheck("checking");
		const { status, error } = await tokenStatus(token || made);
		if (status === 401) setCheck("wrong");
		else if (status === 429 || status === 503) {
			// Too many wrong tokens, or a SETUP_TOKEN too short to count: the site says which.
			setRefusal(error ?? `HTTP ${status}`);
			setCheck("refused");
		} else {
			setCheck("works");
			setSecret("set");
			onConfirmed?.(token || made);
			try {
				sessionStorage.removeItem(DRAFT_KEY);
			} catch {}
		}
	}

	const pasted = address ? parseAiStudioProjectUrl(address) : null;
	const otherProject = pasted && BUILD_PROJECT && pasted.project !== BUILD_PROJECT;

	return (
		<section className="mt-6" aria-labelledby="setup-token-label">
			{!open && (
				<button type="button" className={`mb-4 ${SECONDARY}`} aria-expanded={false} onClick={() => setOpen(true)}>
					{secret === "set" ? t("lost") : t("firstInstall")}
				</button>
			)}
			<label id="setup-token-label" className="block text-2 font-medium text-gray-12" htmlFor="setup-token">
				{t("label")}
			</label>
			<input
				id="setup-token"
				type="password"
				autoComplete="off"
				spellCheck={false}
				className={`mt-2 ${INPUT}`}
				value={token}
				onChange={(e) => setToken(e.target.value)}
			/>
			{secret === "missing" && !made && <p className="mt-2 text-2 text-amber-11">{t("missing")}</p>}
			{/* The panel opens below the field; its button sits above it, so a new owner sees it first. */}
			{!open ? null : (
				<div className={`mt-3 text-3 text-gray-12 ${CARD}`} aria-live="polite">
					<h2 className="text-4 font-semibold">{t("panelTitle")}</h2>
					<ol className="mt-2 list-decimal space-y-5 pl-5 marker:text-gray-11">
						<li>
							<p>{made ? t("yours") : t("step1")}</p>
							{made ? (
								<>
									<input
										readOnly
										aria-label={t("newTokenLabel")}
										className={`mt-1 font-mono text-1 ${INPUT}`}
										value={made}
										onFocus={(e) => e.currentTarget.select()}
									/>
									<div className="mt-2 flex flex-wrap gap-2">
										<button type="button" className={SECONDARY} onClick={() => copyText(made, "token")}>
											{copied === "token" ? t("copied") : t("copy")}
										</button>
										<button type="button" className={SECONDARY} onClick={generate}>
											{t("regenerate")}
										</button>
									</div>
									<p className="mt-2 text-2 font-medium text-amber-11">{t("saveWarning")}</p>
								</>
							) : (
								<button type="button" className={`mt-2 ${PRIMARY}`} onClick={generate}>
									{t("generate")}
								</button>
							)}
						</li>
						<li>
							<p className="font-medium">{t("step2")}</p>
							{project ? (
								<p className="mt-1 flex flex-wrap items-baseline gap-x-3">
									<a className={`font-medium ${LINK}`} href={aiStudioProjectUrl(project)} target="_blank" rel="noreferrer">
										{t("openSecrets")}
									</a>
									<button type="button" className={`text-1 text-gray-11 underline underline-offset-2 hover:text-gray-12 ${FOCUS}`} onClick={forgetProject}>
										{t("wrongProject")}
									</button>
								</p>
							) : (
								<p className="mt-1">{t("menuPath")}</p>
							)}
							<p className="mt-1">
								{t.rich("addSecret", {
									b: (c) => <strong>{c}</strong>,
									name: (c) => (
										<>
											<code className={CODE}>{c}</code>{" "}
											<button
												type="button"
												className={`text-2 ${LINK}`}
												aria-label={t("copyNameLabel")}
												onClick={() => copyText("SETUP_TOKEN", "name")}
											>
												{copied === "name" ? t("copiedName") : t("copyName")}
											</button>
										</>
									),
								})}
								{secret === "set" ? ` ${t("alreadyThere")}` : ""}
							</p>
							<SecretsPicture />
							{!project && (
								<details className="mt-3">
									<summary className={`cursor-pointer text-2 text-gray-11 ${FOCUS}`}>{t("directLink")}</summary>
									<label className={`mt-2 block ${MUTED}`} htmlFor="ai-studio-address">
										{t("pasteAddress")}
									</label>
									<input
										id="ai-studio-address"
										className={`mt-1 text-1 ${INPUT}`}
										placeholder="https://app.gohighlevel.com/v2/location/…/vibe/projects/…"
										value={address}
										aria-invalid={Boolean(address && (!pasted || otherProject))}
										onChange={(e) => rememberProject(e.target.value)}
									/>
									{address && !pasted && <p className="mt-1 text-2 text-red-11">{t("notAddress")}</p>}
									{otherProject && <p className="mt-1 text-2 text-amber-11">{t("otherProject", { project: BUILD_PROJECT ?? "" })}</p>}
								</details>
							)}
						</li>
						<li>
							<p>{t("step3")}</p>
							<button type="button" className={`mt-2 ${SECONDARY}`} disabled={!(token || made) || check === "checking"} onClick={confirm}>
								{check === "checking" ? t("checking") : t("check")}
							</button>
							{check === "works" && <p className="mt-2 text-2 text-green-11">{t("works")}</p>}
							{check === "wrong" && (
								<ErrorText>
									{t("notSeen")} {t("wrong")}
								</ErrorText>
							)}
							{check === "refused" && <ErrorText>{refusal}</ErrorText>}
						</li>
					</ol>
				</div>
			)}
		</section>
	);
}

const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`;

/**
 * One copy step: the editor's heavy files (/api/setup/assets, bucket `assets`) by default, or,
 * with kind "models", the model files the browser loads (/api/setup/models, bucket `models`).
 */
export function FilesSection({ auth, kind = "files" }: { auth: SetupAuth; kind?: "files" | "models" }) {
	const t = useTranslations(kind === "models" ? "installSetup.modelFiles" : "installSetup.files");
	const endpoint = kind === "models" ? "/api/setup/models" : "/api/setup/assets";
	const titleId = `setup-${kind}-title`;
	const [plan, setPlan] = useState<Plan | null>(null);
	const [state, setState] = useState<"idle" | "checking" | "copying" | "done">("idle");
	const [copied, setCopied] = useState(0);
	const [failures, setFailures] = useState<string[]>([]);
	const [error, setError] = useState("");

	const call = (method: "GET" | "POST", body?: unknown) => setupCall(auth, endpoint, method, body);

	async function check() {
		setError("");
		setState("checking");
		try {
			setPlan((await call("GET")) as Plan);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
		setState("idle");
	}

	async function copy() {
		if (!plan) return;
		setError("");
		setFailures([]);
		setCopied(0);
		setState("copying");
		const failed: string[] = [];
		try {
			for (let i = 0; i < plan.pending.length; i += plan.batch) {
				const data = (await call("POST", { paths: plan.pending.slice(i, i + plan.batch) })) as {
					results: Array<{ path: string; error?: string }>;
				};
				for (const r of data.results) if (r.error) failed.push(`${r.path}: ${r.error}`);
				setCopied(Math.min(i + plan.batch, plan.pending.length));
				setFailures([...failed]);
			}
			setPlan((await call("GET")) as Plan);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
		setState("done");
	}

	const busy = state === "checking" || state === "copying";
	return (
		<section className={`mt-6 ${CARD}`} aria-labelledby={titleId} aria-live="polite">
			<h2 id={titleId} className="text-4 font-semibold text-gray-12">
				{t("title")}
			</h2>
			<p className={`mt-1 ${MUTED}`}>{t("hint")}</p>
			<button type="button" className={`mt-3 ${SECONDARY}`} disabled={!ready(auth) || busy} onClick={check}>
				{t("check")}
			</button>
			{error && <ErrorText>{error}</ErrorText>}
			{plan && (
				<div className="mt-4 border-t border-gray-a3 pt-3 text-3 text-gray-12">
					<p>
						{plan.pending.length === 0
							? t("allInPlace", { total: plan.total })
							: t("toCopy", { count: plan.pending.length, total: plan.total, size: mb(plan.pendingBytes) })}
					</p>
					<p className={`mt-1 break-all ${MUTED}`}>{t("from", { url: plan.source })}</p>
					<p className={`break-all ${MUTED}`}>{t("to", { url: plan.destination })}</p>
					{plan.pending.length > 0 && state !== "copying" && (
						<button type="button" className={`mt-3 ${PRIMARY}`} disabled={busy} onClick={copy}>
							{t("copy")}
						</button>
					)}
					{state === "copying" && <Progress label={t("progressLabel")} done={copied} total={plan.pending.length} />}
					{failures.length > 0 && (
						<ul role="alert" className="mt-3 list-disc pl-5 text-2 text-red-11">
							{failures.map((f) => (
								<li key={f}>{f}</li>
							))}
						</ul>
					)}
				</div>
			)}
		</section>
	);
}

const STATE_STYLE: Record<KeyState, string> = {
	set: "bg-green-a3 text-green-11",
	default: "bg-gray-a3 text-gray-11",
	missing: "bg-amber-a3 text-amber-11",
};

/**
 * Every key the install can be given (lib/setup/keys.ts), grouped, with where to get it. With
 * the confirmed token, each shows whether it is added; "Only what's missing" hides the rest.
 * With the browser vault unlocked, each key gets a field and each group a Copy button that
 * writes the group's JSON (src/screens/install-key-vault.tsx): values stay in this browser.
 * The keys' own descriptions are in English, like the rest of the operator's surface.
 */
export function KeysSection({ auth }: { auth: SetupAuth }) {
	const t = useTranslations("installSetup.keys");
	const [sections, setSections] = useState<SetupKeySection[]>([]);
	const [states, setStates] = useState<Record<string, KeyState> | null>(null);
	const [missingOnly, setMissingOnly] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const vault = useInstallKeyVault();
	const filling = vault.status === "open";

	async function load(withToken: boolean) {
		setError("");
		setBusy(true);
		try {
			const resp = await fetch("/api/setup/keys", {
				credentials: "same-origin",
				headers: withToken && auth.token ? { "x-setup-token": auth.token } : {},
			});
			const data = (await resp.json().catch(() => ({}))) as { sections?: SetupKeySection[]; states?: Record<string, KeyState>; error?: string };
			if (!resp.ok) throw new Error(data.error ?? `HTTP ${resp.status}`);
			setSections(data.sections ?? []);
			if (data.states) setStates(data.states);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
		setBusy(false);
	}

	// biome-ignore lint/correctness/useExhaustiveDependencies: load once, and again when a token is confirmed
	useEffect(() => {
		void load(ready(auth));
	}, [auth.token, auth.admin]);

	const required = sections.flatMap((s) => s.keys).filter((k) => k.need === "required");
	const requiredMissing = states ? required.filter((k) => states[k.name] === "missing").length : null;

	return (
		<section className={`mt-6 ${CARD}`} aria-labelledby="setup-keys-title" aria-live="polite">
			<h2 id="setup-keys-title" className="text-4 font-semibold text-gray-12">
				{t("title")}
			</h2>
			<p className={`mt-1 ${MUTED}`}>{t("hint")}</p>
			<div className="mt-3 flex flex-wrap items-center gap-3">
				<button type="button" className={SECONDARY} disabled={!ready(auth) || busy} onClick={() => load(true)}>
					{t("check")}
				</button>
				{states && (
					<label className="flex items-center gap-2 text-2 text-gray-12">
						<input type="checkbox" checked={missingOnly} onChange={(e) => setMissingOnly(e.target.checked)} />
						{t("missingOnly")}
					</label>
				)}
			</div>
			{!ready(auth) && <p className={`mt-2 ${MUTED}`}>{t("needsToken")}</p>}
			{requiredMissing !== null && (
				<p className={`mt-3 text-3 ${requiredMissing ? "text-amber-11" : "text-green-11"}`}>
					{requiredMissing ? t("requiredMissing", { count: requiredMissing }) : t("requiredDone")}
				</p>
			)}
			{error && <ErrorText>{error}</ErrorText>}
			<TestEmail auth={auth} />
			{vault.bar}
			<div className="mt-4 space-y-4">
				{sections.map((section) => {
					const keys = section.keys.filter((k) => !missingOnly || states?.[k.name] === "missing");
					if (!keys.length) return null;
					const added = states ? section.keys.filter((k) => states[k.name] !== "missing").length : null;
					return (
						<details key={section.id} className="rounded-md border border-gray-a3 p-3" open={section.id === "core"}>
							<summary className={`cursor-pointer text-3 font-medium text-gray-12 ${FOCUS}`}>
								{section.title}
								{added !== null && <span className={`ml-2 ${MUTED}`}>{t("added", { added, total: section.keys.length })}</span>}
							</summary>
							<p className={`mt-2 ${MUTED}`}>{section.summary}</p>
							{section.link && (
								<p className="mt-2 text-2">
									{t("whereToGet")}{" "}
									<a className={LINK} href={section.link.url} target="_blank" rel="noopener noreferrer">
										{section.link.label}
									</a>
								</p>
							)}
							{section.signup && (
								<p className="mt-1 text-2">
									<a className={LINK} href={section.signup.url} target="_blank" rel="noopener noreferrer">
										{section.signup.label}
									</a>
								</p>
							)}
							{section.steps && <p className="mt-1 text-2 text-gray-12">{section.steps}</p>}
							{section.group && (
								<p className={`mt-1 ${MUTED}`}>
									{t.rich("group", { group: section.group, code: (c) => <code className={CODE}>{c}</code> })}
								</p>
							)}
							<ul className="mt-3 space-y-2">
								{keys.map((k) => (
									<li key={k.name} className="text-2">
										<div className="flex flex-wrap items-center gap-2">
											<code className={CODE}>{k.name}</code>
											{states && <span className={`rounded px-1.5 py-0.5 text-1 ${STATE_STYLE[states[k.name] ?? "missing"]}`}>{t(`state.${states[k.name] ?? "missing"}`)}</span>}
											<span className="text-1 text-gray-10">{t(`need.${k.need}`)}</span>
										</div>
										{k.about && <p className={`mt-0.5 ${MUTED}`}>{k.about}</p>}
										{k.example && (
											<p className={`mt-0.5 ${MUTED}`}>
												{t("looksLike")} <code className={`${CODE} break-all`}>{k.example}</code>
											</p>
										)}
										{filling && <InstallKeyField name={k.name} secret={k.secret} vault={vault} />}
									</li>
								))}
							</ul>
							{filling && section.group && <InstallKeyGroupCopy group={section.group} keys={section.keys} vault={vault} />}
						</details>
					);
				})}
			</div>
		</section>
	);
}

type TestEmailResult = { ok: boolean; code: "badAddress" | "noFrom" | "noTransport" | "refused" | "sent"; from?: string; transport?: string; reason?: string };

/**
 * "Send a test email" (/api/setup/test-email, lib/email/test-email.ts): one email from
 * AUTH_EMAIL_FROM through the app's email provider, with the provider's reason when it refuses.
 */
function TestEmail({ auth }: { auth: SetupAuth }) {
	const t = useTranslations("installSetup.keys.testEmail");
	const [to, setTo] = useState("");
	const [busy, setBusy] = useState(false);
	const [result, setResult] = useState<TestEmailResult | null>(null);
	const [error, setError] = useState("");

	async function send() {
		setBusy(true);
		setError("");
		setResult(null);
		try {
			setResult((await setupCall(auth, "/api/setup/test-email", "POST", { to: to.trim() })) as TestEmailResult);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
		setBusy(false);
	}

	return (
		<div className="mt-4 rounded-md border border-gray-a4 p-3" data-test-email={result?.code ?? "idle"}>
			<h3 className="text-3 font-medium text-gray-12">{t("title")}</h3>
			<p className={`mt-1 ${MUTED}`}>{t("hint")}</p>
			<form
				className="mt-2 flex flex-wrap items-center gap-2"
				onSubmit={(e) => {
					e.preventDefault();
					void send();
				}}
			>
				<input
					className={`${INPUT} max-w-sm flex-1`}
					type="email"
					autoComplete="email"
					aria-label={t("to")}
					placeholder={t("to")}
					value={to}
					onChange={(e) => setTo(e.target.value)}
					required
				/>
				<button type="submit" className={PRIMARY} disabled={!ready(auth) || busy || !to.trim()}>
					{busy ? t("sending") : t("send")}
				</button>
			</form>
			{result && (
				<p className={`mt-2 text-2 ${result.ok ? "text-green-11" : "text-red-11"}`} role="status">
					{t(`result.${result.code}`, { to: to.trim(), from: result.from ?? "", transport: result.transport ?? "" })}
					{result.reason && <span className="block text-gray-12">{t("reason", { reason: result.reason })}</span>}
				</p>
			)}
			{error && <ErrorText>{error}</ErrorText>}
		</div>
	);
}

/** Light or dark, through the app's own theme store: the choice holds on every page of the app. */
export function ThemeButton() {
	const t = useTranslations("installSetup");
	const dark = useThemeStore((s) => s.mode === "dark");
	const toggle = useThemeStore((s) => s.toggleTheme);
	return (
		<button
			type="button"
			className={`flex h-8 w-8 items-center justify-center rounded-md border border-gray-a5 text-gray-12 hover:bg-gray-a3 ${FOCUS}`}
			aria-label={dark ? t("lightMode") : t("darkMode")}
			title={dark ? t("lightMode") : t("darkMode")}
			onClick={toggle}
		>
			<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
				{dark ? (
					<>
						<circle cx="12" cy="12" r="4" />
						<path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
					</>
				) : (
					<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
				)}
			</svg>
		</button>
	);
}

