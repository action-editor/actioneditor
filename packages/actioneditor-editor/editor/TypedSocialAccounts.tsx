"use client";

import { Button, Input } from "@actioneditor/ui";
import React, { useId, useImperativeHandle, useState } from "react";
import { useTranslations } from "use-intl";
import { MAX_TYPED_ACCOUNTS, PROFILE_PLATFORMS, readTypedAccount } from "@/lib/social/typed-accounts";

interface Row {
	key: number;
	text: string;
	platform: string;
}

export interface TypedSocialAccountsHandle {
	/** Saves what is typed. False when something needs the person first; true with nothing typed. */
	save(): Promise<boolean>;
}

const blank = (key: number): Row => ({ key, text: "", platform: "" });
const labelOf = (id: string) => PROFILE_PLATFORMS.find((p) => p.id === id)?.label ?? id;

/**
 * Adding social accounts by typing them, one field each: an address says its platform, a handle
 * gets a list to pick it from (lib/social/typed-accounts.ts). No posting service is needed, and
 * nothing can post to them until one is connected.
 */
export function TypedSocialAccounts({ onSaved, ref }: { onSaved?: () => void; ref?: React.Ref<TypedSocialAccountsHandle> }) {
	const t = useTranslations("socialAccounts.typed");
	const id = useId();
	const [rows, setRows] = useState<Row[]>([blank(0)]);
	const [checked, setChecked] = useState(false);
	const [saving, setSaving] = useState(false);
	const [failed, setFailed] = useState(false);
	const [saved, setSaved] = useState<string[]>([]);

	const change = (key: number, next: Partial<Row>) => {
		setSaved([]);
		setRows((all) => all.map((r) => (r.key === key ? { ...r, ...next } : r)));
	};

	const save = async (): Promise<boolean> => {
		const typed = rows.filter((r) => r.text.trim());
		setFailed(false);
		if (typed.length === 0) return true;
		if (typed.some((r) => !readTypedAccount(r.text, r.platform).ok)) {
			setChecked(true);
			return false;
		}
		setSaving(true);
		try {
			const res = await fetch("/api/social-connections/typed", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				credentials: "same-origin",
				body: JSON.stringify({ accounts: typed.map(({ text, platform }) => ({ text, platform })) }),
			});
			if (!res.ok) throw new Error(String(res.status));
			const { saved: kept } = (await res.json()) as { saved: Array<{ platform: string; handle: string }> };
			setSaved(kept.map((a) => `${a.handle} (${labelOf(a.platform)})`));
			setRows([blank(rows[rows.length - 1].key + 1)]);
			setChecked(false);
			onSaved?.();
			return true;
		} catch {
			setFailed(true);
			return false;
		} finally {
			setSaving(false);
		}
	};
	useImperativeHandle(ref, () => ({ save }));

	return (
		<form
			data-typed-accounts
			className="flex flex-col gap-3"
			onSubmit={(e) => {
				e.preventDefault();
				void save();
			}}
		>
			{rows.map((row, i) => {
				const read = row.text.trim() ? readTypedAccount(row.text, row.platform) : null;
				const field = `${id}-${row.key}`;
				// A handle, with or without its platform picked: only an address names its own.
				const pick = read !== null && (read.ok ? !readTypedAccount(row.text).ok : read.problem === "needs_platform");
				const problem = checked && read && !read.ok ? t(`problem.${read.problem}`) : null;
				return (
					<div key={row.key} className="flex flex-col gap-1">
						<label htmlFor={field} className="text-1 text-text-secondary">
							{t("label", { n: i + 1 })}
						</label>
						<div className="flex flex-wrap items-center gap-2">
							<Input
								id={field}
								className="min-w-0 flex-1 basis-48"
								value={row.text}
								disabled={saving}
								autoComplete="off"
								autoCapitalize="none"
								spellCheck={false}
								placeholder={t("placeholder")}
								aria-invalid={problem ? true : undefined}
								aria-describedby={problem ? `${field}-problem` : undefined}
								onChange={(e) => change(row.key, { text: e.target.value })}
							/>
							{pick ? (
								<select
									aria-label={t("platform", { n: i + 1 })}
									className="h-9 rounded-md border border-border bg-background px-2 text-2 text-text-primary"
									value={row.platform}
									disabled={saving}
									onChange={(e) => change(row.key, { platform: e.target.value })}
								>
									<option value="">{t("pickPlatform")}</option>
									{PROFILE_PLATFORMS.map((p) => (
										<option key={p.id} value={p.id}>
											{p.label}
										</option>
									))}
								</select>
							) : read?.ok ? (
								<span className="text-2 text-text-primary">{labelOf(read.platform)}</span>
							) : null}
						</div>
						{problem ? (
							<p id={`${field}-problem`} role="alert" className="text-1 text-red-11">
								{problem}
							</p>
						) : null}
					</div>
				);
			})}
			<div className="flex flex-wrap gap-2">
				<Button
					type="button"
					variant="ghost"
					size="sm"
					disabled={saving || rows.length >= MAX_TYPED_ACCOUNTS}
					onClick={() => setRows((all) => [...all, blank(all[all.length - 1].key + 1)])}
				>
					{t("another")}
				</Button>
				<Button type="submit" variant="outline" size="sm" disabled={saving || rows.every((r) => !r.text.trim())}>
					{saving ? t("saving") : t("save")}
				</Button>
			</div>
			{failed ? (
				<p role="alert" className="text-2 text-red-11">
					{t("failed")}
				</p>
			) : saved.length > 0 ? (
				<p role="status" className="text-2 text-text-primary">
					{t("saved", { list: saved.join(", ") })}
				</p>
			) : null}
		</form>
	);
}
