import { createFileRoute } from "@tanstack/react-router";
import { getLoginPage, LoginPage, loginSearch } from "@/src/screens/login";

/** /login: the sign-in page (src/screens/login.tsx). */
export const Route = createFileRoute("/login")({
	validateSearch: loginSearch,
	loaderDeps: ({ search }) => search,
	loader: ({ deps }) => getLoginPage({ data: deps }),
	component: LoginRoute,
});

function LoginRoute() {
	return <LoginPage data={Route.useLoaderData()} />;
}
