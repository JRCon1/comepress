/**
 * Where large outputs are written, from the conversion worker: a file the person chose on their
 * disk, or the browser's private file storage, from which the download is then read. Either way
 * the output never has to fit in memory.
 */
import type { FileSink, Sink } from "./writers";

/** Writes are gathered into blocks of this size, since each write to disk has a cost of its own. */
const BLOCK = 4 * 1024 * 1024;

/** Gathers small writes into large blocks. */
class Blocks {
  private parts: Uint8Array[] = [];
  private held = 0;
  constructor(private readonly target: Sink) {}
  async write(bytes: Uint8Array) {
    this.parts.push(bytes);
    this.held += bytes.length;
    if (this.held >= BLOCK) await this.flush();
  }
  async flush() {
    if (!this.held) return;
    const block = new Uint8Array(this.held);
    let at = 0;
    for (const part of this.parts) {
      block.set(part, at);
      at += part.length;
    }
    this.parts = [];
    this.held = 0;
    await this.target.write(block);
  }
}

interface Writable {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}
interface SaveHandle {
  createWritable(): Promise<Writable>;
  getFile(): Promise<File>;
}

/** A file the person chose with the browser's save dialog. */
export class HandleSink implements FileSink {
  size = 0;
  private writable: Writable | null = null;
  private readonly blocks = new Blocks({
    write: async (block) => {
      this.writable ??= await this.handle.createWritable();
      await this.writable.write(block);
    },
  });
  constructor(private readonly handle: SaveHandle) {}
  async write(bytes: Uint8Array) {
    this.size += bytes.length;
    await this.blocks.write(bytes);
  }
  async close() {
    await this.blocks.flush();
    this.writable ??= await this.handle.createWritable();
    await this.writable.close();
    return this.handle.getFile();
  }
  async discard() {
    await this.writable?.abort().catch(() => undefined);
  }
}

interface SyncAccess {
  write(data: Uint8Array, options: { at: number }): number;
  flush(): void;
  close(): void;
}
interface StoredFile {
  createSyncAccessHandle(): Promise<SyncAccess>;
  getFile(): Promise<File>;
}
interface Folder {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<Folder>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<StoredFile>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  keys(): AsyncIterable<string>;
}
interface Storage {
  getDirectory(): Promise<Folder>;
  estimate(): Promise<{ quota?: number; usage?: number }>;
}
interface Locks {
  request(name: string, callback: () => Promise<void>): Promise<void>;
  query(): Promise<{ held?: { name?: string }[] }>;
}

const storage = () =>
  (globalThis.navigator as unknown as { storage?: Partial<Storage> } | undefined)?.storage;
const locks = () => (globalThis.navigator as unknown as { locks?: Locks } | undefined)?.locks;

const PREFIX = "session-";
let session: Promise<Folder> | null = null;

/**
 * This page's folder in the browser's private storage. Each open page holds a lock named after
 * its folder for as long as it lives, so the folders of pages that have closed can be removed.
 */
function sessionFolder(): Promise<Folder> {
  session ??= (async () => {
    const getDirectory = storage()?.getDirectory;
    if (!getDirectory) throw new Error("This browser has no private file storage.");
    const root = await getDirectory.call(storage());
    const base = await root.getDirectoryHandle("comepress", { create: true });
    const name = `${PREFIX}${crypto.randomUUID()}`;
    const lock = locks();
    if (lock) {
      await new Promise<void>((held) => {
        void lock.request(name, () => {
          held();
          return new Promise<void>(() => undefined);
        });
      });
      const alive = new Set(((await lock.query()).held ?? []).map((l) => l.name));
      for await (const entry of base.keys())
        if (entry.startsWith(PREFIX) && !alive.has(entry))
          await base.removeEntry(entry, { recursive: true }).catch(() => undefined);
    }
    return base.getDirectoryHandle(name, { create: true });
  })();
  return session;
}

/** Whether the browser can keep large outputs in its private file storage. */
export async function hasPrivateStorage() {
  try {
    await sessionFolder();
    return true;
  } catch {
    return false;
  }
}

/** Space the browser will still let this site use, in bytes, if it says. */
export async function freeSpace(): Promise<number | null> {
  const estimate = await storage()?.estimate?.call(storage());
  if (!estimate?.quota) return null;
  return estimate.quota - (estimate.usage ?? 0);
}

/** A file in the browser's private storage, removed when the page closes or it is discarded. */
export class PrivateSink implements FileSink {
  size = 0;
  private constructor(
    private readonly folder: Folder,
    readonly name: string,
    private readonly file: StoredFile,
    private readonly access: SyncAccess,
  ) {}

  static async open(): Promise<PrivateSink> {
    const folder = await sessionFolder();
    const name = `output-${crypto.randomUUID()}`;
    const file = await folder.getFileHandle(name, { create: true });
    return new PrivateSink(folder, name, file, await file.createSyncAccessHandle());
  }

  write(bytes: Uint8Array) {
    let at = 0;
    while (at < bytes.length)
      at += this.access.write(bytes.subarray(at), { at: this.size + at }) || bytes.length;
    this.size += bytes.length;
  }
  async close() {
    this.access.flush();
    this.access.close();
    return this.file.getFile();
  }
  async discard() {
    try {
      this.access.close();
    } catch {
      // Already closed.
    }
    await PrivateSink.remove(this.name);
  }
  static async remove(name: string) {
    const folder = await sessionFolder();
    await folder.removeEntry(name).catch(() => undefined);
  }
}
