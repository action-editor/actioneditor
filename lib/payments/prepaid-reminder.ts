/**
 * Reminders before a prepaid month ends.
 *
 * A prepaid period (`auto_renews` false: AgentCash's USDC month) ends unless
 * the buyer pays again, and nothing else tells them. So they are emailed three
 * times: 7 days before it ends, 3 days before, and on its last day. Paying
 * again moves `current_period_end` a month on, which takes the period out of
 * the 7-day window: a renewed plan gets no further reminder.
 *
 * `payment_subscriptions.reminder_period_end` and `reminder_days` hold the last
 * reminder sent, so each one goes out once per period however often the run
 * (the upkeep pass, hourly: lib/fleet/scheduled-upkeep.ts) looks. A period first seen inside
 * the window (bought before this existed, or the run was down) gets only the
 * reminder that fits now, never the earlier ones late.
 *
 * A period can also be prepaid because billing was stopped: a method that
 * normally renews turns a subscription into a period that ends (Stripe, after
 * a dispute it won). The reminders are the same; the email says billing is
 * off, where the other says the payment buys a month at a time.
 *
 * No reminder when the account keeps the plan anyway: another payment covers
 * it past this period's end, or it holds a lifetime licence.
 */

import { requireAppOrigin } from "@/lib/site/app-origin";
import { siteName } from "@/lib/site/name";
import type { SupabaseClient } from "@supabase/supabase-js";
import { emailSendingOn, sendEmail } from "@/lib/email/send";
import { catalogEntry } from "@/lib/payments/catalog";
import { guestCheckoutEmail } from "@/lib/payments/guest-checkout";
import { getPaymentMethod } from "@/lib/payments/methods";
import {
	normalizeSubscriptionStatus,
	type PaymentSubscriptionRow,
	SUBSCRIPTION_COLUMNS,
	subscriptionAccessStatus,
} from "@/lib/payments/status";
import { TEAM_PRODUCT_ID } from "@/lib/plan/grants";
import { activeLifetimeLicenseForUser } from "@/lib/plan/lifetime";
import { statusGrantsPlanAccess } from "@/lib/plan/tiers";
import { upgradePlanHref } from "@/lib/plan/upgrade-link";
import {
	STANDALONE_FONT,
	STANDALONE_LIGHT as L,
	standaloneEmailButton,
	STANDALONE_RADIUS,
} from "@/lib/theme/standalone-page";

/** The reminders, as days before the period ends. 0 is its last day. */
export const PREPAID_REMINDER_DAYS = [7, 3, 0] as const;
export type PrepaidReminderDays = (typeof PREPAID_REMINDER_DAYS)[number];

const DAY_MS = 24 * 60 * 60 * 1000;


/** A prepaid row with the reminder columns. */
export interface PrepaidReminderRow extends PaymentSubscriptionRow {
	reminder_period_end: string | null;
	reminder_days: number | null;
}

const REMINDER_COLUMNS = `${SUBSCRIPTION_COLUMNS}, reminder_period_end, reminder_days`;

/**
 * Pure: the reminder that fits a period ending at `periodEnd`, seen at `now`.
 * 7 from seven days before, 3 from three days before, 0 in its last 24 hours;
 * null when it ends later than that or has already ended.
 */
export function reminderForPeriodEnd(periodEnd: string | Date | null | undefined, now: Date): PrepaidReminderDays | null {
	if (!periodEnd) return null;
	const end = periodEnd instanceof Date ? periodEnd : new Date(periodEnd);
	const left = end.getTime() - now.getTime();
	if (!Number.isFinite(left) || left <= 0) return null;
	if (left <= DAY_MS) return 0;
	if (left <= 3 * DAY_MS) return 3;
	if (left <= 7 * DAY_MS) return 7;
	return null;
}

/**
 * Pure: the reminder to send for this row now, or null. Null for a row that
 * renews itself or is not active, when no reminder fits, and when this
 * reminder (or a later one) already went out for this period.
 */
export function prepaidReminderDue(
	row: Pick<PrepaidReminderRow, "status" | "auto_renews" | "current_period_end" | "reminder_period_end" | "reminder_days">,
	now: Date,
): PrepaidReminderDays | null {
	if (row.auto_renews !== false) return null;
	// Active and still running; a cancelled row (a refund) is not asked to renew.
	if (normalizeSubscriptionStatus(row.status) !== "active") return null;
	if (subscriptionAccessStatus(row, now) !== "active") return null;
	const days = reminderForPeriodEnd(row.current_period_end, now);
	if (days === null || !row.current_period_end) return null;
	const samePeriod =
		row.reminder_period_end !== null &&
		new Date(row.reminder_period_end).getTime() === new Date(row.current_period_end).getTime();
	if (samePeriod && row.reminder_days !== null && row.reminder_days <= days) return null;
	return days;
}

