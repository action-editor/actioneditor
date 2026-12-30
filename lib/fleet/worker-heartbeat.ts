import type { AppRequest } from "@/src/web/http";
import {
	imageRebuildDetected,
	resetMachineCapabilities,
} from "@/lib/fleet/capability-reset";
import {
	mergePrefetchHeartbeat,
	parsePrefetchDetail,
	weightFeatureStamps,
} from "@/lib/fleet/prefetch-status";
import { reviveBuriedSalad, statusAfterWorkerHeartbeat } from "@/lib/fleet/registry";
import { transcribeReplicaInsert } from "@/lib/fleet/transcribe-replica";
import {
	browserEditorReplicaInsert,
} from "@/lib/fleet/browser-editor-replica";
import { recordChromeOpenFromQuery } from "@/lib/fleet/chrome-open";
import { heartbeatMayStamp } from "@/lib/fleet/capability-outcome";
import { familyFromTag, type ImageFamily, parseImageFamily } from "@/lib/fleet/image-family";
import { DESKTOP_LOCAL_KINDS, isDesktopGpuInstanceId } from "@/lib/fleet/own-gpu";
import { heartbeatIdentityColumns, isUserOwnedMachine } from "@/lib/fleet/machine-owner";
import type { MachineStatus } from "@/lib/fleet/types";
import { rentalIsOver } from "@/lib/fleet/worker-auth";
import { isWorkflowMachineId } from "@/lib/fleet/workflow-stamp";
import { assertPublicHttpUrl } from "@/lib/rss/public-url";
import type { getServiceSupabase } from "@/lib/supabase/service";

type ServiceClient = ReturnType<typeof getServiceSupabase>;

type CapRow = { feature: string; status: string; detail: unknown };

function sameJson(a: unknown, b: unknown): boolean {
	try {
		return JSON.stringify(a) === JSON.stringify(b);
	} catch {
		return false;
	}
}

async function loadCaps(
	supabase: ServiceClient,
	instanceId: string,
	features: string[],
): Promise<Map<string, CapRow>> {
	if (features.length === 0) return new Map();
	const { data } = await supabase
		.from("machine_capabilities")
		.select("feature, status, detail")
		.eq("instance_id", instanceId)
		.in("feature", features);
	const map = new Map<string, CapRow>();
	for (const row of data ?? []) {
		map.set(String(row.feature), {
			feature: String(row.feature),
			status: String(row.status ?? ""),
			detail: row.detail,
		});
	}
	return map;
}

/**
 * When Supabase itself is unreachable, PostgREST's error message is the whole
 * Cloudflare error page (Error 1016, origin DNS) — kilobytes of HTML per box per
 * poll. Keep the page title and cap the rest.
 */
export function briefError(message: string): string {
	if (/^\s*<(!doctype|html)/i.test(message)) {
		const title = message.match(/<title>([^<]*)<\/title>/i)?.[1]?.trim();
		return `HTML error page${title ? `: ${title}` : ""} (${message.length} bytes)`;
	}
	return message.length > 500 ? `${message.slice(0, 500)}…` : message;
}

/**
 * drainMs / drainStep / drainStepMs: the box's last drain tick. Older images
 * send none, and the row keeps whatever it had.
 */
export function drainTimingColumns(
	p: Pick<URLSearchParams, "get">,
): Record<string, unknown> {
	const tickMs = Number.parseInt(p.get("drainMs") ?? "", 10);
	if (!Number.isFinite(tickMs) || tickMs < 0) return {};
	const slowMs = Number.parseInt(p.get("drainStepMs") ?? "", 10);
	const slowStep = (p.get("drainStep") ?? "").trim().slice(0, 64);
	return {
		drain_tick_ms: tickMs,
		drain_slow_step: slowStep || null,
		drain_slow_ms: Number.isFinite(slowMs) && slowMs >= 0 ? slowMs : null,
	};
}

/**
 * How long a box's row may go unwritten when a beat brings nothing new. Boxes
 * beat every 10 to 15 s and poll as often, and each beat used to rewrite the
 * row for the time alone: about two writes a second across the fleet
 * (2026-11-12). Presence reads allow 90 s (PRESENCE_WINDOW_MS), so a row
 * confirmed within the last 30 s is left as it is. WORKER_HEARTBEAT_QUIET_MS=0
 * writes every beat again.
 */
export const HEARTBEAT_QUIET_WRITE_MS = 30_000;

