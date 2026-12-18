import { siteSettings } from "@/lib/site/settings";

/** The site's name: the operator's choice, else the app's name. */
export function siteName(env: Record<string, string | undefined> = process.env): string {
	return siteSettings().name || env.PUBLIC_APP_NAME?.trim() || "Action Editor";
}
