import { createFileRoute, useRouter } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { CheckoutPage, CheckoutPageMissing } from "@/components/checkout-page";
import { checkoutPage } from "@/lib/access/checkout-page";
import { readFirstPartyInternalUserId } from "@/lib/auth/first-party-session";
import "@/app/theme/marketing.css";

/**
 * /buy/<link name or id>: one access product's checkout page, for links from
 * anywhere (lib/access/checkout-page.ts). `?ref=<code>` is an affiliate's
 * (proxy.ts keeps it), `?plan=<name>` the plan page it is bought from.
 */
const getCheckoutPage = createServerFn({ method: "GET" })
	.validator((data: { product: string }) => data)
	.handler(async ({ data }) => checkoutPage(data.product, await readFirstPartyInternalUserId().catch(() => null)));

export const Route = createFileRoute("/buy/$product")({
	loader: ({ params }) => getCheckoutPage({ data: { product: params.product } }),
	head: ({ loaderData }) => ({
		meta: loaderData
			? [
					{ title: loaderData.product.name },
					{ name: "description", content: loaderData.product.summary },
					{ property: "og:title", content: loaderData.product.name },
					{ property: "og:description", content: loaderData.product.summary },
					...(loaderData.canBuy ? [] : [{ name: "robots", content: "noindex" }]),
				]
			: [{ name: "robots", content: "noindex" }],
	}),
	component: BuyPage,
});

function BuyPage() {
	const data = Route.useLoaderData();
	const router = useRouter();
	return data ? <CheckoutPage data={data} onPaid={() => void router.invalidate()} /> : <CheckoutPageMissing />;
}
