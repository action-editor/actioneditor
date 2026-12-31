/**
 * Every integration's manifest, in one list. Pure and client-safe: it imports manifests only,
 * never an integration's code. Core reaches an integration's code through
 * `@/integrations/<id>` (its index.ts). See integrations/AGENTS.md.
 */
import { type IntegrationManifest, manifestEnabled } from "./define";
import agentcash from "./agentcash/manifest";
import anthropic from "./anthropic/manifest";
import apify from "./apify/manifest";
import beehiiv from "./beehiiv/manifest";
import contentRewards from "./content-rewards/manifest";
import dropbox from "./dropbox/manifest";
import firstpromoter from "./firstpromoter/manifest";
import fredirect from "./fredirect/manifest";
import gemini from "./gemini/manifest";
import googleDrive from "./google-drive/manifest";
import heygen from "./heygen/manifest";
import higgsfield from "./higgsfield/manifest";
import highlevel from "./highlevel/manifest";
import highlevelChat from "./highlevel-chat/manifest";
import highlevelPayments from "./highlevel-payments/manifest";
import highlevelWorkflows from "./highlevel-workflows/manifest";
import hosts from "./hosts/manifest";
import huggingface from "./huggingface/manifest";
import openai from "./openai/manifest";
import paypal from "./paypal/manifest";
import resend from "./resend/manifest";
import s3 from "./s3/manifest";
import shotstack from "./shotstack/manifest";
import stripe from "./stripe/manifest";
import hostedStore from "./hosted-store/manifest";
import turbopuffer from "./turbopuffer/manifest";
import uploadPost from "./upload-post/manifest";
import webhookPublisher from "./webhook-publisher/manifest";
import wordpress from "./wordpress/manifest";

export type { IntegrationEnvVar, IntegrationKind, IntegrationManifest } from "./define";

export const INTEGRATIONS: readonly IntegrationManifest[] = [
	agentcash,
	anthropic,
	apify,
	beehiiv,
	contentRewards,
	dropbox,
	firstpromoter,
	fredirect,
	gemini,
	googleDrive,
	heygen,
	higgsfield,
	highlevel,
	highlevelChat,
	highlevelPayments,
	highlevelWorkflows,
	hosts,
	huggingface,
	openai,
	paypal,
	resend,
	s3,
	shotstack,
	stripe,
	turbopuffer,
	hostedStore,
	uploadPost,
	webhookPublisher,
	wordpress,
];

export function getIntegration(id: string): IntegrationManifest | undefined {
	return INTEGRATIONS.find((m) => m.id === id);
}

/** Whether an integration's env vars are all set here. Unknown ids are off. */
export function isIntegrationEnabled(id: string, env?: Record<string, string | undefined>): boolean {
	const m = getIntegration(id);
	return m ? manifestEnabled(m, env) : false;
}