export function heartbeatQuietMs(env: Record<string, string | undefined> = process.env): number {
	const raw = Number.parseInt(env.WORKER_HEARTBEAT_QUIET_MS ?? "", 10);
	return Number.isFinite(raw) && raw >= 0 ? raw : HEARTBEAT_QUIET_WRITE_MS;
}

/** Columns a beat always carries a fresh value for; they alone are no reason to write. */
const BEAT_ONLY_COLUMNS = new Set(["last_seen_at", "updated_at", "drain_tick_ms", "drain_slow_step", "drain_slow_ms"]);

/** The columns the beat compares, read with the row. */
export const HEARTBEAT_COMPARE_COLUMNS =
	"last_seen_at, bg_confirmed, contexts, max_contexts, ram_gb, gpu_mode, livestream_mode, driver_version, llm_tier, control_url, app_version";

function sameColumn(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (a == null || b == null) return false;
	// numeric columns come back as strings or numbers depending on the size.
	if (typeof a === "number" || typeof b === "number") return Number(a) === Number(b);
	return String(a) === String(b);
}

/**
 * True when this beat says nothing the row does not already say and the row
 * was confirmed recently enough: the write can be skipped.
 */
export function heartbeatWriteCanWait(
	existing: Record<string, unknown>,
	row: Record<string, unknown>,
	nowMs: number,
	quietMs: number,
): boolean {
	if (quietMs <= 0) return false;
	const seen = Date.parse(String(existing.last_seen_at ?? ""));
	if (!Number.isFinite(seen) || nowMs - seen >= quietMs || seen > nowMs) return false;
	for (const [column, value] of Object.entries(row)) {
		if (BEAT_ONLY_COLUMNS.has(column)) continue;
		if (!sameColumn(existing[column], value)) return false;
	}
	return true;
}

