/**
 * What the first payment for a product (/admin → Access) sets off, once: its buyer goes on the site's newsletter,
 * which is also how what they bought reaches them (the checkout says so), and gets a thank-you with what the
 * owner wrote for that product, such as the link to book a call. The newsletter's own automation sends it where
 * the site has one, else the site does (purchase-email.ts). The site's owners hear what was bought, from which
 * plan page, and whether the thank-you went out. Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { buildSaleNotice } from "@/lib/access/sale-email";
import { productAfter } from "@/lib/access/store";
import { NOTHING_AFTER } from "@/lib/access/types";
import { isPlaceholderAuthEmail } from "@/lib/auth/app-user";
import { emailOwners } from "@/lib/email/owners";
import { sendEmail } from "@/lib/email/send";
import { announceMarketingEvent, hasNewsletter, newsletterStatusForUser, setNewsletterOptIn } from "@/lib/marketing";
import { planBoughtFrom } from "@/lib/pages/plan-sales";
import { siteUrl } from "@/lib/site/app-origin";
import { siteName } from "@/lib/site/name";
import { siteSettings } from "@/lib/site/settings";
import { filledPurchaseEmail, PURCHASE_FIELDS, purchaseEmail, type PurchaseValues, purchaseValues } from "./purchase-email";

interface Buyer {
	id: string;
	email: string;
	name: string | null;
	email_opt_in: boolean | null;
}

/** An address on this site for an email, or null when nothing names the site's address. */
const linkTo = (path: string): string | null => {
	const url = siteUrl(path, { forOthers: true });
	return url.startsWith("http") ? url : null;
};

/** Puts a buyer on the newsletter, unless they had left it: buying something does not put them back. `sent`: it sends the thank-you. */
async function byNewsletter(db: SupabaseClient, buyer: Buyer, values: PurchaseValues): Promise<{ joined: boolean; sent: boolean }> {
	if (!hasNewsletter()) return { joined: false, sent: false };
	const joined = buyer.email_opt_in === true || (await newsletterStatusForUser(db, buyer.id))?.status !== "inactive";
	if (joined && !buyer.email_opt_in) await setNewsletterOptIn(db, buyer, true, { source: "purchase", bought: true });
	const { enrolled } = await announceMarketingEvent(db, { userId: buyer.id, email: buyer.email, name: buyer.name }, { type: "purchase", fields: PURCHASE_FIELDS.map((name) => ({ name, value: values[name] })), newsletter: joined });
	return { joined, sent: enrolled };
}

/** False: the thank-you could not be sent. */
async function thank(db: SupabaseClient, paymentId: string, buyer: Buyer, values: PurchaseValues): Promise<boolean> {
	if (!values.purchase_link || isPlaceholderAuthEmail(buyer.email)) return false;
	const { joined, sent } = await byNewsletter(db, buyer, values).catch((err) => {
		console.warn("[payments] a buyer was not put on the newsletter:", err);
		return { joined: false, sent: false };
	});
	if (sent) return true;
	const { design, supportEmail } = siteSettings();
	const support = supportEmail ?? process.env.SUPPORT_EMAIL?.trim() ?? null;
	return sendEmail({ to: buyer.email, ...filledPurchaseEmail(purchaseEmail({ site: siteName(), support, design, news: joined }), values, { support }), idempotencyKey: `bought:${paymentId}` });
}

/** `productId`: the product's own id, without `access_`. Never throws. */
export async function afterPurchase(db: SupabaseClient, { paymentId, userId, productId }: { paymentId: string; userId: string; productId: string }): Promise<void> {
	try {
		const [{ data: buyer }, { data: product }, after, plan] = await Promise.all([
			db.from("users").select("id, email, name, email_opt_in").eq("id", userId).maybeSingle<Buyer>(),
			db.from("access_products").select("name").eq("id", productId).maybeSingle<{ name: string }>(),
			productAfter([productId], db),
			planBoughtFrom(db, userId, productId),
		]);
		if (!product) return;
		const values = purchaseValues(product.name, after.get(productId) ?? NOTHING_AFTER, linkTo("/app") ?? "");
		const thanked = Boolean(buyer?.email) && (await thank(db, paymentId, buyer as Buyer, values));
		await emailOwners(buildSaleNotice({ product: product.name, plan: plan?.title ?? null, thanked, url: linkTo(plan ? `/plan/${plan.name}` : "/admin") }), `sold:${paymentId}`);
	} catch (err) {
		console.warn("[payments] after a purchase:", err);
	}
}
