/**
 * export-chunk-store.ts — where a fast export keeps the chunks it encoded.
 *
 * A chunk is a few seconds of encoded video (or sound) under the key
 * export-chunk-key.ts gave it. The store is the browser's private file system
 * for this site (OPFS): on disk, not in memory, and gone when the person
 * clears site data. The export works without it; it is only slower the second
 * time.
 *
 * The store looks after its own size: chunks unused for two weeks go, and the
 * oldest go first once the total passes the cap or the disk runs short.
 */

export interface ChunkPacket {
  readonly data: Uint8Array;
  readonly key: boolean;
  /** Seconds from the chunk's start. */
  readonly timestamp: number;
  readonly duration: number;
}

export interface ExportChunk {
  /** Codec string of the encoder that made it, e.g. "avc1.640028". */
  readonly codec?: string;
  /** The encoder's setup bytes (avcC, AudioSpecificConfig). */
  readonly description?: Uint8Array;
  readonly packets: ChunkPacket[];
}

export interface ExportChunkStore {
  has(key: string): Promise<boolean>;
  get(key: string): Promise<ExportChunk | null>;
  put(key: string, chunk: ExportChunk): Promise<void>;
  /** Drop what is old or over the cap. Safe to call at the start of an export. */
  prune(): Promise<void>;
}

const MAGIC = 0x41454331; // "AEC1"

function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(text);
}

function fromBase64(text: string): Uint8Array {
  const raw = atob(text);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** One chunk as the bytes of its file: a small header, then the packets end to end. */
export function serializeChunk(chunk: ExportChunk): Uint8Array {
  const header = new TextEncoder().encode(
    JSON.stringify({
      codec: chunk.codec ?? null,
      description: chunk.description ? toBase64(chunk.description) : null,
      packets: chunk.packets.map((p) => [p.data.byteLength, p.key ? 1 : 0, p.timestamp, p.duration]),
    }),
  );
  let size = 8 + header.byteLength;
  for (const packet of chunk.packets) size += packet.data.byteLength;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, MAGIC);
  view.setUint32(4, header.byteLength);
  out.set(header, 8);
  let at = 8 + header.byteLength;
  for (const packet of chunk.packets) {
    out.set(packet.data, at);
    at += packet.data.byteLength;
  }
  return out;
}

/** The chunk in a file's bytes, or null when the file is not a whole chunk. */
export function parseChunk(bytes: Uint8Array): ExportChunk | null {
  try {
    if (bytes.byteLength < 8) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(0) !== MAGIC) return null;
    const headerSize = view.getUint32(4);
    if (8 + headerSize > bytes.byteLength) return null;
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headerSize))) as {
      codec: string | null;
      description: string | null;
      packets: [number, number, number, number][];
    };
    const packets: ChunkPacket[] = [];
    let at = 8 + headerSize;
    for (const [size, key, timestamp, duration] of header.packets) {
      if (!Number.isFinite(size) || size < 0 || at + size > bytes.byteLength) return null;
      packets.push({ data: bytes.subarray(at, at + size), key: key === 1, timestamp, duration });
      at += size;
    }
    // A file cut short by a closed tab has fewer bytes than its header says.
    if (at !== bytes.byteLength || packets.length === 0) return null;
    return {
      codec: header.codec ?? undefined,
      description: header.description ? fromBase64(header.description) : undefined,
      packets,
    };
  } catch {
    return null;
  }
}

/** Chunks held in memory: for tests, and for a browser without OPFS writes. */
export class MemoryChunkStore implements ExportChunkStore {
  readonly files = new Map<string, Uint8Array>();
  async has(key: string): Promise<boolean> {
    return this.files.has(key);
  }
  async get(key: string): Promise<ExportChunk | null> {
    const bytes = this.files.get(key);
    return bytes ? parseChunk(bytes) : null;
  }
  async put(key: string, chunk: ExportChunk): Promise<void> {
    this.files.set(key, serializeChunk(chunk));
  }
  async prune(): Promise<void> {}
}

