import { OpenReelEditorHost } from "@/src/browser-only";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import { originOf } from "@/lib/bulk-generate/lineage";
import { loadEditorBilling } from "@/lib/editor/billing";
import { getTemplateByIdForUser } from "@/lib/editor/template-routes";
import { requireExperienceContext } from "@/lib/experience/context";
import { BrowserPluginsMeta, browserPluginsForPage } from "@/lib/site/browser-plugins-page";
import type { Json } from "@/src/json";

/** /app/media/editor/<template id>: the editor on one of the account's templates. */
const getEditorPage = createServerFn({ method: "GET" })
	.validator((data: { templateId: string }) => data)
	.handler(async ({ data }) => {
		const { internalUserId } = await requireExperienceContext();
		const [res, billing, browserPlugins] = await Promise.all([
			getTemplateByIdForUser(internalUserId, data.templateId),
			loadEditorBilling(internalUserId),
			browserPluginsForPage(),
		]);
		const row = res.ok ? res.data : null;
		if (!row?.edit || typeof row.edit !== "object") throw notFound();

		return {
			internalUserId,
			browserPlugins,
			template: {
				id: row.id as string,
				name: row.name as string,
				isBuiltin: !!row.is_builtin,
				isOwned: !row.is_builtin && row.user_id === internalUserId,
				edit: row.edit as { [key: string]: Json },
				updatedAt: typeof row.updated_at === "string" ? row.updated_at : null,
				origin: originOf(row),
			},
			billing: {
				entitled: billing.entitled,
				entitledVia: billing.entitledVia,
				currentProductId: billing.currentProductId,
				canConnectSocial: billing.canConnectSocial,
				capabilities: billing.capabilities,
			},
		};
	});

export const Route = createFileRoute("/workspace/media/editor/$templateId")({
	loader: ({ params }) => getEditorPage({ data: { templateId: params.templateId } }),
	// The editor holds the template from here on and saves it itself. Reading
	// it again behind its back (on focus, on a later navigation within the
	// page) would hand it an older copy.
	staleTime: Number.POSITIVE_INFINITY,
	// Nothing is kept once the page is left: coming back reads it again, with
	// what was saved since.
	gcTime: 0,
	component: MediaEditorPage,
});

function MediaEditorPage() {
	const { internalUserId, browserPlugins, template, billing } = Route.useLoaderData();
	return (
		<div className="max-w-[100vw] overflow-x-hidden h-[100dvh] flex flex-col bg-gray-1">
			<BrowserPluginsMeta on={browserPlugins} />
			{/*
			  Dark like the guest page: the body is white, and a load that stalls
			  on a phone looked like a blank white screen until the editor painted.
			  Fixed `h-[100dvh]` + inner `min-h-0 overflow-hidden` so the editor
			  fills the viewport and the timeline docks to the last pixel.
			  `dvh` (not `vh`) excludes iframe chrome. Internal panels scroll;
			  descendants use `min-h-0` so this does not clip the way
			  `h-screen overflow-hidden` did in 4ee9add.
			*/}
			<div className="flex-1 min-h-0 flex flex-col overflow-hidden">
				<OpenReelEditorHost
					templateId={template.id}
					templateName={template.name}
					isBuiltin={template.isBuiltin}
					isOwned={template.isOwned}
					initialEdit={template.edit as Record<string, unknown>}
					initialUpdatedAt={template.updatedAt}
					origin={template.origin}
					context={buildEditorContext(internalUserId)}
					entitled={billing.entitled}
					entitledVia={billing.entitledVia}
					currentProductId={billing.currentProductId}
					canConnectSocial={billing.canConnectSocial}
					capabilities={billing.capabilities}
				/>
			</div>
		</div>
	);
}

function buildEditorContext(userId: string): MediaEditorContext {
	return {
		templatesApiBase: "/api/editor/shotstack-templates",
		templatesApiQuery: "",
		browserRenderUrl: "/api/editor/shotstack/browser-render",
		browserRenderFields: {},
		editorUrlPrefix: "/app/media/editor",
		backUrl: "/app/media",
		resolveUploadTargetUrl: "/api/editor/shotstack/resolve-upload-target",
		thumbnailUploadUrl: "/api/editor/shotstack-templates/:id/thumbnail",
		imageUploadUrl: "/api/editor/shotstack-templates/upload-image",
		videoUploadUrl: "/api/editor/shotstack-templates/upload-video",
		presignedUploadUrl: "/api/editor/shotstack/presigned-upload",
		confirmUploadUrl: "/api/editor/shotstack/confirm-upload",
		projectMediaUrl: "/api/library/media",
		userId,
		ghlLocationsUrl: "/api/ghl/locations/mine",
		ghlBrowseUrl: "/api/ghl/media/browse",
		ghlBrowseSharedUrl: "/api/ghl/media/browse-shared",
		mediaSearchUrl: "/api/media/search",
	};
}
