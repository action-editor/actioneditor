"use client";

import { useTranslations } from "use-intl";
import { useCallback, useEffect, useState } from "react";
import { EmailHint, useFieldLeft } from "@/components/email-hint";
import { suggestEmailFix } from "@/lib/email/hints";

interface TeamMember {
	user_id: string;
	role: "owner" | "member";
	user: { name: string | null; email: string | null };
}

interface TeamInvite {
	id: string;
	token: string;
	identifier_hint: string | null;
	expires_at: string | null;
}

interface TeamPayload {
	me?: string;
	team: { id: string; owner_user_id: string; max_seats: number } | null;
	role?: "owner" | "member";
	members?: TeamMember[];
	invites?: TeamInvite[];
	usedSeats?: number;
	maxSeats?: number;
	/** Addresses the owner typed whose seat email did not arrive. */
	bounced?: { email: string; at: string; seatOpened: boolean }[];
	/** The owner can give a seat by typing an address (sign-in by email is on). */
	seatByEmail?: boolean;
	/** A seat given by address is emailed about it. */
	seatEmails?: boolean;
}

/** What the last seat given by address came to, for the line under the form. */
interface SeatAdded {
	email: string;
	/** False when the address had its seat already. */
	added: boolean;
	emailed: boolean;
}

/** The key under `plans.teamSeats` for the line under the form after a seat is given. */
function seatAddedKey(seat: SeatAdded): "alreadyHasSeat" | "seatAddedEmailed" | "seatAddedNotEmailed" {
	if (!seat.added) return "alreadyHasSeat";
	return seat.emailed ? "seatAddedEmailed" : "seatAddedNotEmailed";
}

// The two forms (a seat by email, an invite link) share one look in each tone.
const fieldClass = "flex-1 text-1 px-2 py-1.5 rounded-md border border-border bg-background text-text-primary";
const fieldStyle = { flex: 1, padding: "8px 10px", borderRadius: "var(--radius-4)", border: "1px solid var(--gray-6)" } as const;
const buttonClass = "text-1 px-3 py-1.5 rounded-md bg-primary text-primary-foreground disabled:opacity-50";
const buttonStyle = {
	padding: "8px 12px",
	borderRadius: "var(--radius-4)",
	background: "var(--violet-10)",
	color: "white",
	border: "none",
	fontWeight: 600,
} as const;

