"use client";

/**
 * Where a plan page is (/plan/<name>), who opens it and who approves on it, for its own people
 * (lib/pages/plan-access.ts): another address, its link on or off, a password, whose approval counts, and
 * taking the page away. On the page itself and in its pipeline's Plan link box, in the editor's colours, as
 * plan-research.tsx is.
 */

import { Button, Input } from "@actioneditor/ui";
import { type FormEvent, useId, useState } from "react";
import { useTranslations } from "use-intl";
import { changePlan, type PlanChange, type PlanKept, planName, PlanRefused, removePlan } from "@/lib/pages/plan-browser";
import { APPROVERS, type Approvers } from "@/lib/pages/plan-items";
import { publicSiteOrigin } from "@/lib/site/public-site";

export function PlanLinkSettings({
	plan,
	on,
	hasPassword,
	approvers,
	owner,
	hasPipeline,
	onChanged,
	onRemoved,
}: {
	plan: string;
	on: boolean;
	hasPassword: boolean;
	approvers: Approvers;
	/** The viewer says who may approve. */
	owner: boolean;
	hasPipeline: boolean;
	onChanged: (change: PlanKept) => void;
	onRemoved: () => void;
}) {
	const t = useTranslations("publicPages.planClient.link");
	const id = useId();
	const [address, setAddress] = useState(plan);
	const [password, setPassword] = useState("");
	const [removing, setRemoving] = useState(false);
	const [state, setState] = useState<"idle" | "busy" | "saved" | "failed" | "name" | "taken">("idle");
	const busy = state === "busy";
	const wanted = planName(address);

	async function run(work: () => Promise<void>) {
		setState("busy");
		await work().then(
			() => setState("saved"),
			(err) => setState(err instanceof PlanRefused && (err.problem === "name" || err.problem === "taken") ? err.problem : "failed"),
		);
	}
	const send = (change: PlanChange) => run(async () => onChanged(await changePlan(plan, change)));
	const move = (e: FormEvent) => {
		e.preventDefault();
		setAddress(wanted);
		void send({ name: wanted });
	};
	const keepPassword = (e: FormEvent) => {
		e.preventDefault();
		if (password.trim()) void send({ password }).then(() => setPassword(""));
	};

	return (
		<div className="flex flex-col gap-3 text-2 text-text-primary" data-plan-link>
			<label className="flex items-start gap-2">
				<input type="checkbox" className="mt-1 accent-primary" checked={on} disabled={busy} onChange={(e) => void send({ on: e.target.checked })} />
				{t("on")}
			</label>
			{on ? null : <p className="text-text-secondary">{t("off")}</p>}
			<form onSubmit={move} className="flex flex-col gap-1">
				<label htmlFor={`${id}-address`}>{t("address")}</label>
				<div className="flex flex-wrap gap-2">
					<Input id={`${id}-address`} aria-describedby={`${id}-address-about`} type="text" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={80} className="min-w-0 flex-1 basis-40" value={address} disabled={busy} onChange={(e) => setAddress(e.target.value)} />
					<Button type="submit" size="sm" variant="outline" disabled={busy || wanted.length < 3 || wanted === plan}>
						{t("addressSave")}
					</Button>
				</div>
				<p id={`${id}-address-about`} className="text-1 text-text-secondary">
					<span className="break-all">{`${publicSiteOrigin()}/plan/${wanted}`}</span>
					<br />
					{t("addressAbout")}
				</p>
			</form>
			<form onSubmit={keepPassword} className="flex flex-col gap-1">
				<label htmlFor={`${id}-password`}>{t(hasPassword ? "passwordChange" : "password")}</label>
				<div className="flex flex-wrap gap-2">
					<Input id={`${id}-password`} type="text" autoComplete="off" spellCheck={false} maxLength={200} className="min-w-0 flex-1 basis-40" value={password} disabled={busy} onChange={(e) => setPassword(e.target.value)} />
					<Button type="submit" size="sm" variant="outline" disabled={busy || !password.trim()}>
						{t("passwordSave")}
					</Button>
					{hasPassword ? (
						<Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void send({ password: "" })}>
							{t("passwordOff")}
						</Button>
					) : null}
				</div>
				<p className="text-1 text-text-secondary">{t(hasPassword ? "passwordIsOn" : "passwordAbout")}</p>
			</form>
			<div className="flex flex-col gap-1">
				<label htmlFor={`${id}-approvers`}>{t("approvers")}</label>
				<select
					id={`${id}-approvers`}
					aria-describedby={`${id}-approvers-about`}
					className="rounded-md border border-border bg-background px-2 py-1.5 text-2 text-text-primary"
					// People of a pipeline the plan no longer has: its maker.
					value={approvers === "pipeline" && !hasPipeline ? "owner" : approvers}
					disabled={busy || !owner}
					onChange={(e) => void send({ approvers: APPROVERS.find((a) => a === e.target.value) })}
				>
					<option value="link">{t("approversLink")}</option>
					{hasPipeline ? <option value="pipeline">{t("approversPipeline")}</option> : null}
					<option value="owner">{t(hasPipeline ? "approversOwner" : "approversMe")}</option>
				</select>
				<p id={`${id}-approvers-about`} className="text-1 text-text-secondary">
					{t(!owner ? "approversOwners" : approvers === "link" ? "approversAboutLink" : "approversAbout")}
				</p>
			</div>
			<div className="flex flex-wrap items-center gap-2">
				{removing ? (
					<>
						<p className="basis-full">{t("removeSure")}</p>
						<Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void run(async () => {
							await removePlan(plan);
							onRemoved();
						})}>
							{t("removeYes")}
						</Button>
						<Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setRemoving(false)}>
							{t("removeNo")}
						</Button>
					</>
				) : (
					<Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setRemoving(true)}>
						{t("remove")}
					</Button>
				)}
			</div>
			<p role="status" className="empty:hidden">
				{state === "saved" ? t("saved") : ""}
			</p>
			{state === "failed" || state === "name" || state === "taken" ? (
				<p role="alert" className="text-red-11">
					{t(state === "name" ? "addressWrong" : state === "taken" ? "addressTaken" : "failed")}
				</p>
			) : null}
		</div>
	);
}
