import { createFileRoute, Link } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useTranslations } from "use-intl";
import { PlanPasswordForm, SocialClient } from "@/src/browser-only";
import socialCss from "@/app/(shared)/social/social.css?url";
import { boardForRole, getSocialBoard, parseSocialId } from "@/lib/social/board";
import { socialEditorContext } from "@/lib/social/board-actions";
import { translateIdError } from "@/lib/social/id-error-key";
import {
	canImportSocialPlan,
	canManageHiddenContentLinks,
	PLAN_UNLOCK_COOKIE,
	planPasswordRequired,
	planUnlockGranted,
} from "@/lib/social/pipeline";
import { visibleFinishedVideosForPlan } from "@/lib/social/template-lookup";
import { getServiceSupabase } from "@/lib/supabase/service";
import { headFromMetadata } from "@/src/web/metadata";
import { cookies } from "@/src/web/request";
import { getTranslations } from "@/src/web/intl-server";
import { requestBrandName } from "@/src/screens/shared-brand";

/**
 * /social/<slug>: a social plan, shared by its link.
 *
 * What a reader gets depends on who they are: hidden content links only for
 * accounts that may manage them, and nothing of a password-protected plan
 * but its title until this browser holds the unlock cookie.
 */
const getSocialPage = createServerFn({ method: "GET" })
	.validator((data: { socialId: string }) => data)
	.handler(async ({ data }) => {
		const brand = requestBrandName();
		const t = await getTranslations("appPages.sharedPlan");
		const titleFallback = t("socialTitleFallback", { brand });

		const parsed = parseSocialId(data.socialId);
		if (!parsed.ok) return { kind: "invalid" as const, title: titleFallback, error: parsed.error };

		let initial: Awaited<ReturnType<typeof getSocialBoard>> = null;
		try {
			initial = await getSocialBoard(getServiceSupabase(), parsed.id);
		} catch (err) {
			console.error("[/social/[socialId]] failed to load plan:", err);
		}
		// The browser tab's title: the plan's own, after the product name.
		const planTitle = initial?.title?.trim();
		const title = planTitle ? `${brand} - ${planTitle}` : titleFallback;

		const { editor, userId } = await socialEditorContext();
		const canImport = await canImportSocialPlan(userId);
		const seeHiddenLinks = initial ? await canManageHiddenContentLinks(userId, initial.data) : false;
		const visible = initial ? { ...initial, data: boardForRole(initial.data, editor, seeHiddenLinks) } : null;
		const canEditLink = Boolean(
			visible && (editor || (userId && visible.data.pipelineLinks.some((link) => link.userId === userId))),
		);
		let passwordRequired = false;
		if (visible) {
			try {
				passwordRequired = await planPasswordRequired(visible.data);
			} catch (err) {
				console.error("[/social/[socialId]] password:", err);
			}
		}
		if (visible && passwordRequired) {
			const cookie = (await cookies()).get(PLAN_UNLOCK_COOKIE)?.value;
			if (!planUnlockGranted(cookie, parsed.id)) {
				// Locked: the password form's two fields and nothing of the plan.
				return { kind: "locked" as const, title, socialId: parsed.id, planTitle: visible.title };
			}
		}
		let finishedByClip: Awaited<ReturnType<typeof visibleFinishedVideosForPlan>> = {};
		if (visible) {
			try {
				finishedByClip = await visibleFinishedVideosForPlan(visible.data);
			} catch (err) {
				console.error("[/social/[socialId]] finished videos:", err);
			}
		}
		return {
			kind: "board" as const,
			title,
			socialId: parsed.id,
			initial: visible,
			finishedByClip,
			editor: editor && Boolean(visible),
			canCreate: editor,
			canImport: canImport && Boolean(visible),
			canEditLink,
			canManageLinks: seeHiddenLinks,
		};
	});

export const Route = createFileRoute("/social/$socialId")({
	loader: ({ params }) => getSocialPage({ data: { socialId: params.socialId } }),
	head: ({ loaderData }) => {
		const head = headFromMetadata(loaderData ? { title: loaderData.title } : null);
		return { ...head, links: [...head.links, { rel: "stylesheet", href: socialCss }] };
	},
	component: SocialPage,
});

function SocialPage() {
	const data = Route.useLoaderData();
	if (data.kind === "invalid") return <SocialIdError message={data.error} />;
	if (data.kind === "locked") {
		return (
			<div data-social-root className="min-h-screen bg-gray-2 flex items-center justify-center p-8">
				<PlanPasswordForm socialId={data.socialId} title={data.planTitle} />
			</div>
		);
	}
	return (
		<SocialClient
			socialId={data.socialId}
			initial={data.initial}
			finishedByClip={data.finishedByClip}
			editor={data.editor}
			canCreate={data.canCreate}
			canImport={data.canImport}
			canEditLink={data.canEditLink}
			canManageLinks={data.canManageLinks}
		/>
	);
}

function SocialIdError({ message }: { message: string }) {
	const t = useTranslations("appPages.sharedPlan");
	const tErr = useTranslations("appPages.idErrors");
	return (
		<div data-social-root className="min-h-screen bg-gray-2 flex items-center justify-center p-8">
			<div className="max-w-md bg-gray-1 border border-gray-6 rounded-2xl p-8 text-center">
				<h1 className="text-5 font-bold text-gray-12 mb-2">{t("planInvalidLink")}</h1>
				<p className="text-2 text-gray-11 mb-4">{translateIdError(message, tErr)}</p>
				<Link to="/social" className="text-emerald-11 font-semibold">
					{t("back")}
				</Link>
			</div>
		</div>
	);
}
