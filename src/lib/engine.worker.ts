/**
 * Reads and converts large files away from the page, so it stays responsive however long they
 * take. Files never leave the browser: the worker reads them from disk a chunk at a time and
 * writes the output to disk the same way.
 */
import { convertChunked, type ConvertProgress } from "./chunked";
import type { Format, Result } from "./conversion";
import type { ConvertOptions } from "./methods";
import { workerPool, type Pool } from "./pool";
import { scanFile, type Progress, type ScannedFile } from "./scan";
import { HandleSink, PrivateSink, freeSpace } from "./sinks";
import { MemorySink, type FileSink } from "./writers";

export type Target =
  { kind: "handle"; handle: FileSystemFileHandle } | { kind: "private" } | { kind: "memory" };

export type Request =
  | { type: "scan"; job: number; file: File }
  | {
      type: "convert";
      job: number;
      file: number;
      format: Format;
      options: ConvertOptions;
      target: Target;
    }
  | { type: "cancel"; job: number }
  | { type: "forget"; file: number }
  | { type: "discard"; name: string };

export type Reply =
  | { type: "progress"; job: number; progress: Progress | ConvertProgress }
  | { type: "scanned"; job: number; file: number; data: ScannedFile["data"] }
  | { type: "converted"; job: number; result: Result }
  | { type: "failed"; job: number; message: string; cancelled: boolean };

const port = self as unknown as {
  postMessage(reply: Reply): void;
  onmessage: ((event: MessageEvent<Request>) => void) | null;
};

const files = new Map<number, ScannedFile>();
const running = new Map<number, AbortController>();
let nextFile = 1;

/**
 * Workers that read and encode parts of a file at once: one per core, less one for the page,
 * and fewer on devices with little memory, as each holds a part of the file.
 */
let pool: Pool | null | undefined;
function poolOf(): Pool | null {
  if (pool !== undefined) return pool;
  const cores = navigator.hardwareConcurrency || 1;
  const memory = (navigator as { deviceMemory?: number }).deviceMemory ?? 8;
  const size = Math.min(cores - 1, memory <= 4 ? 4 : 12);
  pool =
    typeof Worker === "function" && size > 1
      ? workerPool(
          size,
          () => new Worker(new URL("./part.worker.ts", import.meta.url), { type: "module" }),
        )
      : null;
  return pool;
}

/** Progress is sent at most this often, so that messages don't outpace the page. */
const PROGRESS_MS = 200;

function reporter(job: number) {
  let last = 0;
  return (progress: Progress | ConvertProgress) => {
    const now = performance.now();
    if (now - last < PROGRESS_MS) return;
    last = now;
    port.postMessage({ type: "progress", job, progress });
  };
}

async function sinkFor(target: Target): Promise<FileSink> {
  if (target.kind === "handle")
    return new HandleSink(target.handle as unknown as ConstructorParameters<typeof HandleSink>[0]);
  if (target.kind === "private") return PrivateSink.open();
  return new MemorySink();
}

async function handle(request: Request) {
  if (request.type === "cancel") return running.get(request.job)?.abort();
  if (request.type === "forget") return void files.delete(request.file);
  if (request.type === "discard") return PrivateSink.remove(request.name);
  const { job } = request;
  const controller = new AbortController();
  running.set(job, controller);
  const { signal } = controller;
  try {
    if (request.type === "scan") {
      const pool = poolOf();
      const scanned = await scanFile(request.file, {
        onProgress: reporter(job),
        signal,
        ...(pool && { pool }),
      });
      const id = nextFile++;
      files.set(id, scanned);
      port.postMessage({ type: "scanned", job, file: id, data: scanned.data });
      return;
    }
    const scanned = files.get(request.file);
    if (!scanned) throw new Error("This file is no longer open. Add it again.");
    if (request.target.kind === "private") {
      const free = await freeSpace();
      if (free !== null && free < scanned.data.bytes / 2)
        throw new Error(
          "The browser doesnâ€™t have enough space for this output. Free up disk space, or use Chrome or Edge, which can save straight to a folder you choose.",
        );
    }
    const sink = await sinkFor(request.target);
    const pool = poolOf();
    const result = await convertChunked(scanned, request.format, request.options, sink, {
      onProgress: reporter(job),
      signal,
      ...(pool && { pool }),
    });
    port.postMessage({ type: "converted", job, result });
  } catch (error) {
    const cancelled = signal.aborted;
    const message = cancelled
      ? "Cancelled."
      : error instanceof Error
        ? error.message
        : "Conversion failed. Please check the input.";
    port.postMessage({ type: "failed", job, message, cancelled });
  } finally {
    running.delete(job);
  }
}

port.onmessage = (event) => void handle(event.data);
