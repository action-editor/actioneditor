import { createServerOnlyFn } from "@tanstack/react-start";
import { siteName } from "@/lib/site/name";

/**
 * The product name the shared pages (/plan, /social, /ugc) show and put in
 * their titles: the site's own name. Server only: call it from a server function.
 */
export const requestBrandName = createServerOnlyFn((): string => siteName());