/** last_seen / gpu_mode / livestream_mode. Skip unchanged capability upserts. */
export async function writeWorkerHeartbeat(
	supabase: ServiceClient,
	req: AppRequest,
	logPrefix = "[worker/heartbeat]",
): Promise<void> {
	const p = req.nextUrl.searchParams;
	const instanceId = p.get("instanceId");
	if (!instanceId) return;
	const bgConfirmed = p.get("bg") === "1";
	const contexts = Number.parseInt(p.get("contexts") ?? "0", 10) || 0;
	const maxContexts = Number.parseInt(p.get("maxContexts") ?? "", 10);
	const gpuMode = p.get("gpuMode");
	const livestream = p.get("livestream");
	const livestreamMode = p.get("livestreamMode");
	const imageTag = p.get("imageTag");
	const family = parseImageFamily(p.get("family"));
	const driverVersion = (p.get("driverVersion") ?? "").trim().slice(0, 32);
	const llmTier = (p.get("llmTier") ?? "").trim().slice(0, 32);
	const appVersion = p.get("appVersion");
	const nowIso = new Date().toISOString();
	// The box measures its own RAM; nothing on this side can. It is what bounds how
	// many users and how many held editor sessions fit there, so record it rather
	// than inferring capacity from the rented offer's advertised specs.
	const ramGbRaw = Number.parseFloat(p.get("ramGb") ?? "");
	const ramGb = Number.isFinite(ramGbRaw) && ramGbRaw > 0 ? ramGbRaw : null;
	let hbFamily = family ?? familyFromTag(imageTag);
	const replica =
		transcribeReplicaInsert(instanceId, imageTag, nowIso) ??
		browserEditorReplicaInsert(instanceId, imageTag, nowIso, ramGb, hbFamily);
	if (replica) {
		const { error: insErr } = await supabase
			.from("worker_instances")
			.upsert(replica, { onConflict: "instance_id", ignoreDuplicates: true });
		if (insErr) {
			console.error(`${logPrefix} replica insert failed`, briefError(insErr.message));
		}
	}
	const { data: existing } = await supabase
		.from("worker_instances")
		.select(`status, image_tag, image_family, notes, enabled, provider, ${HEARTBEAT_COMPARE_COLUMNS}`)
		.eq("instance_id", instanceId)
		.maybeSingle();
	if (!existing) return;
	// Given back while this report was on its way: it stays given back (rentalIsOver). Only a replica of this site's
	// own SaladCloud groups, which is let in by their shared token, comes back with the row it had before.
	const comesBack = existing.provider === "salad" && !isWorkflowMachineId(instanceId);
	if (rentalIsOver(existing) && !comesBack) return;
	// What the box is. A user's own machine cannot change it from here: it
	// would be handed other people's work (lib/fleet/machine-owner.ts).
	const identity = heartbeatIdentityColumns(
		{
			instanceId,
			provider: existing.provider as string | null,
			imageTag: existing.image_tag as string | null,
			imageFamily: existing.image_family as string | null,
		},
		{ imageTag, family },
	);
	if (isUserOwnedMachine({ instanceId, provider: existing.provider as string | null })) {
		hbFamily = identity.family;
	} else {
		// A box on an older runtime reports neither family nor tag; the row remembers.
		hbFamily =
			hbFamily ??
			parseImageFamily(existing.image_family) ??
			familyFromTag(existing.image_tag as string | null);
	}
	if (imageRebuildDetected(existing.image_tag as string | null, identity.tag)) {
		await resetMachineCapabilities(supabase, instanceId);
	}
	const nextStatus = statusAfterWorkerHeartbeat(
		existing.status as MachineStatus,
	);
	const row: Record<string, unknown> = {
		last_seen_at: nowIso,
		bg_confirmed: bgConfirmed,
		contexts,
		updated_at: nowIso,
	};
	if (nextStatus !== existing.status) row.status = nextStatus;
	if (reviveBuriedSalad(existing.notes as string | null)) {
		row.enabled = true;
		row.notes = null;
	}
	if (Number.isFinite(maxContexts) && maxContexts > 0) {
		row.max_contexts = maxContexts;
	}
	if (ramGb) row.ram_gb = ramGb;
	if (
		gpuMode === "chrome" ||
		gpuMode === "comfy" ||
		gpuMode === "llm" ||
		gpuMode === "idle"
	) {
		row.gpu_mode = gpuMode;
	}
	if (
		livestreamMode === "off" ||
		livestreamMode === "playlist" ||
		livestreamMode === "live"
	) {
		row.livestream_mode = livestreamMode;
	}
	// The marker file beats the tag. A box from before the marker reports no
	// family, and its row keeps what the migration backfilled from the tag.
	// A user's own machine keeps the tag and family its row was made with.
	Object.assign(row, identity.columns);
	if (driverVersion) row.driver_version = driverVersion;
	if (llmTier) row.llm_tier = llmTier;
	if (appVersion) row.app_version = appVersion;
	// A Salad container group's access domain, sent by the thin servers
	// (WORKER_CONTROL_URL), so editor_compare_media can POST /control/compare
	// there. Only a Salad box may set its own URL; Clore rows get theirs at
	// create_order.
	const controlUrl = saladControlUrl(instanceId, p.get("controlUrl"));
	if (controlUrl) row.control_url = controlUrl;
	Object.assign(row, drainTimingColumns(p));
	if (!heartbeatWriteCanWait(existing as Record<string, unknown>, row, Date.parse(nowIso), heartbeatQuietMs())) {
		const write = supabase.from("worker_instances").update(row).eq("instance_id", instanceId);
		const { error: hbErr } = await (row.status && !comesBack ? write.neq("status", "terminated") : write);
		if (hbErr) {
			console.error(`${logPrefix} heartbeat update failed`, briefError(hbErr.message));
		}
	}
	await recordChromeOpenFromQuery(supabase, instanceId, p, nowIso);

	const comfyReady = p.get("comfyReady") === "1";
	const prefetchRunning = p.get("prefetchRunning");
	const livestreamCap = livestream === "1";
	const upscale = p.get("upscale");
	const stt = p.get("stt");
	const wantCaps: string[] = [];
	if (comfyReady) wantCaps.push("comfy_install");
	if (prefetchRunning != null) wantCaps.push("comfy_prefetch");
	if (livestreamCap) wantCaps.push("livestream");
	if (upscale === "1" || upscale === "0") wantCaps.push("comfy_upscale");
	if (stt === "1" || stt === "0") wantCaps.push("stt_whisper");
	const tts = p.get("tts");
	if (tts === "1" || tts === "0") wantCaps.push("tts_kokoro");
	const qwen9 = p.get("qwen9");
	const visionEditor = hbFamily === "vision";
	if (visionEditor || qwen9 === "1" || qwen9 === "0") wantCaps.push("llm_qwen9b");
	const qwen4 = p.get("qwen4");
	if (qwen4 === "1" || qwen4 === "0") wantCaps.push("llm_qwen4b");
	const llmLight = p.get("llmLight");
	if (llmLight === "1" || llmLight === "0") wantCaps.push("llm_gemma270m");
	const vision = p.get("vision");
	if (vision === "1" || vision === "0") wantCaps.push("llm_qwen38_vision");
	const visionIndex = p.get("visionIndex");
	if (visionIndex === "1" || visionIndex === "0") wantCaps.push("vision_index");
	const faceCompare = p.get("faceCompare");
	if (faceCompare === "1" || faceCompare === "0") wantCaps.push("face_compare");
	const speakers = p.get("speakers");
	if (speakers === "1" || speakers === "0") wantCaps.push("speakers");
	const segmentsClip = p.get("segmentsClip");
	if (segmentsClip === "1" || segmentsClip === "0") wantCaps.push("segments_clip");
	// `textEmbed` (a box's retired text model) is still sent by images built
	// before it was removed. It is not read: nothing is stamped for it.
	// A desktop app names the Local AI kinds ready now; every kind it could name is stamped pass or fail.
	const localKinds = isDesktopGpuInstanceId(instanceId) ? p.get("localKinds") : null;
	if (localKinds != null) for (const kind of DESKTOP_LOCAL_KINDS) wantCaps.push(`local_${kind}`);
	if (wantCaps.length === 0) {
		await stampQwen38Pass(supabase, instanceId, gpuMode, hbFamily, nowIso);
		return;
	}

	const caps = await loadCaps(supabase, instanceId, wantCaps);

	if (comfyReady) {
		const cur = caps.get("comfy_install");
		if (cur?.status !== "pass") {
			await supabase.from("machine_capabilities").upsert(
				{
					instance_id: instanceId,
					feature: "comfy_install",
					status: "pass",
					checked_at: nowIso,
					detail: { source: "heartbeat", ready: true },
				},
				{ onConflict: "instance_id,feature" },
			);
		}
	}

	if (prefetchRunning != null) {
		const done = (p.get("prefetchDone") ?? "").split(",").filter(Boolean);
		const failed = (p.get("prefetchFailed") ?? "").split(",").filter(Boolean);
		const current = p.get("prefetchCurrent");
		const running = prefetchRunning === "1";
		const existingPrefetch = caps.get("comfy_prefetch");
		const prefetchDetail = mergePrefetchHeartbeat(existingPrefetch?.detail, {
			running,
			current,
			done,
			failed,
		});
		const nextStatusCap = running
			? "unknown"
			: failed.length > 0
				? "degraded"
				: done.length > 0
					? "pass"
					: "unknown";
		if (
			existingPrefetch?.status !== nextStatusCap ||
			!sameJson(existingPrefetch?.detail, prefetchDetail)
		) {
			await supabase.from("machine_capabilities").upsert(
				{
					instance_id: instanceId,
					feature: "comfy_prefetch",
					status: nextStatusCap,
					checked_at: nowIso,
					detail: prefetchDetail,
				},
				{ onConflict: "instance_id,feature" },
			);
		}
		const snap = parsePrefetchDetail(prefetchDetail);
		const stamps = snap ? weightFeatureStamps(snap) : [];
		if (stamps.length > 0) {
			// The worker just probed these files. The Comfy prefetch list does
			// not include them, and its "unknown" stamp was wiping the probe.
			const diskHeld = new Set<string>();
			if (vision === "1" || vision === "0") diskHeld.add("llm_qwen38_vision");
			if (visionIndex === "1" || visionIndex === "0") diskHeld.add("vision_index");
			const stampFeatures = stamps.map((s) => s.feature);
			const stampCaps = await loadCaps(supabase, instanceId, stampFeatures);
			const changed = stamps.filter(
				(s) =>
					!diskHeld.has(s.feature) &&
					heartbeatMayStamp(stampCaps.get(s.feature), s.status),
			);
			if (changed.length > 0) {
				await supabase.from("machine_capabilities").upsert(
					changed.map((s) => ({
						instance_id: instanceId,
						feature: s.feature,
						status: s.status,
						checked_at: nowIso,
						detail: { source: "prefetch", bundle: s.bundle },
					})),
					{ onConflict: "instance_id,feature" },
				);
			}
		}
	}

	if (localKinds != null) {
		const ready = new Set(localKinds.split(",").map((kind) => kind.trim()));
		const changed = DESKTOP_LOCAL_KINDS.map((kind) => ({ feature: `local_${kind}`, status: ready.has(kind) ? "pass" : "fail" })).filter(
			(row) => caps.get(row.feature)?.status !== row.status,
		);
		if (changed.length) {
			await supabase.from("machine_capabilities").upsert(
				changed.map((row) => ({ instance_id: instanceId, ...row, checked_at: nowIso, detail: { source: "desktop-heartbeat" } })),
				{ onConflict: "instance_id,feature" },
			);
		}
	}

	if (livestreamCap) {
		const cur = caps.get("livestream");
		if (cur?.status !== "pass") {
			await supabase.from("machine_capabilities").upsert(
				{
					instance_id: instanceId,
					feature: "livestream",
					status: "pass",
					checked_at: nowIso,
				},
				{ onConflict: "instance_id,feature" },
			);
		}
	}

	if (upscale === "1" || upscale === "0") {
		const next = upscale === "1" ? "pass" : "fail";
		const cur = caps.get("comfy_upscale");
		if (cur?.status !== next) {
			await supabase.from("machine_capabilities").upsert(
				{
					instance_id: instanceId,
					feature: "comfy_upscale",
					status: next,
					checked_at: nowIso,
					detail: {
						source: "heartbeat",
						bin: "/opt/realesrgan/realesrgan-ncnn-vulkan",
					},
				},
				{ onConflict: "instance_id,feature" },
			);
		}
	}

	// Weights on disk. A job that failed on this box outranks the file check
	// (capability-outcome.ts), so a tab that cannot load Whisper or Kokoro is
	// not handed that work again on the next heartbeat.
	if (stt === "1" || stt === "0") {
		const next = stt === "1" ? "pass" : "fail";
		if (heartbeatMayStamp(caps.get("stt_whisper"), next)) {
			await supabase.from("machine_capabilities").upsert(
				{
					instance_id: instanceId,
					feature: "stt_whisper",
					status: next,
					checked_at: nowIso,
					detail: { source: "heartbeat", model: "onnx-community/whisper-small.en_timestamped" },
				},
				{ onConflict: "instance_id,feature" },
			);
		}
	}

	if (tts === "1" || tts === "0") {
		const next = tts === "1" ? "pass" : "fail";
		if (heartbeatMayStamp(caps.get("tts_kokoro"), next)) {
			await supabase.from("machine_capabilities").upsert(
				{
					instance_id: instanceId,
					feature: "tts_kokoro",
					status: next,
					checked_at: nowIso,
					detail: { source: "heartbeat", model: "onnx-community/Kokoro-82M-v1.0-ONNX" },
				},
				{ onConflict: "instance_id,feature" },
			);
		}
	}

	if (visionEditor || qwen9 === "1" || qwen9 === "0") {
		const next = visionEditor ? "fail" : qwen9 === "1" ? "pass" : "fail";
		const cur = caps.get("llm_qwen9b");
		if (cur?.status !== next) {
			await supabase.from("machine_capabilities").upsert(
				{
					instance_id: instanceId,
					feature: "llm_qwen9b",
					status: next,
					checked_at: nowIso,
					detail: {
						source: "heartbeat",
						model: "Qwen3.5-9B-q4f16_1-MLC",
					},
				},
				{ onConflict: "instance_id,feature" },
			);
		}
	}

	if (qwen4 === "1" || qwen4 === "0") {
		const next = qwen4 === "1" ? "pass" : "fail";
		const cur = caps.get("llm_qwen4b");
		if (cur?.status !== next) {
			await supabase.from("machine_capabilities").upsert(
				{
					instance_id: instanceId,
					feature: "llm_qwen4b",
					status: next,
					checked_at: nowIso,
					detail: {
						source: "heartbeat",
						model: "Qwen3.5-4B-q4f16_1-MLC",
					},
				},
				{ onConflict: "instance_id,feature" },
			);
		}
	}

	if (llmLight === "1" || llmLight === "0") {
		const next = llmLight === "1" ? "pass" : "fail";
		const cur = caps.get("llm_gemma270m");
		if (cur?.status !== next) {
			await supabase.from("machine_capabilities").upsert(
				{
					instance_id: instanceId,
					feature: "llm_gemma270m",
					status: next,
					checked_at: nowIso,
					detail: {
						source: "heartbeat",
						model: "qwen3-0.6b",
					},
				},
				{ onConflict: "instance_id,feature" },
			);
		}
	}

	if (faceCompare === "1" || faceCompare === "0") {
		const next = faceCompare === "1" ? "pass" : "fail";
		const cur = caps.get("face_compare");
		if (cur?.status !== next) {
			await supabase.from("machine_capabilities").upsert(
				{
					instance_id: instanceId,
					feature: "face_compare",
					status: next,
					checked_at: nowIso,
					detail: { source: "heartbeat" },
				},
				{ onConflict: "instance_id,feature" },
			);
		}
	}

	if (speakers === "1" || speakers === "0") {
		const next = speakers === "1" ? "pass" : "fail";
		const cur = caps.get("speakers");
		if (cur?.status !== next) {
			await supabase.from("machine_capabilities").upsert(
				{
					instance_id: instanceId,
					feature: "speakers",
					status: next,
					checked_at: nowIso,
					detail: { source: "heartbeat", model: "pyannote-seg-3.0+titanet-small" },
				},
				{ onConflict: "instance_id,feature" },
			);
		}
	}

	if (segmentsClip === "1" || segmentsClip === "0") {
		const next = segmentsClip === "1" ? "pass" : "fail";
		const cur = caps.get("segments_clip");
		if (cur?.status !== next) {
			await supabase.from("machine_capabilities").upsert(
				{
					instance_id: instanceId,
					feature: "segments_clip",
					status: next,
					checked_at: nowIso,
					detail: { source: "heartbeat", model: "clip_vit_b32" },
				},
				{ onConflict: "instance_id,feature" },
			);
		}
	}

	if (visionIndex === "1" || visionIndex === "0") {
		const next = visionIndex === "1" ? "pass" : "fail";
		const cur = caps.get("vision_index");
		if (cur?.status !== next) {
			await supabase.from("machine_capabilities").upsert(
				{
					instance_id: instanceId,
					feature: "vision_index",
					status: next,
					checked_at: nowIso,
					detail: { source: "heartbeat" },
				},
				{ onConflict: "instance_id,feature" },
			);
		}
	}

	if (vision === "1" || vision === "0") {
		const next = vision === "1" ? "pass" : "fail";
		const cur = caps.get("llm_qwen38_vision");
		if (cur?.status !== next) {
			await supabase.from("machine_capabilities").upsert(
				{
					instance_id: instanceId,
					feature: "llm_qwen38_vision",
					status: next,
					checked_at: nowIso,
					detail: {
						source: "heartbeat",
						model: "Qwen3-VL-8B-Instruct-Q4_K_M",
					},
				},
				{ onConflict: "instance_id,feature" },
			);
		}
	}
	await stampQwen38Pass(supabase, instanceId, gpuMode, hbFamily, nowIso);
}

