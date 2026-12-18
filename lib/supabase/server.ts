import { createServerClient } from "@supabase/ssr";
import { cookies } from "@/src/web/request";

export async function createClient() {
	const cookieStore = await cookies();

	return createServerClient(
		process.env.PUBLIC_SUPABASE_URL!,
		process.env.PUBLIC_SUPABASE_ANON_KEY!,
		{
			cookies: {
				getAll() {
					return cookieStore.getAll();
				},
				setAll(cookiesToSet) {
					try {
						cookiesToSet.forEach(({ name, value, options }) =>
							cookieStore.set(name, value, options),
						);
					} catch {
						// Server Components can't set cookies; Proxy handles this
					}
				},
			},
		},
	);
}
