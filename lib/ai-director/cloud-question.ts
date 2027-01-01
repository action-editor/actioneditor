/**
 * What the cloud Director takes in one question (app/api/ai-director/ask/route.ts). A longer one is answered
 * by the model in this browser (director-complete.ts): refused by the server, it ended the person's message
 * with "prompt is too long".
 */
export const CLOUD_PROMPT_CHARS = 12_000;
export const CLOUD_SCHEMA_CHARS = 24_000;
