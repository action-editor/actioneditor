/**
 * lib/mcp/tools/ai-models.ts — Server-runtime MCP tools for listing local AI
 * models and choosing which model each task category uses. Preferences persist
 * per-device in device_ai_preferences (same store as
 * /api/user/device-ai-preferences and the AI Models settings panel). The chosen
 * model is actually loaded/run in the connected browser (BrowserLLMEngine).
 */

import { DEFAULT_TALKING_VOICE_ID } from "@/lib/avatar/voice";
import {
	assertClonedVoiceAccess,
	ClonedVoiceAccessError,
	listAccessibleClonedVoices,
	parseCloneVoiceId,
} from "@/lib/tts/cloned-voice-access";
import { listGeneratePromptHistory } from "@/lib/image/generate-history";
import { generateInviteToken } from "@/lib/auth/invite-token";
import { getModelById, MODEL_CATALOG } from "@/lib/llm/backends/model-catalog";
import { isOwnModelId } from "@/lib/llm/backends/own-models";
import {
	getCompatibleModels,
	resolveModelForTask,
	TASK_CATEGORIES,
	type TaskCategory,
} from "@/lib/llm/backends/task-model-registry";
import { detectScriptLang, kokoroVoiceLang } from "@/lib/speech/script-lang";
import { planTranslation } from "@/lib/browser-ai/translate-models";
import { isMachineTranslateJob, machineTranslateArgs, TRANSLATE_TOOL } from "@/lib/fleet/machine-translate";
import { translateOnFleet } from "@/lib/translate/on-fleet";
import { hasWorkflowKeyArg, isHouseKeyRef, workflowKeyNote, workflowKeyRef } from "@/lib/llm/own-keys/job-tools";
import { siteName } from "@/lib/site/name";
import { getVoicePreviewUrl } from "@/lib/tts/voice-previews";
import {
	KOKORO_LANGUAGES,
	KOKORO_VOICES,
} from "@/packages/actioneditor-editor/editor/inspector/tts-constants";
import { dispatchBrowserJob, dispatchWithinClientWindow, getActiveDeviceForUser, tabCanRunTool, userBrowserAiPreference } from "../relay";
import { parseThreeWay, translateOrder } from "../where-work-runs";
import { McpToolError, optString, reqString, type ToolDef } from "../types";
import { revokeOrThrow, shareMcpError } from "@/lib/mcp/share-errors";
import { SHARE_SPECS } from "@/lib/share/revoke";

const DEFAULT_VOICE_ID = DEFAULT_TALKING_VOICE_ID;

const VALID_CATEGORIES = TASK_CATEGORIES.map((c) => c.id) as string[];

/** The local AI media toggles as stored in `browser_ai` (lib/browser-ai/browser-ai-preference.ts). */
function localMediaToggles(browserAi: unknown): { localImages: "on" | "off"; localVideos: "on" | "off" } {
	const r = browserAi && typeof browserAi === "object" ? (browserAi as Record<string, unknown>) : {};
	return {
		localImages: r.localImages === "off" ? "off" : "on",
		localVideos: r.localVideos === "off" ? "off" : "on",
	};
}

function toggleArg(args: Record<string, unknown>, key: "localImages" | "localVideos"): "on" | "off" | undefined {
	const v = args[key];
	if (v === undefined || v === null) return undefined;
	if (v === "on" || v === true) return "on";
	if (v === "off" || v === false) return "off";
	throw new McpToolError(`${key} must be "on" or "off"`, 400);
}

/**
 * A remote caller has no way to read the browser's persistent device id, so an
 * omitted deviceId means "the device I'm using" — their most recently-seen tab.
 */
async function resolveDeviceId(
	args: Record<string, unknown>,
	userId: string,
): Promise<string> {
	const explicit =
		typeof args.deviceId === "string" ? args.deviceId.trim() : "";
	if (explicit) return explicit;
	const active = await getActiveDeviceForUser(userId);
	if (!active) {
		throw new McpToolError(
			"No known device for this account. Open the app in a browser once, then retry.",
			409,
		);
	}
	return active;
}

/** A script short enough for the tab's opus-mt / M2M100 pass; longer ones go to a box first (the same models there). */
export const TAB_TRANSLATE_MAX_CHARS = 2000;

