import type { FleetActivity } from "./activity";

export const FLEET_TEST_KINDS = [
	"probe",
	"txt2img",
	"image_edit",
	"i2v",
	"t2v",
	"transcribe",
	"render_transcript",
	"llm",
	"set_cuboid",
] as const;

export type FleetTestKind = (typeof FLEET_TEST_KINDS)[number];

export interface FleetCurrentJob {
	id: string;
	tool: string;
	status: string;
	createdAt: string;
}

export interface FleetRtmp {
	ingestHost: string | null;
	key: string | null;
	keyConfigured: boolean;
	playbackUrl: string | null;
	platform: string | null;
}

export interface FleetMachineRow {
	instanceId: string;
	provider: string;
	status: string;
	enabled: boolean;
	gpuModel: string | null;
	vramGb: number | null;
	imageTag: string | null;
	/** ai-image-video | browser-editor | vision | transcribe; null for own-machine and manual boxes. */
	imageFamily: string | null;
	/** qwen9b | qwen4b | gemma270m once the editor image has probed its GPU. */
	llmTier: string | null;
	driverVersion: string | null;
	/** `ssh -p <port> root@<host>` once Clore reported the forwarded port. */
	ssh: string | null;
	/** The generated rental password. worker_fleet is support@ only; never shown elsewhere. */
	sshPassword: string | null;
	gpuMode: string;
	livestreamMode: string;
	contexts: number;
	lastSeenAt: number;
	/** Last drain tick on the box: total ms and the slowest step. Null until it reports one. */
	drainTiming: { tickMs: number; slowStep: string | null; slowMs: number } | null;
	occupyingUserCount: number;
	activity: FleetActivity;
	currentJob: FleetCurrentJob | null;
	rtmp: FleetRtmp | null;
	dedicatedUserId: string | null;
	dedicatedUserEmail: string | null;
	dedicatedUserName: string | null;
	llmReady: boolean;
	llmState: "ready" | "downloading" | "missing";
}