const DIRECTORY = "ae-export-chunks";
const MAX_AGE_MS = 14 * 24 * 3600 * 1000;
const MAX_BYTES = 2 * 2 ** 30;
/** Room left in the site's storage allowance below which chunks are not saved. */
const MIN_FREE_BYTES = 3 * 2 ** 30;
const REFRESH_AFTER_MS = 24 * 3600 * 1000;

type Directory = FileSystemDirectoryHandle & {
  entries?: () => AsyncIterableIterator<[string, FileSystemHandle]>;
};

class OpfsChunkStore implements ExportChunkStore {
  private full = false;
  constructor(private readonly directory: Directory) {}

  private async file(key: string): Promise<File | null> {
    try {
      const handle = await this.directory.getFileHandle(`${key}.bin`);
      return await handle.getFile();
    } catch {
      return null;
    }
  }

  async has(key: string): Promise<boolean> {
    const file = await this.file(key);
    return !!file && file.size > 8;
  }

  async get(key: string): Promise<ExportChunk | null> {
    const file = await this.file(key);
    if (!file) return null;
    let chunk: ExportChunk | null = null;
    try {
      chunk = parseChunk(new Uint8Array(await file.arrayBuffer()));
    } catch {
      chunk = null;
    }
    if (!chunk) {
      try {
        await this.directory.removeEntry(`${key}.bin`);
      } catch {}
      return null;
    }
    // Written again once a day it is used, so pruning by date keeps what is in use.
    if (Date.now() - file.lastModified > REFRESH_AFTER_MS) void this.put(key, chunk);
    return chunk;
  }

  async put(key: string, chunk: ExportChunk): Promise<void> {
    if (this.full) return;
    try {
      const bytes = serializeChunk(chunk);
      if (!(await hasRoomFor(bytes.byteLength))) {
        this.full = true;
        return;
      }
      const handle = await this.directory.getFileHandle(`${key}.bin`, { create: true });
      const writable = await handle.createWritable();
      await writable.write(bytes as Uint8Array<ArrayBuffer>);
      await writable.close();
    } catch (error) {
      // Out of room, or no write access here: carry on without saving chunks.
      this.full = true;
      console.warn("[ExportChunkStore] chunk not saved", error);
      try {
        await this.directory.removeEntry(`${key}.bin`);
      } catch {}
    }
  }

  async prune(): Promise<void> {
    if (!this.directory.entries) return;
    try {
      const files: { name: string; size: number; modified: number }[] = [];
      for await (const [name, handle] of this.directory.entries()) {
        if (handle.kind !== "file") continue;
        try {
          const file = await (handle as FileSystemFileHandle).getFile();
          files.push({ name, size: file.size, modified: file.lastModified });
        } catch {}
      }
      files.sort((a, b) => a.modified - b.modified);
      let total = files.reduce((sum, f) => sum + f.size, 0);
      const short = !(await hasRoomFor(0));
      const now = Date.now();
      for (const file of files) {
        const old = now - file.modified > MAX_AGE_MS;
        if (!old && total <= (short ? 0 : MAX_BYTES)) break;
        try {
          await this.directory.removeEntry(file.name);
          total -= file.size;
        } catch {}
      }
    } catch (error) {
      console.warn("[ExportChunkStore] prune failed", error);
    }
  }
}

async function hasRoomFor(bytes: number): Promise<boolean> {
  try {
    const estimate = await navigator.storage?.estimate?.();
    if (!estimate || estimate.quota === undefined || estimate.usage === undefined) return true;
    return estimate.quota - estimate.usage - bytes > MIN_FREE_BYTES;
  } catch {
    return true;
  }
}

let opened: Promise<ExportChunkStore | null> | null = null;

/** This site's chunk store, or null where the browser has none to offer. */
export function openExportChunkStore(): Promise<ExportChunkStore | null> {
  opened ??= (async () => {
    try {
      if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return null;
      const root = await navigator.storage.getDirectory();
      const directory = (await root.getDirectoryHandle(DIRECTORY, { create: true })) as Directory;
      // Safari's main thread cannot write OPFS files; find out before relying on it.
      const probe = await directory.getFileHandle(".probe", { create: true });
      if (typeof probe.createWritable !== "function") return null;
      return new OpfsChunkStore(directory);
    } catch {
      return null;
    }
  })();
  return opened;
}
