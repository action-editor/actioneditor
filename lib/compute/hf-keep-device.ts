/**
 * "Keep a copy in my Hugging Face bucket" for a Hugging Face sign-in kept in this browser (a guest's
 * always; lib/compute/device.ts). The account's own switch is on our server (store.ts setHfKeepCopy);
 * this is the same, done by the tab with the token in this browser's key vault, which never reaches
 * our server: the tab makes the bucket (the Hub answers our sites, tested 2026-12-09), and the studio
 * Space saves each job into it with the same token (hf-studio-runner.ts).
 *
 * Browser only.
 */

import { type ComputeVault, getDeviceComputeSecrets, listDeviceComputeConnections, setDeviceComputeFields } from "./device";
import { ensureHfKeepBucket } from "./hf-bucket";
import { hfCanKeepCopy, hfKeepBucketName } from "./hf-studio";

type FetchLike = typeof fetch;

export type DeviceKeepResult = { ok: true; bucket: string } | { ok: false; code: "not_connected" | "needs_scope" | "bucket"; message: string };

/** Turns keeping on: makes (or finds) the bucket with this browser's token and keeps its name. */
export async function turnOnDeviceKeepCopy(
	vault: ComputeVault,
	opts: { hfClientId: string | null },
	fetchImpl: FetchLike = (url, init) => fetch(url, init),
): Promise<DeviceKeepResult> {
	const connection = listDeviceComputeConnections().find((c) => c.provider === "huggingface");
	if (!connection) return { ok: false, code: "not_connected", message: "Connect Hugging Face first." };
	if (!hfCanKeepCopy(connection)) {
		return { ok: false, code: "needs_scope", message: "This Hugging Face sign-in may not create a bucket. Sign in again and allow creating repositories." };
	}
	const namespace = connection.account?.name;
	if (!namespace) return { ok: false, code: "not_connected", message: "Hugging Face did not say which account this is. Connect it again." };
	const secrets = await getDeviceComputeSecrets(vault, "huggingface");
	const token = secrets?.accessToken ?? secrets?.token;
	if (!token) return { ok: false, code: "not_connected", message: "Unlock your key vault, or connect Hugging Face again." };
	const made = await ensureHfKeepBucket(
		{ token, namespace, name: hfKeepBucketName(connection.method === "oauth" ? opts.hfClientId : null), prefer: connection.fields.bucket },
		fetchImpl,
	);
	if (!made.ok) return { ok: false, code: "bucket", message: made.message };
	setDeviceComputeFields("huggingface", { keepCopy: "1", bucket: made.bucket, keepCopyError: null });
	return { ok: true, bucket: made.bucket };
}

/** A job finished without its copy: keeping turns off, with the reason for the card. */
export function failDeviceKeepCopy(message: string): void {
	setDeviceComputeFields("huggingface", { keepCopy: null, keepCopyError: message.slice(0, 300) });
}
