/**
 * export-output-file.ts — where a video export is written while it is made.
 *
 * The muxer writes the file in pieces and goes back to patch its headers, so
 * it needs something it can seek in. That used to be one growing buffer in
 * memory, which an hour-long export outgrows: the tab runs out before the file
 * is done. Here the file is written to the browser's private file system for
 * this site (OPFS) and handed back as a Blob that reads from disk, so memory
 * holds a few megabytes whatever the export's size.
 *
 * Where OPFS cannot be written (an older Safari, a private window, a full
 * disk) the buffer in memory is used as before.
 *
 * A finished file has to outlive the export: it is still being saved or
 * uploaded. So nothing is removed on success; files left from earlier exports
 * are removed, by age, when the next one starts.
 */

export interface ExportOutputFile {
  /** What the export engine writes to. */
  readonly writable: FileSystemWritableFileStream;
  /** True when the bytes are on disk rather than in memory. */
  readonly onDisk: boolean;
  /** The finished file. Call once the engine has closed `writable`. */
  blob(): Promise<Blob>;
  /** Drop the file: the export failed or its result is no longer wanted. */
  discard(): Promise<void>;
}

export interface ExportOutputOptions {
  /** False keeps the file in memory. Default: on disk where that works. */
  disk?: boolean;
}

const DIRECTORY = "ae-export-output";
/** Long enough for the slowest upload of a finished file. */
const MAX_AGE_MS = 12 * 3600 * 1000;
/** Below this much room the file is kept in memory, where a small one still fits. */
const MIN_FREE_BYTES = 1 * 2 ** 30;

function memoryOutput(mime: string): ExportOutputFile {
  let buffer = new Uint8Array(16 * 1024 * 1024);
  let length = 0;
  let cursor = 0;
  const writeBytes = (bytes: Uint8Array) => {
    const end = cursor + bytes.byteLength;
    if (end > buffer.length) {
      let size = buffer.length;
      while (size < end) size *= 2;
      const next = new Uint8Array(size);
      next.set(buffer.subarray(0, length));
      buffer = next;
    }
    buffer.set(bytes, cursor);
    if (end > length) length = end;
    cursor = end;
  };
  const writable = {
    seek(position: number) {
      cursor = position;
      return Promise.resolve();
    },
    write(data: unknown) {
      if (data instanceof ArrayBuffer) writeBytes(new Uint8Array(data));
      else if (ArrayBuffer.isView(data)) {
        writeBytes(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      }
      return Promise.resolve();
    },
    close() {
      return Promise.resolve();
    },
    abort() {
      return Promise.resolve();
    },
    // A copy join that fails part-way empties the file so the normal export
    // can start over in it (export-engine.ts exportVideoByCopy).
    truncate(size: number) {
      length = Math.min(length, Math.max(0, size || 0));
      if (cursor > length) cursor = length;
      return Promise.resolve();
    },
  } as unknown as FileSystemWritableFileStream;
  return {
    writable,
    onDisk: false,
    // A view, not slice(): the Blob copies the bytes itself, and slice() held
    // a second whole copy of the export first.
    blob: async () => new Blob([buffer.subarray(0, length) as Uint8Array<ArrayBuffer>], { type: mime }),
    discard: async () => {
      buffer = new Uint8Array(0);
      length = 0;
      cursor = 0;
    },
  };
}

type Directory = FileSystemDirectoryHandle & {
  entries?: () => AsyncIterableIterator<[string, FileSystemHandle]>;
};

async function removeOldOutputs(directory: Directory): Promise<void> {
  if (!directory.entries) return;
  const now = Date.now();
  for await (const [name, handle] of directory.entries()) {
    if (handle.kind !== "file") continue;
    try {
      const file = await (handle as FileSystemFileHandle).getFile();
      if (now - file.lastModified > MAX_AGE_MS) await directory.removeEntry(name);
    } catch {}
  }
}

async function diskOutput(mime: string): Promise<ExportOutputFile | null> {
  try {
    if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return null;
    const estimate = await navigator.storage.estimate?.().catch(() => null);
    if (
      estimate &&
      estimate.quota !== undefined &&
      estimate.usage !== undefined &&
      estimate.quota - estimate.usage < MIN_FREE_BYTES
    ) {
      return null;
    }
    const root = await navigator.storage.getDirectory();
    const directory = (await root.getDirectoryHandle(DIRECTORY, { create: true })) as Directory;
    await removeOldOutputs(directory).catch(() => {});
    const name = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}.bin`;
    const handle = await directory.getFileHandle(name, { create: true });
    // Safari's main thread could not write OPFS files for a long time.
    if (typeof handle.createWritable !== "function") {
      await directory.removeEntry(name).catch(() => {});
      return null;
    }
    const stream = await handle.createWritable();
    let open = true;
    const writable = {
      seek: (position: number) => stream.seek(position),
      write: (data: FileSystemWriteChunkType) => stream.write(data),
      truncate: (size: number) => stream.truncate(size),
      async close() {
        if (!open) return;
        open = false;
        await stream.close();
      },
      async abort(reason?: unknown) {
        if (!open) return;
        open = false;
        await stream.abort(reason);
      },
    } as unknown as FileSystemWritableFileStream;
    return {
      writable,
      onDisk: true,
      async blob() {
        if (open) {
          open = false;
          await stream.close();
        }
        const file = await handle.getFile();
        // A slice of a file on disk is still on disk; it only gains the type.
        return file.slice(0, file.size, mime);
      },
      async discard() {
        if (open) {
          open = false;
          await stream.abort().catch(() => {});
        }
        await directory.removeEntry(name).catch(() => {});
      },
    };
  } catch (error) {
    console.warn("[ExportOutput] writing to disk is not possible here, using memory", error);
    return null;
  }
}

/** A file for one video export to be written into. */
export async function createExportOutputFile(
  mime: string,
  options: ExportOutputOptions = {},
): Promise<ExportOutputFile> {
  if (options.disk !== false) {
    const disk = await diskOutput(mime);
    if (disk) return disk;
  }
  return memoryOutput(mime);
}
