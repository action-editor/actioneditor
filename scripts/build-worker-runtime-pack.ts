import { writeWorkerRuntimePack } from "../lib/fleet/worker-runtime-pack";

const dest = writeWorkerRuntimePack();
console.log(`[worker-runtime-pack] wrote ${dest}`);
