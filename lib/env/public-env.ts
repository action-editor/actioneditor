/**
 * `PUBLIC_*` values handed to the browser when the page is served, not
 * written into the bundle when it is built.
 *
 * On HighLevel AI Studio the secrets an install enters reach the server only
 * ("they never reach the browser") and not the build. So that build
 * (`AE_RUNTIME_PUBLIC_ENV=1`, vite.config.mts) turns every browser read of
 * `process.env.X` into a read of {@link PUBLIC_ENV_GLOBAL}, which the root
 * document fills from the server's environment before any of the app's
 * scripts run (src/routes/__root.tsx). Every other build writes the values
 * in as before, and the global is unused there.
 *
 * Only `PUBLIC_*` names are ever handed over.
 */

export const PUBLIC_ENV_GLOBAL = "__AE_PUBLIC_ENV__";

/** The public names and values in `env`, sorted so the server and browser write the same text. */
export function publicEnvSnapshot(env: Record<string, string | undefined>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const name of Object.keys(env).sort()) {
		const value = env[name];
		if (name.startsWith("PUBLIC_") && typeof value === "string") out[name] = value;
	}
	return out;
}

/** The inline script that sets the global: JSON with `<` escaped so a value cannot close the tag. */
export function publicEnvScript(values: Record<string, string>): string {
	const json = JSON.stringify(values).replace(/[<\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
	return `globalThis.${PUBLIC_ENV_GLOBAL}=Object.assign(globalThis.${PUBLIC_ENV_GLOBAL}||{},${json});`;
}
