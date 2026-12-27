import { isBrandGuideEmpty, parseBrandGuide } from "@/lib/pipeline/brand-guide";
import { normalizePipelineAgent } from "@/lib/pipeline/agent/settings";
import { loadEffectiveBrandGuide } from "@/lib/source/project-kit-db";
import { composeTemplateComponents, fillEndCard } from "@/lib/template/components/compose";
import {
	GRAPHIC_KIND_DEFS,
	GRAPHIC_MOTION_KNOBS,
	type GraphicKindDef,
} from "@/lib/template/components/graphics-catalog";
import { compactUserKind, isUserKindSlug } from "@/lib/template/components/user-kinds";
import { getUserGraphicKind, listUserGraphicKinds, USER_GRAPHIC_KIND_SLUG } from "@/lib/template/components/user-kinds-db";
import { describeLayoutIssues } from "@/lib/template/components/layout-qc";
import {
	describeSlidePlan,
	parseSlideNarration,
	parseSlidePlan,
	slidePlanScenes,
	type SlideNarration,
	slidePlanTransition,
} from "@/lib/template/components/slide-plan";
import {
	compactKind,
	getComponent,
	listComponents,
	listKinds,
} from "@/lib/template/components/db";
import { pickScenes } from "@/lib/template/components/pick";
import {
	type JsonSchemaNode,
	type McpToolContext,
	type ToolDef,
	McpToolError,
} from "../types";
import { sessionIdProp } from "./editor/shared";
import { RUNNING_BRIEF_SCHEMA } from "./motion-graphics";

/** What `template_component_list { family: "graphic" }` says about a catalog kind. */
export function compactGraphicKind(k: GraphicKindDef) {
	return {
		slug: k.slug,
		name: k.name,
		description: k.description,
		group: k.group,
		slots: k.slots,
		defaultMotion: k.defaultMotion,
		defaultSeconds: k.defaultSeconds,
		...(k.exclusive ? { exclusive: true } : {}),
		...(k.options ? { options: k.options } : {}),
		minGapSec: k.minGapSec,
	};
}

async function rememberSlideVoice(
	ctx: McpToolContext,
	pipelineId: string,
	narration: SlideNarration,
	musicBed?: "auto" | "none",
): Promise<void> {
	const { data } = await ctx.supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", pipelineId)
		.maybeSingle();
	const gen = (data?.generation_settings ?? {}) as Record<string, unknown>;
	const prev = normalizePipelineAgent(gen.agent);
	const karaoke = prev.karaoke;
	const next = normalizePipelineAgent({
		...prev,
		narrateSlides: true,
		...(musicBed ? { musicBed } : {}),
		karaokeCaptions: narration.karaoke,
		karaoke: {
			...karaoke,
			enabled: narration.karaoke,
			animationStyle: narration.karaoke ? "karaoke" : karaoke?.animationStyle,
		},
	});
	const { error } = await ctx.supabase
		.from("pipeline_configs")
		.update({
			generation_settings: { ...gen, agent: next },
			updated_at: new Date().toISOString(),
		})
		.eq("id", pipelineId);
	if (error) throw new Error(error.message);
}

const KIND_OUT: JsonSchemaNode = { type: "object", additionalProperties: true };