/**
 * Pure: whether the account keeps this row's plan (or Team, which holds
 * everything it does) after the row ends, through another payment row.
 */
export function planCoveredAfter(
	row: Pick<PaymentSubscriptionRow, "id" | "product_id" | "current_period_end">,
	others: readonly PaymentSubscriptionRow[],
): boolean {
	if (!row.current_period_end) return false;
	const end = new Date(row.current_period_end);
	return others.some((other) => {
		if (other.id === row.id) return false;
		if (other.product_id !== row.product_id && other.product_id !== TEAM_PRODUCT_ID) return false;
		return statusGrantsPlanAccess(other.product_id, subscriptionAccessStatus(other, end));
	});
}

export interface PrepaidReminderEmail {
	subject: string;
	text: string;
	html: string;
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/** "December 8, 2026 at 14:05 UTC". The reader's own time zone is not known. */
function formatEnd(end: Date): string {
	const date = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" }).format(end);
	const time = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", hour: "2-digit", minute: "2-digit", hour12: false }).format(end);
	return `${date} at ${time} UTC`;
}

/**
 * Pure: the message. `days` picks the wording; the day count in it is the
 * real time left, so a reminder that goes out late still says the truth.
 */
export function buildPrepaidReminderEmail(opts: {
	days: PrepaidReminderDays;
	/** The plan's name on its card: "Action Editor", "Team". */
	planName: string;
	/** Decimal string, per month: "20.00". */
	amount: string;
	/** What the buyer paid with: "USDC". */
	methodLabel: string;
	/**
	 * Why nothing renews: `prepaid`, the method sells a month at a time (the
	 * default); `stopped`, it normally bills monthly and that was turned off.
	 */
	why?: "prepaid" | "stopped";
	periodEnd: Date;
	renewUrl: string;
	now: Date;
}): PrepaidReminderEmail {
	const daysLeft = Math.max(1, Math.ceil((opts.periodEnd.getTime() - opts.now.getTime()) / DAY_MS));
	const when = opts.days === 0 ? "today" : `in ${daysLeft} ${daysLeft === 1 ? "day" : "days"}`;
	const site = siteName();
	const plan = opts.planName === "Action Editor" ? `${site} plan` : `${site} ${opts.planName} plan`;
	const subject = `Your ${plan} ends ${when}`;
	const ends = `Your ${plan} ends ${when}: it is paid through ${formatEnd(opts.periodEnd)}.`;
	const stopped = opts.why === "stopped";
	const why = stopped
		? "Automatic billing for this plan is off, so it does not renew on its own."
		: `You paid with ${opts.methodLabel}, which buys one month at a time, so it does not renew on its own.`;
	const renew = stopped
		? `To keep the plan, set up billing again ($${opts.amount} a month).`
		: `To keep the plan, pay for another month ($${opts.amount}).${
				opts.days === 0 ? "" : " Paying before it ends adds the month to the end date, so you lose no days."
			}`;
	const action = stopped ? "Set up billing again" : "Pay for another month";
	const after =
		"If you do nothing, your account moves to the Free plan when the month ends. Your projects and files stay in your account.";
	const questions = "Questions? Reply to this email.";

	const text = [ends, why, `${renew}\n${opts.renewUrl}`, after, questions].join("\n\n");

	const muted = `color:${L.muted};font-size:14px`;
	// The site's accent (/admin → Design), else the built-in one.
	const button = standaloneEmailButton();
	const html = [
		`<div style="font-family:${STANDALONE_FONT};font-size:16px;line-height:1.5;color:${L.text};max-width:520px;margin:0 auto;padding:24px">`,
		`<p><strong>${escapeHtml(`Your ${plan} ends ${when}.`)}</strong> It is paid through ${escapeHtml(formatEnd(opts.periodEnd))}.</p>`,
		`<p>${escapeHtml(why)}</p>`,
		`<p>${escapeHtml(renew)}</p>`,
		`<p style="margin:28px 0"><a href="${escapeHtml(opts.renewUrl)}" style="background:${button.background};color:${button.text};text-decoration:none;font-weight:600;padding:12px 22px;border-radius:${STANDALONE_RADIUS.card};display:inline-block">${action}</a></p>`,
		`<p style="${muted}">${escapeHtml(after)}</p>`,
		`<p style="${muted}">${escapeHtml(questions)}</p>`,
		"</div>",
	].join("");

	return { subject, text, html };
}

export interface PrepaidReminderRun {
	/** The app sends no email here (no transport set up, or no sender): nothing was read or sent. */
	emailOff: boolean;
	/** Prepaid periods ending within 7 days. */
	ending: number;
	sent: number;
	/** Already reminded, covered by another plan, off sale, or no address to write to. */
	skipped: number;
	/** The send or the record of it failed; the next run tries again. */
	failed: number;
}

const ROWS_PER_RUN = 200;

/**
 * Send every reminder that is due. Safe to run as often as wanted: a reminder
 * is recorded on its row once sent, and the email carries an idempotency key
 * (the row, the period end and the reminder) in case that record fails.
 * Throws only when the periods cannot be read. Where the app sends no email
 * (lib/email/send.ts), it does nothing and says so (`emailOff`), so a
 * deployment without a transport is not a run of failures every hour.
 */
export async function sendPrepaidReminders(
	supabase: SupabaseClient,
	opts: { now?: Date; budgetMs?: number } = {},
): Promise<PrepaidReminderRun> {
	if (!emailSendingOn()) return { emailOff: true, ending: 0, sent: 0, skipped: 0, failed: 0 };
	const now = opts.now ?? new Date();
	const started = Date.now();
	const { data, error } = await supabase
		.from("payment_subscriptions")
		.select(REMINDER_COLUMNS)
		.eq("auto_renews", false)
		.eq("status", "active")
		.gt("current_period_end", now.toISOString())
		.lte("current_period_end", new Date(now.getTime() + 7 * DAY_MS).toISOString())
		.order("current_period_end", { ascending: true })
		.limit(ROWS_PER_RUN);
	if (error) throw new Error(`payment_subscriptions read failed: ${error.message}`);
	const rows = (data ?? []) as unknown as PrepaidReminderRow[];

	const run: PrepaidReminderRun = { emailOff: false, ending: rows.length, sent: 0, skipped: 0, failed: 0 };
	for (const row of rows) {
		if (opts.budgetMs && Date.now() - started > opts.budgetMs) break;
		try {
			const outcome = await remindOne(supabase, row, now);
			run[outcome]++;
		} catch (err) {
			console.error("[prepaid-reminder] failed for", row.id, err);
			run.failed++;
		}
	}
	return run;
}

async function remindOne(supabase: SupabaseClient, row: PrepaidReminderRow, now: Date): Promise<"sent" | "skipped" | "failed"> {
	const days = prepaidReminderDue(row, now);
	if (days === null || !row.current_period_end) return "skipped";
	// Only a monthly plan still on sale can be paid for again.
	const entry = catalogEntry(row.product_id);
	if (!entry || entry.kind !== "subscription") return "skipped";

	const others = await supabase.from("payment_subscriptions").select(SUBSCRIPTION_COLUMNS).eq("user_id", row.user_id);
	if (others.error) throw new Error(`payment_subscriptions read failed: ${others.error.message}`);
	if (planCoveredAfter(row, (others.data ?? []) as unknown as PaymentSubscriptionRow[])) return "skipped";
	// A lifetime licence holds the solo plan for good; only Team is more than it.
	if (row.product_id !== TEAM_PRODUCT_ID && (await activeLifetimeLicenseForUser(supabase, row.user_id))) return "skipped";

	const user = await supabase.from("users").select("email").eq("id", row.user_id).maybeSingle();
	if (user.error) throw new Error(`users read failed: ${user.error.message}`);
	const to = guestCheckoutEmail((user.data as { email?: unknown } | null)?.email);
	if (!to) return "skipped";

	const periodEnd = new Date(row.current_period_end);
	const method = getPaymentMethod(row.provider);
	const message = buildPrepaidReminderEmail({
		days,
		planName: entry.name,
		amount: entry.amount,
		methodLabel: method?.label ?? "a one-time payment",
		// A method that bills monthly holds a prepaid period only once its billing was stopped.
		why: method?.sells(entry) === "subscription" ? "stopped" : "prepaid",
		periodEnd,
		// Where the buyer pays for another month: this site's own public address.
		renewUrl: `${requireAppOrigin({ forOthers: true }, "Renewal reminders")}${upgradePlanHref(row.product_id)}`,
		now,
	});
	const sent = await sendEmail({
		to,
		...message,
		idempotencyKey: `prepaid-reminder/${row.id}/${periodEnd.toISOString()}/${days}`,
		tags: { kind: "prepaid-reminder", days: String(days) },
	});
	if (!sent) return "failed";

	const { error } = await supabase
		.from("payment_subscriptions")
		.update({ reminder_period_end: row.current_period_end, reminder_days: days })
		.eq("id", row.id);
	if (error) {
		// Sent but not recorded: the idempotency key stops a second copy for a day.
		console.error("[prepaid-reminder] sent, but the record failed for", row.id, error.message);
		return "failed";
	}
	return "sent";
}
