import { McpRelayMount, OpenReelEditorHost } from "@/src/browser-only";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { GhlGate } from "@/app/(embeds)/ext/ghl-gate";
import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import { originOf } from "@/lib/bulk-generate/lineage";
import { loadEditorBilling } from "@/lib/editor/billing";
import { getTemplateByIdForUser } from "@/lib/editor/template-routes";
import { requireGhlEditorSession } from "@/lib/ghl/editor-session";
import { ghlContextQs } from "@/lib/ghl/ext-helpers";
import { getGhlLocationActivation } from "@/lib/ghl/location-activation";
import type { Json } from "@/src/json";
import { GhlLoading, ghlContext, ghlSearch } from "@/src/screens/ext";

/** /ext/media/editor/<template id>: the editor inside HighLevel, on one of the account's templates. */
const getGhlEditorPage = createServerFn({ method: "GET" })
	.validator((data: { templateId: string; locationId: string; companyId: string }) => data)
	.handler(async ({ data }) => {
		const { locationId, companyId } = data;
		const session = await requireGhlEditorSession({ locationId, companyId });
		if (!session.ok) return { ok: false as const, reason: session.reason };

		const internalUserId = session.internalUserId;
		const [res, billing, activation] = await Promise.all([
			getTemplateByIdForUser(internalUserId, data.templateId),
			loadEditorBilling(internalUserId),
			getGhlLocationActivation(locationId),
		]);
		const row = res.ok ? res.data : null;
		if (!row?.edit || typeof row.edit !== "object") throw notFound();

		return {
			ok: true as const,
			internalUserId,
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
			activation,
		};
	});

export const Route = createFileRoute("/ext/media/editor/$templateId")({
	validateSearch: ghlSearch,
	loaderDeps: ({ search }) => ghlContext(search),
	loader: ({ params, deps }) => getGhlEditorPage({ data: { templateId: params.templateId, ...deps } }),
	// The editor holds the template from here on and saves it itself. Reading
	// it again behind its back (on a later navigation within the page) would
	// hand it an older copy.
	staleTime: Number.POSITIVE_INFINITY,
	// Nothing is kept once the page is left: coming back reads it again, so a
	// person the gate sent to Settings gets the editor after signing in there.
	gcTime: 0,
	pendingComponent: GhlLoading,
	component: GhlMediaEditorPage,
});

function GhlMediaEditorPage() {
	const data = Route.useLoaderData();
	const { locationId, companyId } = Route.useLoaderDeps();
	const { inspiration } = Route.useSearch();
	if (!data.ok) return <GhlGate reason={data.reason} locationId={locationId} companyId={companyId} />;

	const { internalUserId, template, billing, activation } = data;
	const context = buildGhlEditorContext({
		locationId,
		companyId,
		userId: internalUserId,
		inspiration,
		ghlActivation: activation,
	});

	return (
		<div
			className="h-full flex flex-col overflow-hidden"
			style={{
				margin: "0",
				padding: "0",
				fontFamily: "var(--font-ui)",
			}}
		>
			<McpRelayMount internalUserId={internalUserId} enabled />
			<div className="flex-1 min-h-0 flex flex-col overflow-hidden">
				<OpenReelEditorHost
					templateId={template.id}
					templateName={template.name}
					isBuiltin={template.isBuiltin}
					isOwned={template.isOwned}
					initialEdit={template.edit as Record<string, unknown>}
					initialUpdatedAt={template.updatedAt}
					origin={template.origin}
					context={context}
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

function buildGhlEditorContext({
	locationId,
	companyId,
	userId,
	inspiration,
	ghlActivation,
}: {
	locationId: string;
	companyId: string;
	userId: string;
	inspiration?: string;
	ghlActivation: { needed: boolean; installUrl: string | null } | null;
}): MediaEditorContext {
	const qs = ghlContextQs({
		location_id: locationId,
		company_id: companyId,
		inspiration,
	});
	// The HighLevel routes scope by the cookie's user and this location.
	const apiQs = new URLSearchParams();
	if (locationId) apiQs.set("locationId", locationId);
	if (companyId) apiQs.set("companyId", companyId);
	const query = apiQs.toString();
	const browserRenderFields: Record<string, string> = {};
	if (locationId) browserRenderFields.locationId = locationId;
	if (companyId) browserRenderFields.companyId = companyId;
	return {
		templatesApiBase: "/api/ghl/shotstack-templates",
		templatesApiQuery: query,
		browserRenderUrl: "/api/ghl/shotstack/browser-render",
		browserRenderFields,
		editorUrlPrefix: "/ext/media/editor",
		backUrl: `/ext/media${qs}`,
		thumbnailUploadUrl: "/api/ghl/shotstack-templates/:id/thumbnail",
		imageUploadUrl: "/api/ghl/shotstack-templates/upload-image",
		videoUploadUrl: "/api/ghl/shotstack-templates/upload-video",
		presignedUploadUrl: "/api/ghl/shotstack/presigned-upload",
		confirmUploadUrl: "/api/ghl/shotstack/confirm-upload",
		resolveUploadTargetUrl: "/api/ghl/shotstack/resolve-upload-target",
		projectMediaUrl: "/api/library/media",
		userId,
		ghlLocationsUrl: "/api/ghl/locations/mine",
		ghlBrowseUrl: "/api/ghl/media/browse",
		ghlBrowseSharedUrl: "/api/ghl/media/browse-shared",
		mediaSearchUrl: "/api/media/search",
		ghlActivation,
	};
}
