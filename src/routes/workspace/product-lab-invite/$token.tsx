import { createFileRoute, Link } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useTranslations } from "use-intl";
import { ProductLabInviteAcceptClient } from "@/app/(workspace)/workspace/product-lab-invite/[token]/product-lab-invite-accept-client";
import { requireExperienceContext } from "@/lib/experience/context";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * /app/product-lab-invite/<token>: an invitation to a Product Lab offer, with
 * the button that accepts it. The answer is the invite's state, or for one
 * that can still be accepted the offer's name and the role.
 */
const getProductLabInvite = createServerFn({ method: "GET" })
	.validator((data: { token: string }) => data)
	.handler(async ({ data }) => {
		await requireExperienceContext();
		const supabase = getServiceSupabase();
		const { data: invite } = await supabase
			.from("product_lab_offer_invites")
			.select(
				"id, role, expires_at, used_at, revoked_at, offer:product_lab_offers!product_lab_offer_invites_offer_id_fkey(name)",
			)
			.eq("token", data.token)
			.maybeSingle();

		if (!invite) return { state: "notFound" as const };
		if (invite.revoked_at) return { state: "revoked" as const };
		if (invite.used_at) return { state: "used" as const };
		if (invite.expires_at && new Date(invite.expires_at as string).getTime() < Date.now()) {
			return { state: "expired" as const };
		}

		const offerInfo = Array.isArray(invite.offer) ? invite.offer[0] : invite.offer;
		return {
			state: "open" as const,
			offerName: (offerInfo?.name as string | undefined) ?? null,
			role: invite.role as string,
		};
	});

export const Route = createFileRoute("/workspace/product-lab-invite/$token")({
	loader: ({ params }) => getProductLabInvite({ data: { token: params.token } }),
	component: ProductLabInviteAcceptPage,
});

type InviteT = ReturnType<typeof useTranslations<"editorMisc.invite">>;

function ProductLabInviteAcceptPage() {
	const { token } = Route.useParams();
	const invite = Route.useLoaderData();
	const t = useTranslations("editorMisc.invite");

	if (invite.state === "notFound") {
		return <InviteState title={t("notFoundTitle")} detail={t("notFoundDetail")} />;
	}
	if (invite.state === "revoked") {
		return <InviteState title={t("revokedTitle")} detail={t("revokedDetail")} />;
	}
	if (invite.state === "used") {
		return <InviteState title={t("usedTitle")} detail={t("usedDetail")} />;
	}
	if (invite.state === "expired") {
		return <InviteState title={t("expiredTitle")} detail={t("expiredDetail")} />;
	}

	return (
		<div className="max-w-xl mx-auto py-10">
			<div className="border border-gray-a4 rounded-xl p-6 bg-gray-a2 flex flex-col gap-4">
				<div>
					<h1 className="text-6 font-bold text-gray-12">{t("title")}</h1>
					<p className="text-3 text-gray-11 mt-1">
						{t.rich("offerBody", {
							name: invite.offerName ?? t("anOffer"),
							role: roleLabel(invite.role, t),
							b: (chunks) => <strong>{chunks}</strong>,
							chip: (chunks) => (
								<span className="px-1.5 py-0.5 rounded bg-gray-a3 text-gray-12 capitalize">{chunks}</span>
							),
						})}
					</p>
				</div>
				<ProductLabInviteAcceptClient token={token} />
			</div>
		</div>
	);
}

function InviteState({ title, detail }: { title: string; detail: string }) {
	const t = useTranslations("editorMisc.invite");
	return (
		<div className="max-w-xl mx-auto py-10">
			<div className="border border-gray-a4 rounded-xl p-6 bg-gray-a2 flex flex-col gap-3">
				<h1 className="text-6 font-bold text-gray-12">{title}</h1>
				<p className="text-3 text-gray-11">{detail}</p>
				{/* /app/media: the router writes the address people see. */}
				<Link to="/workspace/media" className="text-3 text-gray-12 underline self-start">
					{t("goToEditor")}
				</Link>
			</div>
		</div>
	);
}

function roleLabel(role: string, t: InviteT): string {
	const key = `roles.${role}`;
	return t.has(key as never) ? t(key as never) : role;
}
