"use client";

import Link from "@/src/web/link";
import { useTranslations } from "use-intl";
import { type ReactNode, useState, useTransition } from "react";
import type { SetupCheck } from "@/lib/settings/checks";
import type { SetupProviderView, SetupSettingView, SetupView } from "@/lib/settings/setup";
import { saveSetupSettingAction, testSetupProviderAction } from "./setup-actions";

type SetupT = ReturnType<typeof useTranslations<"setup">>;

/**
 * A sentence the server sent as a code, in the reader's language: setup.checks
 * or setup.errors. An unknown code, or none, shows the server's English.
 */
function codedText(t: SetupT, english: string, code?: string, values?: Record<string, string | number>): string {
	if (code) {
		for (const key of [`checks.${code}`, `errors.${code}`]) {
			if (t.has(key as never)) return t(key as never, values as never);
		}
	}
	return english;
}

/** Display text kept in English in the manifests (for tools and docs), translated by id here. */
function lookup(t: SetupT, key: string, english: string): string {
	return t.has(key as never) ? t(key as never) : english;
}

function SourceBadge({ setting }: { setting: SetupSettingView }) {
	const t = useTranslations("setup");
	const [text, tone] =
		setting.source === "environment"
			? [t("source.environment"), "text-green-11 border-green-a6"]
			: setting.source === "stored"
				? [t("source.stored"), "text-green-11 border-green-a6"]
				: setting.required
					? [t("source.missing"), "text-red-11 border-red-a6"]
					: [t("source.notSet"), "text-gray-10 border-gray-a5"];
	return <span className={`text-1 px-2 py-0.5 rounded-full border whitespace-nowrap ${tone}`}>{text}</span>;
}

function SettingRow({
	setting,
	busy,
	onSave,
}: {
	setting: SetupSettingView;
	busy: boolean;
	onSave: (name: string, value: string) => void;
}) {
	const t = useTranslations("setup");
	const [draft, setDraft] = useState("");
	const inputId = `setup-${setting.name}`;
	// An environment variable wins, so a value typed here would not be used.
	const canEdit = setting.editable && setting.source !== "environment";

	return (
		<li className="flex flex-col gap-1.5 py-3 border-t border-gray-a3 first:border-t-0">
			<div className="flex flex-wrap items-center gap-2">
				<label htmlFor={canEdit ? inputId : undefined} className="text-2 font-mono text-gray-12 break-all">
					{setting.name}
				</label>
				<SourceBadge setting={setting} />
				{setting.required ? null : <span className="text-1 text-gray-10">{t("optional")}</span>}
			</div>
			{setting.about ? <p className="text-2 text-gray-10">{lookup(t, `settings.${setting.name}`, setting.about)}</p> : null}
			{setting.value ? <p className="text-2 text-gray-11 font-mono break-all">{setting.value}</p> : null}
			{setting.storedIgnored ? (
				<p className="text-2 text-amber-11">{t("storedIgnored")}</p>
			) : null}
			{canEdit ? (
				<form
					className="flex flex-wrap items-center gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						if (!draft.trim()) return;
						onSave(setting.name, draft);
						setDraft("");
					}}
				>
					<input
						id={inputId}
						type={setting.secret ? "password" : "text"}
						autoComplete="off"
						spellCheck={false}
						value={draft}
						onChange={(event) => setDraft(event.target.value)}
						placeholder={setting.source === "stored" ? t("placeholderReplace") : t("placeholder")}
						className="flex-1 min-w-[14rem] text-2 px-3 py-1.5 rounded-md border border-gray-a5 bg-gray-1 text-gray-12"
					/>
					<button
						type="submit"
						disabled={busy || !draft.trim()}
						className="text-2 px-3 py-1.5 rounded-md bg-gray-12 text-gray-1 disabled:opacity-50"
					>
						{t("save")}
					</button>
					{setting.source === "stored" ? (
						<button
							type="button"
							disabled={busy}
							onClick={() => onSave(setting.name, "")}
							className="text-2 px-3 py-1.5 rounded-md border border-gray-a5 text-gray-12 disabled:opacity-50"
						>
							{t("remove")}
						</button>
					) : null}
				</form>
			) : null}
		</li>
	);
}

