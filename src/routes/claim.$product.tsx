import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { ClaimPage, ClaimPageMissing } from "@/components/claim-page";
import { claimPage } from "@/lib/access/claims";
import { readFirstPartyInternalUserId } from "@/lib/auth/first-party-session";
import "@/app/theme/marketing.css";

/**
 * /claim/<link name or id>: where someone who bought a product elsewhere opens
 * it here (lib/access/claims.ts). Kept out of search: the link is printed in
 * what they bought.
 */
const getClaimPage = createServerFn({ method: "GET" })
	.validator((data: { product: string }) => data)
	.handler(async ({ data }) => claimPage(data.product, await readFirstPartyInternalUserId().catch(() => null)));

export const Route = createFileRoute("/claim/$product")({
	loader: ({ params }) => getClaimPage({ data: { product: params.product } }),
	head: ({ loaderData }) => ({
		meta: [...(loaderData ? [{ title: loaderData.name }] : []), { name: "robots", content: "noindex" }],
	}),
	component: Page,
});

function Page() {
	const data = Route.useLoaderData();
	return data ? <ClaimPage data={data} /> : <ClaimPageMissing />;
}
