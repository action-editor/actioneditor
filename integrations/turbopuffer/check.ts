/**
 * The setup page's "Test connection" for the search store: ask turbopuffer
 * whether the key this install holds is accepted, by listing one namespace.
 * Reads nothing of anybody's and writes nothing. The answer never holds a key.
 * Server only.
 */

type Env = Record<string, string | undefined>;
type Check = { ok: boolean; detail: string; code?: string; values?: Record<string, string | number> };

/** The region requests go to: the one set, else the default lib/source/store/turbopuffer.ts uses. */
export function turbopufferRegion(env: Env = process.env): string {
	return (env.TURBOPUFFER_REGION ?? "").trim() || "aws-us-east-1";
}

export async function checkTurbopufferSetup(opts: { env?: Env; fetch?: typeof fetch } = {}): Promise<Check> {
	const env = opts.env ?? process.env;
	const key = (env.TURBOPUFFER_API_KEY ?? "").trim();
	if (!key) return { ok: false, code: "turbopufferNotSet", detail: "TURBOPUFFER_API_KEY is not set." };
	const region = turbopufferRegion(env);
	// A region is a host name part: anything else would send the key somewhere it was not meant for.
	if (!/^[a-z0-9-]{3,40}$/.test(region)) return { ok: false, code: "turbopufferBadRegion", values: { region }, detail: `"${region}" is not a turbopuffer region.` };
	try {
		const res = await (opts.fetch ?? fetch)(`https://${region}.turbopuffer.com/v1/namespaces?page_size=1`, {
			headers: { Authorization: `Bearer ${key}` },
			cache: "no-store",
			signal: AbortSignal.timeout(8000),
		});
		if (res.ok) return { ok: true, code: "turbopufferAccepted", values: { region }, detail: `turbopuffer accepted the key in ${region}.` };
		return { ok: false, code: "turbopufferRefused", values: { status: res.status, region }, detail: `turbopuffer refused the key in ${region} (${res.status}). It needs to read, write and list.` };
	} catch (err) {
		return { ok: false, detail: err instanceof Error ? err.message : "turbopuffer could not be reached.", ...(err instanceof Error ? {} : { code: "turbopufferUnreachable" }) };
	}
}
