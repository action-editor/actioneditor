/** What the app says of a model's stored files and of a failed download, for model-download.spec.ts. */
import { isGgufCached } from "../../lib/browser-ai/model-storage";
import { describeLoadError } from "../../lib/llm/backends/load-stall";

Object.assign(window, { app: { isGgufCached, describeLoadError } });
