import { writeDirectorBrowserTools } from "../lib/ai-director/browser-tools-build";

const dest = writeDirectorBrowserTools();
console.log(`[director-browser-tools] wrote ${dest}`);
