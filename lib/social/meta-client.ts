import { ownKeyAnswers } from "@/lib/browser-ai/own-key-route";
import { socialBrowserModelOk } from "@/lib/llm/backends/model-catalog";
import { resolveModelForTask } from "@/lib/llm/backends/task-model-registry";
import {
	generateSocialMeta,
	type SocialMeta,
} from "@/lib/social/meta-llm";
import { adoptPolledJobId, UNCLAIMED_CLIENT_CEILING_MS } from "@/lib/job/poll";

type SocialOptions = Parameters<typeof generateSocialMeta>[0];

const POLL_MS = 2_000;
/**
 * The server cuts off an unclaimed job after an hour, and with `inline: true` the
 * answer exists only on the job row — so the client waits at least that long while
 * the row stays live, instead of abandoning copy a box is about to write.
 */
const POLL_BUDGET_MS = UNCLAIMED_CLIENT_CEILING_MS;

function saladWorkerPage(): boolean {
	return (
		typeof window !== "undefined" &&
		(window as unknown as { __isSaladWorker?: boolean }).__isSaladWorker === true
	);
}

/** The tab's content-writing model is at least 3B, the account's own key writes, or this page is the editor worker. */
export async function browserSocialModelReady(): Promise<boolean> {
	if (typeof window === "undefined") return false;
	if (saladWorkerPage()) return true;
	if (ownKeyAnswers("contentWriting")) return true;
	// Claude writes in the artifact (claude-plan-backend.ts): no model here has to be big enough.
	if ((await import("@/lib/llm/backends/claude-plan-backend")).claudePlan()) return true;
	const { useSettingsStore } = await import(
		"@/packages/actioneditor-editor/stores/settings-store"
	);
	const { modelId } = resolveModelForTask(
		"contentWriting",
		useSettingsStore.getState().taskModelPreferences,
	);
	return socialBrowserModelOk(modelId);
}

async function offloadSocialMeta(options: SocialOptions): Promise<SocialMeta> {
	const body: Record<string, unknown> = { ...options, inline: true };
	delete body.onPlatformComplete;
	delete body.onFieldComplete;
	delete body.suggestedHashtags;
	const res = await fetch("/api/social-meta/offload", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const posted = (await res.json()) as {
		available?: boolean;
		status?: string;
		jobId?: string;
		result?: { socialMeta?: SocialMeta };
		error?: string;
	};
	if (!res.ok) {
		throw new Error(posted.error || `Social copy offload failed (${res.status})`);
	}
	if (posted.available === false) {
		throw new Error("No editor box is free for social copy.");
	}
	let result = posted.result;
	let status = posted.status;
	let jobId = posted.jobId;
	const started = Date.now();
	while (status !== "done" && status !== "error" && jobId && Date.now() - started < POLL_BUDGET_MS) {
		await new Promise((resolve) => setTimeout(resolve, POLL_MS));
		const poll = await fetch(
			`/api/social-meta/offload?jobId=${encodeURIComponent(jobId)}`,
			{ credentials: "include" },
		);
		const row = (await poll.json()) as {
			jobId?: string;
			status?: string;
			result?: { socialMeta?: SocialMeta };
			error?: string;
		};
		if (!poll.ok) throw new Error(row.error || `Social copy poll failed (${poll.status})`);
		jobId = adoptPolledJobId(jobId, row);
		status = row.status;
		result = row.result;
		if (status === "error") throw new Error(row.error || "Social copy failed");
	}
	if (status !== "done" && jobId) {
		throw new Error(
			`Social copy is still queued for an editor box (job ${jobId}). It has not failed — check the Jobs queue rather than starting it again.`,
		);
	}
	if (status !== "done" || !result?.socialMeta) {
		throw new Error("Social copy did not finish.");
	}
	return result.socialMeta;
}

/**
 * Write social copy in the tab when the content-writing model is at least 3B.
 * Otherwise queue it for Qwen 3.5 9B on the image editor.
 */
export async function generateSocialWhereItFits(
	options: SocialOptions,
): Promise<SocialMeta> {
	if (
		typeof window === "undefined" ||
		saladWorkerPage() ||
		(await browserSocialModelReady())
	) {
		return generateSocialMeta(options);
	}
	return offloadSocialMeta(options);
}