/**
 * Translate in the user's own tab when a connected desktop can hold the pair's
 * model and the script is short, otherwise on a fleet box with the same models; each is
 * the other's fallback. The `translateInBrowser` preference (Settings → AI
 * Models) can put either first. Throws a 503 when neither answered.
 */
/**
 * The translator for a call a HighLevel workflow stamped with its scope's own AI key
 * (`__workflowKey`, lib/llm/own-keys/job-tools.ts): the same code the workflow's own Translate
 * action uses. Throws when the stamp was not signed here for this account, and when the key
 * fails (with `workflowKeyNote`): such a call is never answered another way. Never through this
 * site's own key: a paid translation is the Translate action's, which counts what it asks.
 */
async function workflowKeyTranslator(
	args: Record<string, unknown>,
	ctx: { userId: string; supabase: unknown },
): Promise<(text: string, source: string, target: string) => Promise<string>> {
	const ref = workflowKeyRef(args, ctx.userId);
	if (!ref) {
		throw new McpToolError(
			`The AI key connected for this HighLevel workflow could not be used. Check it in ${siteName()}'s HighLevel settings, then run the step again.`,
			409,
		);
	}
	if (isHouseKeyRef(ref)) {
		throw new McpToolError("A paid translation is made by the workflow's own Translate text step, not by a saved call. Nothing was translated and nothing was charged.", 403);
	}
	// Loaded here, not at the top: the integration's actions reach back into the tool list.
	const { translateWithKey, workflowKeyLabel } = await import("@/integrations/highlevel-workflows");
	return async (text, source, target) => {
		try {
			return await translateWithKey(ctx.supabase as never, ref, text, target, source);
		} catch (err) {
			const code = (err as { code?: unknown } | null)?.code;
			const known = typeof code === "string" ? code : "unavailable";
			throw new McpToolError(workflowKeyNote(known, workflowKeyLabel(ref), siteName()), known === "rate_limited" ? 429 : 502);
		}
	};
}

async function translateWhereItFits(input: {
	text: string;
	source: string;
	target: string;
	userId: string;
	/** Set when the caller can take a poll handle in place of the text. */
	keepRunning?: (work: Promise<unknown>) => void;
}): Promise<string | { status: "running"; jobId: string }> {
	const { text, source, target, userId, keepRunning } = input;
	const tabOk =
		planTranslation(source, target) !== null &&
		(await tabCanRunTool(userId, "translate").catch(() => false));
	const inTab = async (): Promise<string | { status: "running"; jobId: string }> => {
		const job = {
			userId,
			tool: "translate",
			args: { text, source, target, preferContainer: false },
		};
		const out = (await (keepRunning
			? dispatchWithinClientWindow(job, keepRunning)
			: dispatchBrowserJob(job))) as { text?: unknown; status?: unknown; jobId?: unknown } | null;
		// A first load of the tab's model outlasts the client's patience.
		if (out?.status === "running" && typeof out.jobId === "string") {
			return out as { status: "running"; jobId: string };
		}
		const got = out && typeof out.text === "string" ? out.text.trim() : "";
		if (!got) throw new Error("The tab returned no translation.");
		return got;
	};
	const onBox = () => translateOnFleet({ text, source, target, userId });
	const preference = parseThreeWay(await userBrowserAiPreference(userId, "translateInBrowser").catch(() => undefined));
	const order = translateOrder({ preference, tabOk, textLength: text.length, maxTabChars: TAB_TRANSLATE_MAX_CHARS }).map(
		(where) => (where === "tab" ? inTab : onBox),
	);
	let last: unknown = null;
	for (const attempt of order) {
		try {
			return await attempt();
		} catch (e) {
			last = e;
		}
	}
	throw new McpToolError(last instanceof Error ? last.message : "Translation failed", 503);
}