function ProviderCard({
	provider,
	busy,
	onSave,
}: {
	provider: SetupProviderView;
	busy: boolean;
	onSave: (name: string, value: string) => void;
}) {
	const t = useTranslations("setup");
	const [check, setCheck] = useState<SetupCheck | null>(null);
	const [testing, startTest] = useTransition();
	const [copied, setCopied] = useState<string | null>(null);

	return (
		<section className="border border-gray-a4 rounded-lg p-4 bg-gray-a2" aria-labelledby={`setup-provider-${provider.id}`} data-tutorial={`setup-${provider.kind}`}>
			<div className="flex flex-wrap items-center gap-2 mb-1">
				<h3 id={`setup-provider-${provider.id}`} className="text-4 font-semibold text-gray-12">
					{provider.label}
				</h3>
				<span className="text-1 px-2 py-0.5 rounded-full border border-gray-a5 text-gray-10">
					{lookup(t, `kind.${provider.kind}`, provider.kind)}
				</span>
				<span
					className={`text-1 px-2 py-0.5 rounded-full border ${
						provider.ready ? "text-green-11 border-green-a6" : "text-gray-10 border-gray-a5"
					}`}
				>
					{provider.ready ? t("ready") : t("notReady")}
				</span>
			</div>
			<p className="text-2 text-gray-10 mb-2">{lookup(t, `providers.${provider.id}`, provider.summary)}</p>
			{provider.environmentOnly ? (
				<p className="text-2 text-gray-11 mb-2">{t("environmentOnly")}</p>
			) : null}

			<ul className="flex flex-col">
				{provider.settings.map((setting) => (
					<SettingRow key={setting.name} setting={setting} busy={busy} onSave={onSave} />
				))}
			</ul>

			{provider.webhooks.length > 0 ? (
				<div className="mt-3 pt-3 border-t border-gray-a3">
					<h4 className="text-2 font-semibold text-gray-12 mb-1">{t("webhookHeading", { provider: provider.label })}</h4>
					<ul className="flex flex-col gap-2">
						{provider.webhooks.map((hook) => (
							<li key={hook.url} className="flex flex-col gap-1">
								<div className="flex flex-wrap items-center gap-2">
									<code className="text-2 text-gray-12 break-all">{hook.url}</code>
									<button
										type="button"
										onClick={() => {
											void navigator.clipboard?.writeText(hook.url).then(() => setCopied(hook.url));
										}}
										className="text-1 px-2 py-0.5 rounded-md border border-gray-a5 text-gray-12"
									>
										{copied === hook.url ? t("copied") : t("copy")}
									</button>
								</div>
								<p className="text-1 text-gray-10">
									{t("checkedBy", { method: lookup(t, `webhooks.${provider.id}`, hook.verifiedBy) })}
								</p>
							</li>
						))}
					</ul>
				</div>
			) : null}

			<div className="mt-3 pt-3 border-t border-gray-a3 flex flex-wrap items-center gap-3">
				<button
					type="button"
					disabled={testing || !provider.ready}
					onClick={() =>
						startTest(async () => {
							setCheck(null);
							setCheck(await testSetupProviderAction(provider.id));
						})
					}
					className="text-2 px-3 py-1.5 rounded-md border border-gray-a5 text-gray-12 disabled:opacity-50"
				>
					{testing ? t("testing") : t("test")}
				</button>
				<p role="status" className={`text-2 ${check ? (check.ok ? "text-green-11" : "text-red-11") : "text-gray-10"}`}>
					{check ? codedText(t, check.detail, check.code, check.values) : provider.ready ? "" : t("testNeedsSettings")}
				</p>
			</div>
		</section>
	);
}

/** The owner's setup page: providers, their settings, webhooks and tests. */
export function SetupClient({ initial }: { initial: SetupView }) {
	const t = useTranslations("setup");
	const code = (chunks: ReactNode) => <code>{chunks}</code>;
	const b = (chunks: ReactNode) => <strong className="font-semibold">{chunks}</strong>;
	const [view, setView] = useState(initial);
	const [error, setError] = useState<string | null>(null);
	const [saving, startSave] = useTransition();

	const onSave = (name: string, value: string) =>
		startSave(async () => {
			setError(null);
			const result = await saveSetupSettingAction(name, value);
			if (result.ok) setView(result.view);
			else setError(codedText(t, result.error, result.code, result.values));
		});

	return (
		<div className="flex flex-col gap-6 p-6 max-w-3xl">
			<div>
				<h2 className="text-6 font-bold text-gray-12">{t("title")}</h2>
				<p className="text-3 text-gray-11 mt-1">{t("intro")}</p>
			</div>

			<section className="border border-gray-a4 rounded-lg p-4 bg-gray-a2" data-tutorial="setup-storage">
				<h3 className="text-4 font-semibold text-gray-12 mb-1">
					{view.mode === "database" ? t("storage.headingDatabase") : t("storage.headingEnvironment")}
				</h3>
				<p className="text-2 text-gray-10">
					{view.mode === "database" ? t.rich("storage.database", { code }) : t.rich("storage.environment", { code, b })}
				</p>
			</section>

			{error ? (
				<p role="alert" className="text-2 text-red-11">
					{error}
				</p>
			) : null}

			{view.providers.map((provider) => (
				<ProviderCard key={provider.id} provider={provider} busy={saving} onSave={onSave} />
			))}

			<section className="border border-gray-a4 rounded-lg p-4 bg-gray-a2" data-tutorial="setup-email">
				<h3 className="text-4 font-semibold text-gray-12 mb-1">{t("coreHeading")}</h3>
				<ul className="flex flex-col">
					{view.core.map((setting) => (
						<SettingRow key={setting.name} setting={setting} busy={saving} onSave={onSave} />
					))}
				</ul>
			</section>

			<Link href="/app/settings" className="text-3 underline text-gray-12">
				{t("back")}
			</Link>
		</div>
	);
}
