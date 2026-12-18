import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { SetTourClient } from "@/src/browser-only";
import { headFromMetadata } from "@/src/web/metadata";
import { getTranslations } from "@/src/web/intl-server";

/** /set/<set id>: a set's shared tour. The client component reads the set from the API, which decides who may see it. */
const getSetTourTitle = createServerFn({ method: "GET" }).handler(async () => {
	const t = await getTranslations("appPages.metadata");
	return { title: t("setTourTitle") };
});

export const Route = createFileRoute("/set/$setId")({
	loader: () => getSetTourTitle(),
	// Shared by link only: kept out of search engines.
	head: ({ loaderData }) =>
		headFromMetadata({ title: loaderData?.title, robots: { index: false, follow: false } }),
	component: SetTourPage,
});

function SetTourPage() {
	const { setId } = Route.useParams();
	return <SetTourClient setId={setId} />;
}
