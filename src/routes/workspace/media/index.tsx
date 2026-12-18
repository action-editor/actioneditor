import { createFileRoute, redirect } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useTranslations } from "use-intl";
import { BLANK_TEMPLATE_EDIT } from "@/lib/editor/session";
import { requireExperienceContext } from "@/lib/experience/context";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * /app (route /workspace/media)
 *
 * Instead of showing a template gallery, auto-create a blank "scratch"
 * template (or reuse the most recent one) and redirect straight to the
 * editor. Users can load/clone/switch templates from within the editor
 * itself via the ProjectSwitcher.
 */
const openEditor = createServerFn({ method: "GET" })
	.validator((data: { search: string }) => data)
	.handler(async ({ data }) => {
		const { internalUserId } = await requireExperienceContext();
		const supabase = getServiceSupabase();

		// The user's most recently updated template of their own.
		const { data: recent } = await supabase
			.from("shotstack_templates")
			.select("id")
			.eq("user_id", internalUserId)
			.eq("is_builtin", false)
			.order("updated_at", { ascending: false })
			.limit(1)
			.maybeSingle();
		if (recent?.id) throw redirect({ href: `/app/media/editor/${recent.id}${data.search}` });

		// None yet: create a blank one.
		const { data: created, error } = await supabase
			.from("shotstack_templates")
			.insert({
				user_id: internalUserId,
				name: "Untitled template",
				edit: BLANK_TEMPLATE_EDIT,
				default_env: "v1",
				is_builtin: false,
			})
			.select("id")
			.single();
		if (error || !created?.id) return { error: error?.message ?? null };

		throw redirect({ href: `/app/media/editor/${created.id}${data.search}` });
	});

export const Route = createFileRoute("/workspace/media/")({
	// A guest who just signed up arrives with `from=guest&project=<local id>`;
	// the editor reads those to offer "Save to my account". Every text
	// parameter is passed on.
	loaderDeps: ({ search }) => {
		const query = new URLSearchParams();
		for (const [key, value] of Object.entries(search as Record<string, unknown>)) {
			if (typeof value === "string") query.set(key, value);
		}
		return { search: query.size > 0 ? `?${query}` : "" };
	},
	loader: ({ deps }) => openEditor({ data: deps }),
	component: CreateFailed,
});

/** Only reached when the blank template could not be created. */
function CreateFailed() {
	const t = useTranslations("editorMisc.mediaPage");
	const { error } = Route.useLoaderData();
	return (
		<div className="flex flex-col items-center justify-center h-[50vh] gap-4">
			<p className="text-3 text-red-11">{t("createFailed")}</p>
			<p className="text-2 text-gray-11">{error}</p>
		</div>
	);
}
