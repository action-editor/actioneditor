import { createFileRoute, Link } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useTranslations } from "use-intl";
import { PipelineInviteAcceptClient } from "@/app/(workspace)/workspace/media/pipeline-invite/[token]/pipeline-invite-accept-client";
import { requireExperienceContext } from "@/lib/experience/context";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * /app/media/pipeline-invite/<token>: an invitation to a pipeline, with the
 * button that accepts it. The answer is the invite's state, or for one that
 * can still be accepted the pipeline's name, the role and when it expires.
 */
const getPipelineInvite = createServerFn({ method: "GET" })
	.validator((data: { token: string }) => data)
	.handler(async ({ data }) => {
		await requireExperienceContext();
		const supabase = getServiceSupabase();

		const { data: invite } = await supabase
			.from("pipeline_invites")
			.select(
				"id, role, expires_at, used_at, revoked_at, pipeline:pipeline_configs!pipeline_invites_pipeline_id_fkey(name)",
			)
			.eq("token", data.token)
			.maybeSingle();

		if (!invite) return { state: "notFound" as const };
		if (invite.revoked_at) return { state: "revoked" as const };
		if (invite.used_at) return { state: "used" as const };
		if (invite.expires_at && new Date(invite.expires_at as string).getTime() < Date.now()) {
			return { state: "expired" as const };
		}

		const pipelineInfo = Array.isArray(invite.pipeline) ? invite.pipeline[0] : invite.pipeline;
		return {
			state: "open" as const,
			pipelineName: (pipelineInfo?.name as string | undefined) ?? null,
			role: invite.role as string,
			expires: invite.expires_at ? new Date(invite.expires_at as string).toLocaleString() : null,
		};
	});

export const Route = createFileRoute("/workspace/media/pipeline-invite/$token")({
	loader: ({ params }) => getPipelineInvite({ data: { token: params.token } }),
	component: PipelineInviteAcceptPage,
});

type InviteT = ReturnType<typeof useTranslations<"editorMisc.invite">>;

function PipelineInviteAcceptPage() {
	const { token } = Route.useParams();
	const invite = Route.useLoaderData();
	const t = useTranslations("editorMisc.invite");

	if (invite.state === "notFound") {
		return <InviteState title={t("notFoundTitle")} detail={t("notFoundDetail")} />;
	}
	if (invite.state === "revoked") {
		return <InviteState title={t("revokedTitle")} detail={t("revokedOwnerDetail")} />;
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
						{t.rich("pipelineBody", {
							name: invite.pipelineName ?? t("aPipeline"),
							role: roleLabel(invite.role, t),
							b: (chunks) => <strong>{chunks}</strong>,
							chip: (chunks) => (
								<span className="px-1.5 py-0.5 rounded bg-gray-a3 text-gray-12 capitalize">{chunks}</span>
							),
						})}
					</p>
					{invite.expires ? <p className="text-2 text-gray-11 mt-2">{t("expires", { date: invite.expires })}</p> : null}
				</div>
				<PipelineInviteAcceptClient token={token} />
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
