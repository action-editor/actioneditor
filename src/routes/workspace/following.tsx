import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useTranslations } from "use-intl";
import { FollowingEditor } from "@/app/(workspace)/workspace/following/following-editor";
import { requireExperienceContext } from "@/lib/experience/context";
import { listFollowingWithJoins } from "@/lib/queries/following";
import { getServiceSupabase } from "@/lib/supabase/service";

/** /app/following: the people the account follows, and the platforms an account of theirs can be on. */
const getFollowing = createServerFn({ method: "GET" }).handler(async () => {
	const { internalUserId } = await requireExperienceContext();
	const supabase = getServiceSupabase();

	const [listResult, platformsResult] = await Promise.all([
		listFollowingWithJoins(supabase, internalUserId).catch(() => null),
		supabase.from("platforms").select("id, name, slug").order("name", { ascending: true }),
	]);

	return {
		// Null when the list could not be read.
		list: listResult,
		platforms: (platformsResult.data ?? []).map((p) => ({
			id: p.id as string,
			name: p.name as string,
			slug: p.slug as string,
		})),
	};
});

export const Route = createFileRoute("/workspace/following")({
	loader: () => getFollowing(),
	component: FollowingPage,
});

function FollowingPage() {
	const t = useTranslations("research.contacts");
	const { list, platforms } = Route.useLoaderData();

	if (!list) {
		return <p className="text-3 text-red-11">{t("loadFailed")}</p>;
	}

	return <FollowingEditor initialList={list} platforms={platforms} />;
}