export const templateComponentTools: ToolDef[] = [
	{
		name: "template_component_list",
		description:
			"List template component kinds and motion recipes; pick slugs, never coordinates. Filter by ratio and role. family 'graphic' lists motion graphic kinds (plus your saved ones) with motionKnobs; owner 'me'/'shared' filters saved rows. Read action-editor://skills/template-components first.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				ratio: { type: "string" },
				role: { type: "string" },
				family: { type: "string", enum: ["scene", "graphic"] },
				owner: { type: "string", enum: ["me", "shared", "all"] },
				shared: { type: "boolean", description: "Only kinds shared with you (same as owner 'shared')." },
			},
		},
		outputSchema: {
			type: "object",
			properties: {
				kinds: { type: "array", items: KIND_OUT },
				components: { type: "array", items: KIND_OUT },
				motionKnobs: { type: "object", additionalProperties: true },
				note: { type: "string" },
			},
			required: ["kinds"],
		},
		async handler(args, ctx) {
			const ratio = typeof args.ratio === "string" ? args.ratio : undefined;
			const role = typeof args.role === "string" ? args.role : undefined;
			const owner =
				args.shared === true ? "shared" : args.owner === "me" || args.owner === "shared" ? args.owner : "all";
			if (args.family === "graphic") {
				const user = await listUserGraphicKinds(ctx.supabase, ctx.userId, { owner }).catch(() => []);
				return {
					kinds: [...GRAPHIC_KIND_DEFS.map(compactGraphicKind), ...user.map(compactUserKind)],
					motionKnobs: GRAPHIC_MOTION_KNOBS,
				};
			}
			const kinds = (await listKinds(ctx.supabase)).filter((k) => k.slug !== USER_GRAPHIC_KIND_SLUG);
			const components = (
				await listComponents(ctx.supabase, {
					ratio,
					role,
					userId: ctx.userId,
				})
			).filter((c) => {
				if ((c as { family?: string }).family === "graphic") return false;
				if (owner === "me") return !c.is_builtin && c.user_id === ctx.userId;
				if (owner === "shared") return false;
				return true;
			});
			return {
				kinds: kinds.map(compactKind),
				components: components.map((c) => ({
					id: c.id,
					kindSlug: c.kind_slug,
					ratio: c.ratio,
					width: c.width,
					height: c.height,
					kind: c.kind ? compactKind(c.kind) : undefined,
				})),
			};
		},
	},
	{
		name: "template_component_get",
		description:
			"Get one template component (zones + recipe specs). Pass includeEdit:true for the ShotStack prototype. Read action-editor://skills/template-components.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				id: { type: "string", description: "A component's id, or a saved graphic's slug (user_…) for the pieces it is made of." },
				includeEdit: { type: "boolean" },
			},
			required: ["id"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const id = String(args.id ?? "").trim();
			if (isUserKindSlug(id)) {
				const saved = await getUserGraphicKind(ctx.supabase, ctx.userId, id);
				if (!saved) throw new McpToolError(`No saved graphic "${id}". template_component_list { family: "graphic" } lists them.`, 404);
				const { rowId, ownerId, sharedWith, ratio, ...kind } = saved;
				return { id: rowId ?? id, kindSlug: kind.slug, ratio, mine: ownerId === ctx.userId, shared: sharedWith.length > 0, kind };
			}
			const row = await getComponent(ctx.supabase, id, ctx.userId);
			if (!row) throw new McpToolError("Not found", 404);
			return {
				id: row.id,
				kindSlug: row.kind_slug,
				ratio: row.ratio,
				width: row.width,
				height: row.height,
				zones: row.zones,
				kind: row.kind ? compactKind(row.kind) : undefined,
				...(args.includeEdit === true ? { edit: row.edit } : {}),
			};
		},
	},
	{
		name: "template_component_compose",
		description:
			"Compose picked template components into one ShotStack master per ratio. Pass scenes: [{ kind, values, motion?, expand? }]. Returns templatesByRatio and mergeKeys. When pipelineId + groupId are set, the group stores those scenes and marks each composed size auto-update. Then pipeline_set_generate_section / generate_run. To fill a missing sibling later, pipeline_adapt_ratio. Read action-editor://skills/template-components.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				ratios: { type: "array", items: { type: "string" } },
				name: { type: "string" },
				pipelineId: { type: "string" },
				groupId: { type: "string" },
				scenes: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				narration: { type: "object", additionalProperties: true },
				brandGuide: { type: "object", additionalProperties: true },
				sceneTransition: {
					type: "string",
					enum: ["cut", "crossfade", "dipToBlack"],
				},
			},
			required: ["scenes"],
		},
		outputSchema: {
			type: "object",
			properties: {
				templatesByRatio: {
					type: "object",
					additionalProperties: { type: "string" },
				},
				mergeKeys: { type: "array", items: { type: "string" } },
				totalDuration: { type: "number" },
				qc: { type: "array", items: KIND_OUT },
			},
			required: ["templatesByRatio"],
		},
		async handler(args, ctx) {
			const ratios = Array.isArray(args.ratios)
				? (args.ratios as string[])
				: ["9:16"];
			try {
				return await composeTemplateComponents({
					userId: ctx.userId,
					ratios,
					name: typeof args.name === "string" ? args.name : undefined,
					pipelineId:
						typeof args.pipelineId === "string" ? args.pipelineId : undefined,
					groupId: typeof args.groupId === "string" ? args.groupId : undefined,
					scenes: (args.scenes as never) ?? [],
					narration: args.narration as never,
					brandGuide: args.brandGuide as never,
					sceneTransition:
						args.sceneTransition === "crossfade" ||
						args.sceneTransition === "dipToBlack" ||
						args.sceneTransition === "cut"
							? args.sceneTransition
							: undefined,
				});
			} catch (e) {
				throw new McpToolError(
					e instanceof Error ? e.message : "Compose failed",
					400,
				);
			}
		},
	},
	{
		name: "slide_plan",
		description:
			"Draft or build an ordered slideshow. Formats: title (lines[0] subtitle), section, bullets (≤4 lines), title_body, two_column, quote (lines[0] quote, title attribution), stat (stat, title label, lines[0] context), three_up, text_and_image (imageFrom ai + imagePrompt, or source + mediaUrl; mediaSide start), full_image, clip (videoUrl, fromSec, toSec; fit contain), video, lower_third, text_and_video, video_and_image, ai_video (5 s from videoPrompt), cta (cta, else the pipeline's). narration read speaks the lines; explain speaks a longer script per slide. voiceId is a Kokoro id or clone:<id>. Call with commit false, show the plan, revise; commit true only after the user agrees, then generate_run with narrateSlides true and the same voiceId. An AI image stays out until mediaUrl is set. Text slides need no source file.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				slides: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				commit: {
					type: "boolean",
					description: "Build the agreed plan; false only proposes it.",
					default: false,
				},
				name: { type: "string" },
				pipelineId: { type: "string" },
				groupId: { type: "string" },
				ratios: { type: "array", items: { type: "string" } },
				narration: {
					type: "string",
					enum: ["off", "read", "explain"],
					description:
						"read speaks the on-slide lines. explain speaks each slide's spoken script, which says more than the lines.",
				},
				voiceId: {
					type: "string",
					description: "Kokoro voice id, or a clone id clone:<uuid>.",
				},
				karaoke: {
					type: "boolean",
					description:
						"Highlight each spoken word. Defaults on when narration is read or explain.",
				},
				brandGuide: {
					type: "object",
					additionalProperties: true,
					description:
						"Colors, fonts, and logo for this slideshow. Omit to use the pipeline brand guide.",
				},
				captionStyle: {
					type: "string",
					enum: ["karaoke", "word-highlight"],
					description:
						"How burned captions highlight: karaoke, or one word at a time (the kinetic look a brief may ask for).",
					default: "karaoke",
				},
				sceneTransition: {
					type: "string",
					enum: ["cut", "crossfade", "dipToBlack"],
					description: "How one slide becomes the next.",
					default: "crossfade",
				},
				soundtrackUrl: {
					type: "string",
					description: "A music bed under the whole video (a required sound).",
				},
				musicBed: {
					type: "string",
					enum: ["auto", "none"],
					description:
						"Without a soundtrackUrl, auto lays a calm library track under a narrated video, ducked under the voice; none leaves it silent.",
					default: "auto",
				},
				sfx: {
					type: "array",
					description: "Short sound hits at timeline seconds, e.g. a whoosh on each cut.",
					items: {
						type: "object",
						properties: {
							url: { type: "string" },
							start: { type: "number", minimum: 0 },
							duration: { type: "number", minimum: 0.1 },
							volume: { type: "number", minimum: 0, maximum: 4 },
						},
						required: ["url", "start"],
					},
				},
			},
			required: ["slides"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				committed: { type: "boolean" },
				plan: { type: "string" },
				layoutNotes: {
					type: "string",
					description: "Layout problems found before render (text past its box, on the caption band, overlapping, low contrast). Absent when clean.",
				},
				pending: { type: "array", items: KIND_OUT },
				errors: { type: "array", items: { type: "string" } },
				qc: { type: "array", items: KIND_OUT },
			},
			required: ["ok", "plan"],
		},
		async handler(args, ctx) {
			const parsed = parseSlidePlan(args.slides);
			if (!parsed.slides.length) {
				throw new McpToolError(
					parsed.errors[0] || "Add at least one slide.",
					400,
				);
			}
			const narration = parseSlideNarration(args);
			const built = slidePlanScenes(parsed.slides, narration);
			const plan = describeSlidePlan(parsed.slides, narration);
			const voice = {
				narration: narration.mode,
				...(narration.voiceId ? { voiceId: narration.voiceId } : {}),
				karaoke: narration.karaoke,
			};
			const commit = args.commit === true;
			if (!commit || built.pending.length > 0 || built.scenes.length === 0) {
				return {
					ok: true,
					committed: false,
					plan,
					pending: built.pending,
					errors: parsed.errors,
					slideCount: parsed.slides.length,
					...voice,
				};
			}
			const ratios = Array.isArray(args.ratios)
				? (args.ratios as string[])
				: ["9:16", "16:9"];
			const pipelineId =
				typeof args.pipelineId === "string" ? args.pipelineId : undefined;
			const passedGuide = parseBrandGuide(args.brandGuide);
			let brandGuide = passedGuide;
			if (isBrandGuideEmpty(brandGuide) && pipelineId) {
				brandGuide = await loadEffectiveBrandGuide(ctx.supabase, pipelineId);
			}
			fillEndCard(built.scenes, brandGuide);
			try {
				const composed = await composeTemplateComponents({
					userId: ctx.userId,
					ratios,
					name: typeof args.name === "string" ? args.name : "Slideshow",
					pipelineId,
					groupId: typeof args.groupId === "string" ? args.groupId : undefined,
					scenes: built.scenes,
					narrateSlides: narration.mode !== "off",
					karaokeCaptions: narration.karaoke,
					...(args.captionStyle === "word-highlight" || args.captionStyle === "karaoke"
						? { captionStyle: args.captionStyle }
						: {}),
					sceneTransition: slidePlanTransition(args.sceneTransition),
					...(typeof args.soundtrackUrl === "string" && /^https?:\/\//.test(args.soundtrackUrl)
						? { soundtrack: { url: args.soundtrackUrl } }
						: {}),
					...(Array.isArray(args.sfx)
						? {
								sfx: (args.sfx as Array<Record<string, unknown>>)
									.filter((hit) => hit && typeof hit.url === "string" && typeof hit.start === "number")
									.map((hit) => ({
										url: String(hit.url),
										start: Number(hit.start),
										...(typeof hit.duration === "number" ? { duration: hit.duration } : {}),
										...(typeof hit.volume === "number" ? { volume: hit.volume } : {}),
									})),
							}
						: {}),
					...(isBrandGuideEmpty(brandGuide) ? {} : { brandGuide }),
				});
				if (pipelineId && narration.mode !== "off") {
					await rememberSlideVoice(
						ctx,
						pipelineId,
						narration,
						args.musicBed === "none" ? "none" : args.musicBed === "auto" ? "auto" : undefined,
					);
				}
				const layoutNotes = describeLayoutIssues(composed.qc.flatMap((r) => r.issues));
				return {
					ok: true,
					committed: true,
					...(layoutNotes ? { layoutNotes } : {}),
					plan,
					pending: [],
					errors: parsed.errors,
					...voice,
					...composed,
				};
			} catch (e) {
				throw new McpToolError(
					e instanceof Error ? e.message : "Slide plan failed",
					400,
				);
			}
		},
	},
	{
		name: "template_component_insert",
		description:
			"Insert a scene kind or a motion graphic kind onto the open timeline at the playhead (or atTime). Scene kinds: one track per piece, one undo step each. Graphic kinds: motion knobs + durationSec, one undo step, sounds on the SFX track. Read action-editor://skills/template-components (graphics: motion-graphics).",
		runtime: "browser",
		inputSchema: {
			type: "object",
			properties: {
				kind: { type: "string" },
				values: { type: "object", additionalProperties: true },
				motion: {
					type: "object",
					additionalProperties: true,
					description:
						"Scene kinds: per-slot overrides naming `recipe` (not `id`), params flat: { BODY: { recipe: 'sequence_lines', secondsPerItem: 2 } }. Graphic kinds: MotionSpec knobs.",
				},
				durationSec: { type: "number", description: "Graphic kinds: seconds on screen (default: the kind's)." },
				atTime: { type: "number" },
				expand: {
					type: "object",
					additionalProperties: true,
					description:
						"Slideshow-style kinds: slideCount, includeTitleSlide, includeOutroSlide, heuristicOnly (as compose). Default 3 heuristic slides, no title or outro.",
				},
				sessionId: sessionIdProp,
			},
			required: ["kind"],
		},
		outputSchema: {
			// Strict MCP clients (Claude / Cursor) reject a tools/list entry whose
			// outputSchema has no object root. Both branches are objects.
			type: "object",
			anyOf: [
				{
					type: "object",
					properties: {
						ok: { type: "boolean" },
						kind: { type: "string" },
						clipIds: { type: "array", items: { type: "string" } },
						clipCount: { type: "number" },
						trackCount: { type: "number" },
						error: { type: "string" },
					},
					required: ["ok"],
				},
				RUNNING_BRIEF_SCHEMA,
			],
		},
	},
	{
		name: "template_component_pick",
		description:
			"Deterministic picker: given source hints, return an ordered scene list of template component kinds. Use before template_component_compose.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				hasImages: { type: "boolean" },
				imageCount: { type: "number" },
				hasFootage: { type: "boolean" },
				footageRatio: { type: "string" },
				canvasRatio: { type: "string" },
				textBlocks: { type: "array", items: { type: "string" } },
				hasPdf: { type: "boolean" },
				longForm: { type: "boolean" },
				narrationEnabled: { type: "boolean" },
				sourceCount: { type: "number" },
			},
		},
		outputSchema: {
			type: "object",
			properties: {
				scenes: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
			},
			required: ["scenes"],
		},
		async handler(args) {
			return pickScenes({
				hasImages: args.hasImages === true,
				imageCount:
					typeof args.imageCount === "number" ? args.imageCount : undefined,
				hasFootage: args.hasFootage === true,
				footageRatio:
					typeof args.footageRatio === "string" ? args.footageRatio : undefined,
				canvasRatio:
					typeof args.canvasRatio === "string" ? args.canvasRatio : undefined,
				textBlocks: Array.isArray(args.textBlocks)
					? (args.textBlocks as string[])
					: undefined,
				hasPdf: args.hasPdf === true,
				longForm: args.longForm === true,
				narrationEnabled: args.narrationEnabled === true,
				sourceCount:
					typeof args.sourceCount === "number" ? args.sourceCount : undefined,
			});
		},
	},
];
