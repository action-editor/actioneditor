import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { MemberPage, MemberPageUnavailable } from "@/components/pages/member-page";
import { readFirstPartyInternalUserId } from "@/lib/auth/first-party-session";
import { publicMemberPage } from "@/lib/pages/member";

/**
 * /u/<handle>: a member's own page. Its member also sees their draft. An old handle
 * redirects to the member's current one; a hidden page says it isn't
 * available.
 */
const getMemberPage = createServerFn({ method: "GET" })
	.validator((data: { handle: string }) => data)
	.handler(async ({ data }) => {
		const viewer = await readFirstPartyInternalUserId().catch(() => null);
		const page = await publicMemberPage(data.handle, viewer);
		if (page.kind === "redirect") throw redirect({ href: `/u/${page.to}`, statusCode: 301 });
		if (page.kind === "missing") throw notFound();
		return page;
	});

export const Route = createFileRoute("/u/$handle")({
	loader: ({ params }) => getMemberPage({ data: { handle: params.handle } }),
	head: ({ loaderData }) => ({
		meta: [
			...(loaderData?.kind === "page" ? [{ title: loaderData.name }] : []),
			...(loaderData?.kind !== "page" || loaderData.draft || loaderData.paused ? [{ name: "robots", content: "noindex" }] : []),
		],
	}),
	component: MemberPageRoute,
});

function MemberPageRoute() {
	const page = Route.useLoaderData();
	if (page.kind !== "page") return <MemberPageUnavailable />;
	return (
		<MemberPage
			handle={page.handle}
			name={page.name}
			blocks={page.blocks}
			draft={page.draft}
			paused={page.paused}
			app={page.app}
			signedIn={page.signedIn}
			visitors={page.visitors}
		/>
	);
}