export function TeamSeatsPanel({ tone = "editor" }: { tone?: "editor" | "settings" }) {
	const t = useTranslations("plans.teamSeats");
	const [data, setData] = useState<TeamPayload | null>(null);
	const [identifier, setIdentifier] = useState("");
	const [seatEmail, setSeatEmail] = useState("");
	// The hint under the field shows once the owner leaves it, and hides while they type.
	const seatField = useFieldLeft();
	const [added, setAdded] = useState<SeatAdded | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [copied, setCopied] = useState<string | null>(null);

	const load = useCallback(async () => {
		const res = await fetch("/api/team");
		if (res.status === 401) {
			setData({ team: null });
			return;
		}
		if (!res.ok) return;
		setData((await res.json()) as TeamPayload);
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	if (!data || !data.team) return null;

	const isOwner = data.role === "owner";
	const me = data.me;
	const used = data.usedSeats ?? data.members?.length ?? 0;
	const max = data.maxSeats ?? data.team.max_seats;
	const inviteUrl = (token: string) =>
		typeof window !== "undefined"
			? `${window.location.origin}/team/invite/${token}`
			: `/team/invite/${token}`;

	const run = async (fn: () => Promise<void>) => {
		setBusy(true);
		setError(null);
		try {
			await fn();
		} catch (err) {
			setError(err instanceof Error ? err.message : t("somethingWentWrong"));
		}
		setBusy(false);
	};

	return (
		<div
			className={
				tone === "settings" ? undefined : "rounded-lg border border-border bg-background-secondary p-4 space-y-3"
			}
			style={tone === "settings" ? { marginTop: 16 } : undefined}
		>
			<div>
				<p className={tone === "settings" ? undefined : "text-2 font-semibold text-text-primary"}>
					{isOwner ? t("titleOwner") : t("titleMember")}
				</p>
				<p
					className={tone === "settings" ? undefined : "text-1 text-text-muted mt-1"}
					style={tone === "settings" ? { color: "var(--gray-11)", fontSize: "var(--font-size-13px)" } : undefined}
				>
					{t("seatsUsed", { used, max })}
				</p>
			</div>
			<ul className={tone === "settings" ? undefined : "text-1 text-text-secondary space-y-1"}>
				{(data.members ?? []).map((m) => {
					const label = m.user.name?.trim() || m.user.email || m.user_id;
					const canRemove = isOwner && m.role !== "owner";
					const canLeave = !isOwner && m.user_id === me;
					return (
						<li key={m.user_id} className="flex items-center justify-between gap-2">
							<span>
								{label} <span className="opacity-70">({t(`roles.${m.role}`)})</span>
							</span>
							{canRemove || canLeave ? (
								<button
									type="button"
									disabled={busy}
									onClick={() =>
										void run(async () => {
											const res = await fetch(`/api/team/members/${m.user_id}`, {
												method: "DELETE",
											});
											const body = (await res.json()) as { error?: string };
											if (!res.ok) throw new Error(body.error ?? t("couldNotUpdateSeat"));
											await load();
										})
									}
									className={tone === "settings" ? undefined : "underline text-red-11"}
								>
									{canLeave ? t("leave") : t("remove")}
								</button>
							) : null}
						</li>
					);
				})}
			</ul>
			{isOwner ? (
				<>
					{(data.invites ?? []).length > 0 ? (
						<ul className={tone === "settings" ? undefined : "text-1 text-text-secondary space-y-1"}>
							{(data.invites ?? []).map((inv) => (
								<li key={inv.id} className="flex items-center justify-between gap-2">
									<span className="truncate">
										{inv.identifier_hint ? t("pendingWithHint", { hint: inv.identifier_hint }) : t("pending")}
									</span>
									<span className="flex items-center gap-2 shrink-0">
										<button
											type="button"
											disabled={busy}
											onClick={async () => {
												await navigator.clipboard.writeText(inviteUrl(inv.token));
												setCopied(inv.id);
											}}
											className={tone === "settings" ? undefined : "underline text-text-primary"}
										>
											{copied === inv.id ? t("copied") : t("copyLink")}
										</button>
										<button
											type="button"
											disabled={busy}
											onClick={() =>
												void run(async () => {
													await fetch(`/api/team/invites/${inv.id}`, { method: "DELETE" });
													await load();
												})
											}
											className={tone === "settings" ? undefined : "underline text-red-11"}
										>
											{t("revoke")}
										</button>
									</span>
								</li>
							))}
						</ul>
					) : null}
					{(data.bounced ?? []).length > 0 ? (
						<div>
							<p
								className={tone === "settings" ? undefined : "text-1 font-semibold text-text-primary"}
								style={tone === "settings" ? { fontWeight: 600, fontSize: "var(--font-size-13px)" } : undefined}
							>
								{t("bouncedTitle")}
							</p>
							<ul className={tone === "settings" ? undefined : "text-1 text-text-secondary space-y-1 mt-1"}>
								{(data.bounced ?? []).map((b) => (
									<li key={b.email}>
										{b.seatOpened
											? t("bouncedSeatOpened", { email: b.email })
											: t("bouncedSeatKept", { email: b.email })}
									</li>
								))}
							</ul>
						</div>
					) : null}
					{data.seatByEmail ? (
						<>
							<form
								className="flex flex-col sm:flex-row gap-2"
								onSubmit={(e) => {
									e.preventDefault();
									// A likely typo the owner has not been shown: show it and hold this one press,
									// since adding the seat emails that address.
									if (!seatField.left && suggestEmailFix(seatEmail)) {
										seatField.show();
										return;
									}
									void run(async () => {
										setAdded(null);
										const res = await fetch("/api/team/members", {
											method: "POST",
											headers: { "Content-Type": "application/json" },
											body: JSON.stringify({ email: seatEmail.trim() }),
										});
										const body = (await res.json()) as {
											error?: string;
											email?: string;
											added?: boolean;
											emailed?: boolean;
										};
										if (!res.ok) throw new Error(body.error ?? t("couldNotAddSeat"));
										setSeatEmail("");
										setAdded(
											body.email
												? { email: body.email, added: body.added !== false, emailed: body.emailed === true }
												: null,
										);
										await load();
									});
								}}
							>
								<input
									type="email"
									required
									value={seatEmail}
									onChange={(e) => {
										setSeatEmail(e.target.value);
										seatField.onType();
									}}
									onBlur={seatField.onLeave}
									placeholder="teammate@example.com"
									aria-label={t("teammateEmail")}
									className={tone === "settings" ? undefined : fieldClass}
									style={tone === "settings" ? fieldStyle : undefined}
								/>
								<button
									type="submit"
									disabled={busy || used >= max}
									className={tone === "settings" ? undefined : buttonClass}
									style={tone === "settings" ? buttonStyle : undefined}
								>
									{busy ? "…" : t("add")}
								</button>
							</form>
							{seatField.left ? (
								<EmailHint
									value={seatEmail}
									onPick={(email) => {
										setSeatEmail(email);
										seatField.onType();
									}}
								/>
							) : null}
							<p
								className={tone === "settings" ? undefined : "text-1 text-text-muted"}
								style={tone === "settings" ? { color: "var(--gray-11)", fontSize: "var(--font-size-13px)" } : undefined}
							>
								{added
									? t(seatAddedKey(added), { email: added.email })
									: data.seatEmails
										? t("seatHintEmailed")
										: t("seatHintNotEmailed")}
							</p>
							<p
								className={tone === "settings" ? undefined : "text-1 text-text-muted"}
								style={tone === "settings" ? { color: "var(--gray-11)", fontSize: "var(--font-size-13px)" } : undefined}
							>
								{t("orInviteLink")}
							</p>
						</>
					) : null}
					<form
						className="flex flex-col sm:flex-row gap-2"
						onSubmit={(e) => {
							e.preventDefault();
							void run(async () => {
								const res = await fetch("/api/team/invites", {
									method: "POST",
									headers: { "Content-Type": "application/json" },
									body: JSON.stringify({ identifier: identifier.trim() || undefined }),
								});
								const body = (await res.json()) as { error?: string; path?: string };
								if (!res.ok) throw new Error(body.error ?? t("couldNotCreateInvite"));
								setIdentifier("");
								if (body.path) {
									await navigator.clipboard.writeText(`${window.location.origin}${body.path}`);
								}
								await load();
							});
						}}
					>
						<input
							type="text"
							value={identifier}
							onChange={(e) => setIdentifier(e.target.value)}
							placeholder={t("inviteLabelPlaceholder")}
							aria-label={t("inviteLabel")}
							className={tone === "settings" ? undefined : fieldClass}
							style={tone === "settings" ? fieldStyle : undefined}
						/>
						<button
							type="submit"
							disabled={busy || used >= max}
							className={tone === "settings" ? undefined : buttonClass}
							style={tone === "settings" ? buttonStyle : undefined}
						>
							{busy ? "…" : t("copyInviteLink")}
						</button>
					</form>
				</>
			) : null}
			{error ? (
				<p
					className={tone === "settings" ? undefined : "text-1 text-red-11"}
					style={tone === "settings" ? { color: "var(--red-11)", fontSize: "var(--font-size-13px)" } : undefined}
				>
					{error}
				</p>
			) : null}
		</div>
	);
}