/**
 * gpuMode=llm on the language box means Qwen 3.8 27B is loaded. The vision
 * editor uses the same mode for Qwen3-VL, and must not be stamped as the 27B.
 */
async function stampQwen38Pass(
	supabase: ServiceClient,
	instanceId: string,
	gpuMode: string | null,
	family: ImageFamily | null,
	nowIso: string,
): Promise<void> {
	if (family === "vision") {
		const caps = await loadCaps(supabase, instanceId, ["llm_qwen38"]);
		if (caps.get("llm_qwen38")?.status === "fail") return;
		await supabase.from("machine_capabilities").upsert(
			{
				instance_id: instanceId,
				feature: "llm_qwen38",
				status: "fail",
				checked_at: nowIso,
				detail: {
					source: "heartbeat",
					model: "Qwen3.8-27B-Q4_K_M",
					reason: "vision editor runs Qwen3-VL",
				},
			},
			{ onConflict: "instance_id,feature" },
		);
		return;
	}
	if (gpuMode !== "llm") return;
	await supabase.from("machine_capabilities").upsert(
		{
			instance_id: instanceId,
			feature: "llm_qwen38",
			status: "pass",
			checked_at: nowIso,
			detail: {
				source: "heartbeat",
				model: "Qwen3.8-27B-Q4_K_M",
				gpuMode: "llm",
			},
		},
		{ onConflict: "instance_id,feature" },
	);
}

/** An http(s) URL a `salad-` box reports for itself (WORKER_CONTROL_URL); anything else is ignored. */
export function saladControlUrl(instanceId: string, raw: string | null): string | null {
	if (!instanceId.startsWith("salad-")) return null;
	const text = (raw ?? "").trim();
	if (!text) return null;
	try {
		// A box names its own address, and the app then sends its control token
		// there: never a private, loopback or link-local host, and none with a
		// user name or password in it.
		const url = assertPublicHttpUrl(text);
		if (url.username || url.password) return null;
		return url.origin + url.pathname.replace(/\/$/, "");
	} catch {
		return null;
	}
}
