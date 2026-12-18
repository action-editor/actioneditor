import { notFound } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { hostEditorOpen } from "@/lib/site/settings";

/**
 * The host pages (/host/editor, /host/check) are not found until the site's
 * owner switches them on
 * (/admin → Site → Other apps, the hostEditor site setting).
 */
export const requireHostSurface = createServerFn({ method: "GET" }).handler(async () => {
	if (!(await hostEditorOpen())) throw notFound();
	return null;
});
