import { after } from "@/src/web/http";
import { settleFromWebhook } from "@/lib/generators/external-job-http";

/**
 * Where a vendor (HeyGen, Higgsfield) calls when a generation on a person's own account
 * changes state. The token in the address belongs to one job and is the only thing read:
 * a delivery makes the server ask the vendor, with the starter's key, where that job stands
 * (lib/generators/external-job.ts). A forged or repeated delivery can do no more than that.
 *
 * Every method answers 200 at once, whatever the token, so a vendor never retries and a
 * guess learns nothing. The settle runs after the answer, inside this function's time.
 */

// A finished job's files are copied here.
export const maxDuration = 300;

const OK = { "Cache-Control": "no-store" };

async function handle(_request: Request, { params }: { params: Promise<{ token: string }> }): Promise<Response> {
	const { token } = await params;
	after(() => settleFromWebhook(token));
	return Response.json({ ok: true }, { headers: OK });
}

export { handle as GET, handle as POST, handle as PUT, handle as PATCH };
