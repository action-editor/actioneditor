import { createFileRoute, redirect } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useTranslations } from "use-intl";
import { GhlGate } from "@/app/(embeds)/ext/ghl-gate";
import { BLANK_TEMPLATE_EDIT } from "@/lib/editor/session";
import { requireGhlEditorSession } from "@/lib/ghl/editor-session";
import { ghlContextQs } from "@/lib/ghl/ext-helpers";
import { getServiceSupabase } from "@/lib/supabase/service";
import { GhlLoading, ghlContext, ghlSearch } from "@/src/screens/ext";

/**
 * /ext/media: opens the editor on the account's most recent template, making
 * a blank one when there is none. The page itself only shows when that could
 * not be done: the gate (not signed in, not linked to this location, no
 * plan), or the template could not be created.
 */
const openGhlEditor = createServerFn({ method: "GET" })
	.validator((data: { locationId: string; companyId: string; inspiration?: string }) => data)
	.handler(async ({ data }) => {
		const { locationId, companyId } = data;
		const session = await requireGhlEditorSession({ locationId, companyId });
		if (!session.ok) return { gate: session.reason, error: null };

		const qs = ghlContextQs({
			location_id: locationId,
			company_id: companyId,
			inspiration: data.inspiration,
		});
		const supabase = getServiceSupabase();
		const { data: recent } = await supabase
			.from("shotstack_templates")
			.select("id")
			.eq("user_id", session.internalUserId)
			.eq("is_builtin", false)
			.order("updated_at", { ascending: false })
			.limit(1)
			.maybeSingle();

		if (recent?.id) throw redirect({ href: `/ext/media/editor/${recent.id}${qs}` });

		const { data: created, error } = await supabase
			.from("shotstack_templates")
			.insert({
				user_id: session.internalUserId,
				name: "Untitled template",
				edit: BLANK_TEMPLATE_EDIT,
				default_env: "v1",
				is_builtin: false,
			})
			.select("id")
			.single();

		if (error || !created?.id) return { gate: null, error: error?.message ?? null };

		throw redirect({ href: `/ext/media/editor/${created.id}${qs}` });
	});

export const Route = createFileRoute("/ext/media/")({
	validateSearch: ghlSearch,
	loaderDeps: ({ search }) => ({ ...ghlContext(search), inspiration: search.inspiration }),
	loader: ({ deps }) => openGhlEditor({ data: deps }),
	pendingComponent: GhlLoading,
	component: GhlMediaGalleryPage,
});

/** Only reached when the editor could not be opened. */
function GhlMediaGalleryPage() {
	const t = useTranslations("appPages.ghlMedia");
	const { gate, error } = Route.useLoaderData();
	const { locationId, companyId } = Route.useLoaderDeps();
	if (gate) return <GhlGate reason={gate} locationId={locationId} companyId={companyId} />;
	return (
		<div
			style={{
				fontFamily: "var(--font-ui)",
				padding: 24,
				color: "var(--red-11)",
			}}
		>
			{t("createFailed")} {error}
		</div>
	);
}