export const aiModelTools: ToolDef[] = [
	{
		name: "ai_list_models",
		description:
			"List the available local (in-browser) AI models and the task categories (clipping, contentWriting, svgGraphics) they can be assigned to, plus which model is compatible with each category. Browser-tab models are UNMETERED — text, speech, transcription, and in-tab image/video rendering consume no credits. Mesh / Wan / compose / upscale run on a Clore GPU box (occupy with worker_use + preferContainer); Salad is keep-alive / image name. Optional ShotStack cloud render is BYOK, not an MCP tool.",
		runtime: "server",
		inputSchema: { type: "object", properties: {} },
		outputSchema: {
			type: "object",
			properties: {
				models: {
					type: "array",
					items: {
						type: "object",
						properties: {
							id: { type: "string" },
							label: { type: "string" },
							backend: { type: "string" },
							sizeLabel: { type: ["string", "null"] },
							parameterCount: { type: ["number", "string", "null"] },
							recommended: { type: "boolean" },
							svgCapable: { type: "boolean" },
						},
						required: ["id", "label", "backend"],
						additionalProperties: true,
					},
				},
				taskCategories: {
					type: "array",
					items: {
						type: "object",
						properties: {
							id: { type: "string" },
							label: { type: "string" },
							description: { type: "string" },
							defaultModelId: { type: ["string", "null"] },
							compatibleModelIds: { type: "array", items: { type: "string" } },
						},
						required: ["id", "label", "compatibleModelIds"],
					},
				},
			},
			required: ["models", "taskCategories"],
		},
		async handler() {
			return {
				models: MODEL_CATALOG.filter((m) => !m.workerOnly).map((m) => ({
					id: m.id,
					label: m.label,
					backend: m.backend,
					sizeLabel: m.sizeLabel,
					parameterCount: m.parameterCount,
					recommended: m.recommended ?? false,
					svgCapable: m.svgCapable ?? false,
				})),
				taskCategories: TASK_CATEGORIES.map((c) => ({
					id: c.id,
					label: c.label,
					description: c.description,
					defaultModelId: c.defaultModelId,
					compatibleModelIds: getCompatibleModels(c.id).map((m) => m.id),
				})),
			};
		},
	},
	{
		name: "ai_get_model_preferences",
		description:
			"Read the current per-task local AI model preferences. Defaults to the caller's most recently-seen browser; pass deviceId only to target a different device.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				deviceId: {
					type: "string",
					description:
						"Optional. Defaults to the most recently-seen browser for this account.",
				},
			},
		},
		outputSchema: {
			type: "object",
			properties: {
				deviceId: { type: "string" },
				taskModelPreferences: { type: "object", additionalProperties: true },
				resolved: { type: "object", additionalProperties: true },
				localImages: { type: "string", enum: ["on", "off"] },
				localVideos: { type: "string", enum: ["on", "off"] },
			},
			required: ["deviceId", "taskModelPreferences", "resolved", "localImages", "localVideos"],
		},
		async handler(args, ctx) {
			const deviceId = await resolveDeviceId(args, ctx.userId);
			const { data, error } = await ctx.supabase
				.from("device_ai_preferences")
				.select("task_model_preferences, browser_ai")
				.eq("user_id", ctx.userId)
				.eq("device_id", deviceId)
				.maybeSingle();
			if (error) throw new McpToolError(error.message, 500);
			const prefs =
				(data?.task_model_preferences as Record<string, unknown>) ?? {};
			const resolved: Record<string, unknown> = {};
			for (const cat of TASK_CATEGORIES) {
				const chosen = (prefs[cat.id] as { modelId?: unknown } | undefined)?.modelId;
				resolved[cat.id] = isOwnModelId(chosen)
					? { modelId: chosen, backendId: "wllama", note: "A model the person added in that browser (Settings → AI Models). It is used where its test, or the person, allows it." }
					: resolveModelForTask(cat.id, prefs as never);
			}
			return { deviceId, taskModelPreferences: prefs, resolved, ...localMediaToggles(data?.browser_ai) };
		},
	},
	{
		name: "ai_set_model_for_task",
		description:
			"Choose which local AI model a task category uses (clipping, contentWriting, or svgGraphics), or set localImages / localVideos (AI pictures and videos for slides made in the user's browser; off composes the slide with a plate). Persists per-device and shows up in Settings > AI Models; the model loads in the connected browser. Defaults to the caller's most recently-seen browser.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				deviceId: {
					type: "string",
					description:
						"Optional. Defaults to the most recently-seen browser for this account.",
				},
				category: {
					type: "string",
					enum: ["clipping", "contentWriting", "svgGraphics"],
				},
				modelId: {
					type: "string",
					description: "A model id from ai_list_models",
				},
				localImages: { type: "string", enum: ["on", "off"] },
				localVideos: { type: "string", enum: ["on", "off"] },
			},
			required: [],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				deviceId: { type: "string" },
				category: { type: "string" },
				modelId: { type: "string" },
				backendId: { type: "string" },
				localImages: { type: "string", enum: ["on", "off"] },
				localVideos: { type: "string", enum: ["on", "off"] },
			},
			required: ["ok", "deviceId"],
		},
		async handler(args, ctx) {
			const deviceId = await resolveDeviceId(args, ctx.userId);
			const localImages = toggleArg(args, "localImages");
			const localVideos = toggleArg(args, "localVideos");
			if ((localImages || localVideos) && !args.category && !args.modelId) {
				// Only the media toggles: merge them into the browser AI preference.
				const { data: existing } = await ctx.supabase
					.from("device_ai_preferences")
					.select("task_model_preferences, browser_ai")
					.eq("user_id", ctx.userId)
					.eq("device_id", deviceId)
					.maybeSingle();
				const browserAi = {
					...((existing?.browser_ai as Record<string, unknown> | null) ?? {}),
					...(localImages ? { localImages } : {}),
					...(localVideos ? { localVideos } : {}),
				};
				const { error } = await ctx.supabase.from("device_ai_preferences").upsert(
					{
						user_id: ctx.userId,
						device_id: deviceId,
						task_model_preferences: (existing?.task_model_preferences as Record<string, unknown>) ?? {},
						browser_ai: browserAi,
						updated_at: new Date().toISOString(),
					},
					{ onConflict: "user_id,device_id" },
				);
				if (error) throw new McpToolError(error.message, 500);
				return { ok: true, deviceId, ...localMediaToggles(browserAi) };
			}
			const category = reqString(args, "category") as TaskCategory;
			const modelId = reqString(args, "modelId");
			if (!VALID_CATEGORIES.includes(category)) {
				throw new McpToolError(
					`category must be one of: ${VALID_CATEGORIES.join(", ")}`,
					400,
				);
			}
			const model = getModelById(modelId);
			if (!model) throw new McpToolError(`Unknown modelId: ${modelId}`, 400);

			// Ensure the model is compatible with the category (e.g. SVG needs svgCapable).
			const compatible = getCompatibleModels(category).some(
				(m) => m.id === modelId,
			);
			if (!compatible) {
				throw new McpToolError(
					`Model ${modelId} is not compatible with ${category}`,
					400,
				);
			}

			const { data: existing } = await ctx.supabase
				.from("device_ai_preferences")
				.select("task_model_preferences")
				.eq("user_id", ctx.userId)
				.eq("device_id", deviceId)
				.maybeSingle();
			const prefs = {
				...((existing?.task_model_preferences as Record<string, unknown>) ??
					{}),
			};
			prefs[category] = { modelId: model.id, backendId: model.backend };

			const { error } = await ctx.supabase.from("device_ai_preferences").upsert(
				{
					user_id: ctx.userId,
					device_id: deviceId,
					task_model_preferences: prefs,
					updated_at: new Date().toISOString(),
				},
				{ onConflict: "user_id,device_id" },
			);
			if (error) throw new McpToolError(error.message, 500);
			return {
				ok: true,
				deviceId,
				category,
				modelId: model.id,
				backendId: model.backend,
			};
		},
	},
	{
		name: "ai_list_voices",
		description:
			"List TTS voices for narration (editor_add_voiceover) and AI presenters (editor_add_presenter): built-in Kokoro voices plus the caller's account-level Chatterbox clones (owned and shared). Kokoro ids look like 'am_adam' / 'af_heart'; clones use 'clone:{uuid}'. Clones include engine:'chatterbox' and shared:true when shared with you. Most Kokoro voices and saved clones include a stable previewUrl — link those when suggesting voices. Emotion/paralinguistic tags ([laugh], etc.) are NOT supported on clones. For a custom sample line use ai_preview_voice; to create a clone use ai_create_cloned_voice. Read action-editor://skills/choose-a-voice.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				language: {
					type: "string",
					description:
						"Optional BCP-47-ish language code to filter by (e.g. 'en-US', 'en-GB', 'ja', 'zh', 'es', 'fr', 'hi', 'it', 'pt'). Omit for all voices.",
				},
				gender: {
					type: "string",
					enum: ["male", "female"],
					description: "Optional gender filter.",
				},
			},
		},
		outputSchema: {
			type: "object",
			properties: {
				voices: {
					type: "array",
					items: {
						type: "object",
						properties: {
							id: { type: "string" },
							name: { type: "string" },
							gender: { type: "string" },
							language: { type: "string" },
							languageLabel: { type: "string" },
							previewUrl: { type: "string" },
							engine: { type: "string" },
							shared: { type: "boolean" },
							exaggeration: { type: "number" },
						},
						required: ["id", "name", "language"],
					},
				},
				languages: {
					type: "array",
					items: {
						type: "object",
						properties: {
							code: { type: "string" },
							label: { type: "string" },
							flag: { type: "string" },
						},
						required: ["code", "label"],
					},
				},
				defaultVoiceId: { type: "string" },
				count: { type: "number" },
			},
			required: ["voices", "languages", "defaultVoiceId", "count"],
		},
		async handler(args, ctx) {
			const langFilter =
				typeof args.language === "string" && args.language.trim()
					? args.language.trim().toLowerCase()
					: null;
			const genderFilter =
				args.gender === "male" || args.gender === "female" ? args.gender : null;
			const labelByCode = new Map(
				KOKORO_LANGUAGES.map((l) => [l.code.toLowerCase(), l.label]),
			);
			const voices: Array<Record<string, unknown>> = KOKORO_VOICES.filter(
				(v) =>
					(!langFilter || v.language.toLowerCase() === langFilter) &&
					(!genderFilter || v.gender === genderFilter),
			).map((v) => {
				const previewUrl = getVoicePreviewUrl(v.id);
				return {
					id: v.id,
					name: v.name,
					gender: v.gender,
					language: v.language,
					languageLabel:
						labelByCode.get(v.language.toLowerCase()) ?? v.language,
					engine: "kokoro",
					...(previewUrl ? { previewUrl } : {}),
				};
			});

			let defaultVoiceId = DEFAULT_VOICE_ID;
			try {
				const clones = await listAccessibleClonedVoices(
					ctx.supabase,
					ctx.userId,
				);
				const newestOwned = clones.find((c) => !c.shared);
				if (newestOwned) defaultVoiceId = newestOwned.voiceId;
				for (const c of clones) {
					if (langFilter && c.language.toLowerCase() !== langFilter) continue;
					if (genderFilter && c.gender !== genderFilter) continue;
					voices.push({
						id: c.voiceId,
						name: c.name,
						gender: c.gender ?? undefined,
						language: c.language,
						languageLabel:
							labelByCode.get(c.language.toLowerCase()) ?? c.language,
						engine: "chatterbox",
						shared: c.shared,
						exaggeration: c.exaggeration,
						...(c.preview_url ? { previewUrl: c.preview_url } : {}),
					});
				}
			} catch (e) {
				console.warn("[ai_list_voices] Failed to load clones:", e);
			}

			return {
				voices,
				languages: KOKORO_LANGUAGES.map((l) => ({
					code: l.code,
					label: l.label,
					flag: l.flag,
				})),
				defaultVoiceId,
				count: voices.length,
			};
		},
	},
	{
		name: "voice_share",
		description:
			"Owner: add/remove a Chatterbox clone share or mint /cloned-voice-invite/{token}. Pass voiceId as clone:{uuid} or the raw uuid.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				voiceId: { type: "string" },
				userIdentifier: { type: "string" },
				removeShareId: { type: "string", description: "Share id, user id, or email." },
				mintLink: { type: "boolean" },
			},
			required: ["voiceId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const raw = reqString(args, "voiceId");
			const voiceId = parseCloneVoiceId(raw) ?? raw;
			try {
				await assertClonedVoiceAccess(
					ctx.supabase,
					voiceId,
					ctx.userId,
					"owner",
				);
			} catch (e) {
				if (e instanceof ClonedVoiceAccessError) {
					throw new McpToolError(e.message, e.status);
				}
				throw e;
			}
			if (typeof args.removeShareId === "string") {
				const out = await revokeOrThrow(ctx.supabase, SHARE_SPECS.voice, voiceId, args.removeShareId);
				return { ok: true, removedShares: out.removedShares, revokedInvites: out.revokedInvites };
			}
			if (args.mintLink === true) {
				const { data, error } = await ctx.supabase
					.from("cloned_voice_invites")
					.insert({
						voice_id: voiceId,
						role: "user",
						token: generateInviteToken(),
						created_by: ctx.userId,
						expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
					})
					.select("token")
					.single();
				if (error) throw shareMcpError(error, "voice");
				return { ok: true, path: `/cloned-voice-invite/${data.token}` };
			}
			const ident = optString(args, "userIdentifier");
			if (!ident)
				throw new McpToolError("userIdentifier or mintLink is required", 400);
			const { resolveUserIdentifier } = await import("@/lib/share/members");
			const resolved = await resolveUserIdentifier(ctx.supabase, ident);
			if (!resolved.ok) throw new McpToolError(resolved.error, resolved.status);
			const { error } = await ctx.supabase.from("cloned_voice_shares").upsert(
				{
					voice_id: voiceId,
					user_id: resolved.userId,
					role: "user",
					added_by: ctx.userId,
				},
				{ onConflict: "voice_id,user_id" },
			);
			if (error) throw shareMcpError(error, "voice");
			return { ok: true };
		},
	},
	{
		name: "voice_update",
		description:
			"Owner: rename a Chatterbox clone or set stored exaggeration (0–1.5). Pass voiceId as clone:{uuid} or the raw uuid.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				voiceId: { type: "string" },
				name: { type: "string" },
				exaggeration: { type: "number" },
			},
			required: ["voiceId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const raw = reqString(args, "voiceId");
			const voiceId = parseCloneVoiceId(raw) ?? raw;
			try {
				await assertClonedVoiceAccess(
					ctx.supabase,
					voiceId,
					ctx.userId,
					"owner",
				);
			} catch (e) {
				if (e instanceof ClonedVoiceAccessError) {
					throw new McpToolError(e.message, e.status);
				}
				throw e;
			}
			const patch: Record<string, unknown> = {
				updated_at: new Date().toISOString(),
			};
			if (typeof args.name === "string" && args.name.trim()) {
				patch.name = args.name.trim();
			}
			if (
				typeof args.exaggeration === "number" &&
				Number.isFinite(args.exaggeration)
			) {
				patch.exaggeration = Math.max(0, Math.min(1.5, args.exaggeration));
			}
			if (Object.keys(patch).length === 1) {
				throw new McpToolError("name or exaggeration is required", 400);
			}
			const { data, error } = await ctx.supabase
				.from("tts_cloned_voices")
				.update(patch)
				.eq("id", voiceId)
				.select("id, name, exaggeration")
				.single();
			if (error) throw new McpToolError(error.message, 500);
			return { ok: true, voice: data };
		},
	},
	{
		name: "ai_list_image_prompts",
		description:
			"List this account's recent text-to-image prompts (Generate Image window Text / From images / Local + editor_generate_image + editor_compose_image). Deduped by prompt text, newest first. Reuse a row's prompt/style/shape with editor_generate_image. Optional projectId includes that project's prompts plus account-wide ones. Then editor_generate_image { prompt, style?, shape?, folderId? } — keepers land in the project library (folder Generated unless folderId). Use a kept url as startFrameUrl / endFrameUrl on pipeline_generate_ai_content or avatar_expand_clip.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				limit: {
					type: "number",
					default: 80,
					description: "Max unique prompts (cap 80).",
				},
			},
		},
		outputSchema: {
			type: "object",
			properties: {
				history: {
					type: "array",
					items: {
						type: "object",
						properties: {
							id: { type: "string" },
							prompt: { type: "string" },
							style: { type: ["string", "null"] },
							shape: { type: ["string", "null"] },
							imageCount: { type: "number" },
							createdAt: { type: "string" },
						},
						required: ["id", "prompt", "imageCount", "createdAt"],
					},
				},
				count: { type: "number" },
			},
			required: ["history", "count"],
		},
		async handler(args, ctx) {
			const history = await listGeneratePromptHistory({
				supabase: ctx.supabase,
				userId: ctx.userId,
				limit: typeof args.limit === "number" ? args.limit : undefined,
			});
			return { history, count: history.length };
		},
	},
	{
		name: "translate",
		description:
			"Translate a script between English and a Kokoro language (en, es, fr, hi, it, ja, pt, zh). Runs in the user's tab (opus-mt or M2M100) when a desktop is connected, else on a fleet box. Pass source and target, or omit them and pass voiceId so the target is that voice's language and the source is guessed from the text. Returns the translation for the caller to edit. editor_add_voiceover, editor_add_presenter, and storyline scene lines accept the edited text as translation — the voice reads that, and the original script stays put. A voice clone is not translated.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				text: { type: "string", description: "The script to translate." },
				source: {
					type: "string",
					description: "Language code. Guessed from the text when omitted.",
				},
				target: {
					type: "string",
					description: "Language code. Taken from voiceId when omitted.",
				},
				voiceId: {
					type: "string",
					description: "Kokoro voice id. Sets target when target is omitted.",
				},
				graphics: {
					type: "array",
					description:
						"Graphic scenes or slide overlays [{ kind, values }]: text slots (TEXT, LABELS, ITEMS, counter labels) are translated with the script and returned under graphics.",
					items: {
						type: "object",
						properties: {
							kind: { type: "string" },
							values: { type: "object" },
						},
						required: ["kind", "values"],
					},
				},
			},
			required: [],
		},
		async handler(args, ctx) {
			// A paid HighLevel step: one of this site's own machines makes all its languages, as one job. Its stamp is
			// checked where the job is put in line (relay.ts).
			if (isMachineTranslateJob(TRANSLATE_TOOL, args)) {
				return dispatchBrowserJob({ userId: ctx.userId, tool: TRANSLATE_TOOL, args: machineTranslateArgs(args), handoff: true, claimTimeoutMs: 0 });
			}
			const text = (optString(args, "text") ?? "").trim().slice(0, 8000);
			const graphicsIn = Array.isArray(args.graphics)
				? (args.graphics as Array<{ kind?: unknown; values?: unknown }>)
				: [];
			if (!text && graphicsIn.length === 0) {
				throw new McpToolError("Pass text, graphics, or both.", 400);
			}
			const sample =
				text ||
				graphicsIn
					.flatMap((g) => Object.values((g.values as Record<string, unknown>) ?? {}))
					.flat()
					.filter((v): v is string => typeof v === "string")
					.join(" ");
			const source = optString(args, "source") || detectScriptLang(sample);
			const target =
				optString(args, "target") ||
				kokoroVoiceLang(optString(args, "voiceId"));
			if (!source || !target) {
				throw new McpToolError(
					"source and target are required. Pass them, or pass a Kokoro voiceId.",
					400,
				);
			}
			const { graphicTextSlots } = await import("@/lib/template/components/graphics-i18n");
			// A HighLevel workflow's saved call (run_saved_call → scheduled_call run_now) carries the
			// scope's signed key stamp: only that key answers, never a tab, the person's machine or a
			// site box. A stamp that does not check out runs nothing.
			const viaWorkflowKey = hasWorkflowKeyArg(args) ? await workflowKeyTranslator(args, ctx) : null;
			const translateOne = (t: string) =>
				source === target
					? Promise.resolve(t)
					: viaWorkflowKey
						? viaWorkflowKey(t, source, target)
						: (translateWhereItFits({ text: t, source, target, userId: ctx.userId }) as Promise<string>);
			const graphics: Array<{ kind: string; values: Record<string, string | string[]> }> = [];
			for (const g of graphicsIn.slice(0, 40)) {
				const kind = typeof g.kind === "string" ? g.kind : "";
				const values =
					g.values && typeof g.values === "object"
						? { ...(g.values as Record<string, string | string[]>) }
						: {};
				if (!kind) continue;
				for (const key of graphicTextSlots(kind)) {
					const v = values[key];
					if (typeof v === "string" && v.trim()) values[key] = await translateOne(v.slice(0, 2000));
					else if (Array.isArray(v)) {
						values[key] = await Promise.all(
							v.map((item) => (typeof item === "string" && item.trim() ? translateOne(item.slice(0, 2000)) : item)),
						);
					}
				}
				graphics.push({ kind, values });
			}
			// With no graphics the one text is the whole answer, so a slow tab can answer
			// with a poll handle; its finished job carries { text }.
			const translated = text
				? source !== target && graphics.length === 0 && !viaWorkflowKey
					? await translateWhereItFits({ text, source, target, userId: ctx.userId, keepRunning: ctx.keepRunning })
					: await translateOne(text)
				: "";
			if (typeof translated !== "string") return translated;
			return {
				text: translated,
				source,
				target,
				...(graphics.length > 0 ? { graphics } : {}),
			};
		},
	},
];
