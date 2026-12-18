/**
 * A worker error that means the WebGPU device is gone (ORT's "Device was lost
 * before MapAsync completed", "BufferManager::Download ... Failed to download
 * data from buffer"). The worker's sessions are dead with it, so every later
 * job on that worker would fail at once; the next job needs a new worker.
 */
export function isGpuDeviceLostMessage(message: string): boolean {
  return /device (was |is |has been )?lost|BufferManager::Download|Failed to download data from buffer|MapAsync/i.test(
    message,
  );
}
