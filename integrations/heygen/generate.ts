/**
 * The network half of generating at HeyGen: send what requests.ts builds, and ask where a job
 * stands. A rendering job cannot be cancelled at HeyGen ("Jobs run to completion once
 * submitted"), so there is no cancel here.
 */
import {
	type ExternalStatus,
	type FetchLike,
	ProviderError,
	type ProviderGenRequest,
	type ProviderSecrets,
	type ProviderSubmitContext,
} from "@/lib/generators/types";
import { heygenData, type Json, list, obj, seg, str } from "./client";
import { engineLabel } from "./models";
import { buildRequest, familyOf, MODEL, parseStatus, statusPath, templateIdOf } from "./requests";

const invalid = (message: string, status?: number) => new ProviderError("invalid_request", message, status);

/**
 * Read the chosen look before paying for a render: HeyGen accepts a request for an engine the
 * look does not support and fails it later. A look that cannot be read (a key with no
 * avatars:read, a slow answer) is not checked; the render request then says what is wrong.
 */
async function checkLook(input: Record<string, unknown>, wantsVoice: boolean, secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<void> {
	const lookId = typeof input.avatar === "string" ? input.avatar.trim() : "";
	if (!lookId) return;
	let look: Json;
	try {
		look = obj(await heygenData(secrets, { path: `/v3/avatars/looks/${seg(lookId)}` }, fetchImpl));
	} catch (err) {
		if (err instanceof ProviderError && err.code === "not_found") throw invalid("HeyGen has no avatar look with that id. Pick the avatar again.", 404);
		if (err instanceof ProviderError && err.code === "bad_key") throw err;
		return;
	}
	const status = str(look.status);
	if (status && status !== "completed") throw invalid(`This avatar is not ready at HeyGen yet (${status.replace(/_/g, " ")}).`);

	const engines = list(look.supported_api_engines).filter((e): e is string => typeof e === "string");
	const chosen = typeof input.engine === "string" && input.engine.trim() ? input.engine.trim() : "";
	// With no engine named, HeyGen uses Avatar IV.
	if (engines.length > 0 && !engines.includes(chosen || "avatar_iv")) {
		const works = engines.map(engineLabel).join(", ");
		throw invalid(chosen ? `This avatar does not work with ${engineLabel(chosen)}. It works with: ${works}.` : `Choose an engine for this avatar. It works with: ${works}.`);
	}
	const hasVoice = typeof input.voice === "string" && input.voice.trim() !== "";
	if (wantsVoice && !hasVoice && !str(look.default_voice_id)) throw invalid("This avatar has no default voice. Choose a voice.");
}

export async function submit(
	req: ProviderGenRequest,
	secrets: ProviderSecrets,
	ctx: ProviderSubmitContext,
	fetchImpl?: FetchLike,
): Promise<{ requestId: string }> {
	if (!familyOf(req.model)) throw new ProviderError("unsupported", "HeyGen has no model called that here.");
	const input = req.input && typeof req.input === "object" ? req.input : {};

	let template: Json | undefined;
	const templateId = templateIdOf(req.model);
	if (templateId) template = obj(await heygenData(secrets, { path: `/v3/templates/${seg(templateId)}` }, fetchImpl));
	// Build first: a request that cannot be sent should cost no call.
	const built = buildRequest(req, ctx, { template });
	if (req.model === MODEL.avatarVideo || req.model === MODEL.avatarAudio) {
		await checkLook(input, req.model === MODEL.avatarVideo, secrets, fetchImpl);
	}

	const data = obj(await heygenData(secrets, built.call, fetchImpl));
	const requestId = built.idFrom(data);
	// Sent with an idempotency key, so trying again returns this same job and is not charged twice.
	if (!requestId) throw new ProviderError("unavailable", "HeyGen took the request but sent no id for it. Try again.");
	return { requestId };
}

export async function poll(requestId: string, secrets: ProviderSecrets, hint: { model: string }, fetchImpl?: FetchLike): Promise<ExternalStatus> {
	const family = familyOf(hint.model);
	if (!family) throw new ProviderError("unsupported", "HeyGen has no model called that here.");
	const data = obj(await heygenData(secrets, { path: statusPath(family, requestId) }, fetchImpl));
	return parseStatus(family, data);
}
