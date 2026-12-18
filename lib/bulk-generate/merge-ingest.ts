/**
 * Per-group merge ingest: a stable URL + token so Zapier/Make can POST rows.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import type { TemplateGroup } from "./types";

export function newIngestToken(): string {
	return randomBytes(24).toString("base64url");
}

export function ingestTokensEqual(a: string, b: string): boolean {
	if (!a || !b) return false;
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	if (left.length !== right.length) return false;
	return timingSafeEqual(left, right);
}

export function mergeIngestPath(opts: {
	pipelineId: string;
	groupId: string;
	token: string;
}): string {
	const q = new URLSearchParams({
		pipelineId: opts.pipelineId,
		groupId: opts.groupId,
		token: opts.token,
	});
	return `/api/pipeline-merge-ingest?${q.toString()}`;
}

export function mergeIngestUrl(opts: {
	origin: string;
	pipelineId: string;
	groupId: string;
	token: string;
}): string {
	return new URL(mergeIngestPath(opts), opts.origin).toString();
}

export function groupIngestToken(group: TemplateGroup | null | undefined): string {
	return typeof group?.ingestToken === "string" ? group.ingestToken.trim() : "";
}

/**
 * Settings with every merge-ingest token removed. A token authorises the
 * unauthenticated ingest POST, so a viewer of the pipeline must not read it.
 */
export function withoutIngestTokens(generationSettings: unknown): unknown {
	if (!generationSettings || typeof generationSettings !== "object") return generationSettings;
	const gen = generationSettings as Record<string, unknown>;
	const bulk = gen.bulkGenerate;
	if (!bulk || typeof bulk !== "object" || Array.isArray(bulk)) return gen;
	const { ingestToken: _root, ...rest } = bulk as Record<string, unknown>;
	if (Array.isArray(rest.groups)) {
		rest.groups = rest.groups.map((group) => {
			if (!group || typeof group !== "object") return group;
			const { ingestToken: _token, ...g } = group as Record<string, unknown>;
			return g;
		});
	}
	return { ...gen, bulkGenerate: rest };
}
