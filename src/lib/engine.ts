/**
 * The page's side of the conversion worker. Large files are read and converted there; the page
 * keeps only their first rows and totals.
 */
import type { ConvertProgress } from "./chunked";
import { outputName, type Dataset, type Format, type Result } from "./conversion";
import type { Reply, Request, Target } from "./engine.worker";
import type { ConvertOptions } from "./methods";
import type { Progress } from "./scan";

/** Files up to this size are read whole, which keeps every feature, such as sorting. */
export const WHOLE_FILE_BYTES = 20 * 1024 * 1024;

export type EngineProgress = Progress | ConvertProgress;

interface Pending {
  resolve: (reply: Reply) => void;
  reject: (error: Error) => void;
  onProgress?: ((progress: EngineProgress) => void) | undefined;
}

let worker: Worker | null = null;
let nextJob = 1;
const pending = new Map<number, Pending>();
/** Which worker file each large dataset came from. */
const opened = new WeakMap<Dataset, number>();

export class Cancelled extends Error {}

function engine(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL("./engine.worker.ts", import.meta.url), { type: "module" });
  worker.onmessage = ({ data: reply }: MessageEvent<Reply>) => {
    const job = pending.get(reply.job);
    if (!job) return;
    if (reply.type === "progress") return job.onProgress?.(reply.progress);
    pending.delete(reply.job);
    if (reply.type === "failed")
      job.reject(reply.cancelled ? new Cancelled(reply.message) : new Error(reply.message));
    else job.resolve(reply);
  };
  worker.onerror = (event) => {
    const error = new Error(event.message || "The conversion worker stopped unexpectedly.");
    for (const job of pending.values()) job.reject(error);
    pending.clear();
    worker = null;
  };
  return worker;
}

function send(
  request: Request,
  onProgress?: (progress: EngineProgress) => void,
  signal?: AbortSignal,
): Promise<Reply> {
  const job = "job" in request ? request.job : 0;
  return new Promise<Reply>((resolve, reject) => {
    pending.set(job, { resolve, reject, onProgress });
    signal?.addEventListener("abort", () => engine().postMessage({ type: "cancel", job }), {
      once: true,
    });
    engine().postMessage(request);
  });
}

/** Whether a dataset holds only the first rows of a file read in chunks. */
export const isLarge = (data: Dataset) => opened.has(data);

/** Rows in the whole file, not only those kept to show. */
export const rowCount = (data: Dataset) => data.stats?.rows ?? data.rows.length;

/** Reads a large file in the worker: its first rows, types and totals. */
export async function openLarge(
  file: File,
  onProgress?: (progress: EngineProgress) => void,
  signal?: AbortSignal,
): Promise<Dataset> {
  const reply = await send({ type: "scan", job: nextJob++, file }, onProgress, signal);
  if (reply.type !== "scanned") throw new Error("The file could not be read.");
  opened.set(reply.data, reply.file);
  return reply.data;
}

/** Lets the worker drop a large file that is no longer open. */
export function closeLarge(data: Dataset) {
  const file = opened.get(data);
  if (file !== undefined) engine().postMessage({ type: "forget", file } satisfies Request);
}

interface SavePicker {
  showSaveFilePicker?: (options: { suggestedName: string }) => Promise<FileSystemFileHandle>;
}

/**
 * Asks where to save the output, in browsers that can write straight to a chosen file. Must be
 * called from the click that starts the conversion. Null means the output is kept in the
 * browser's private storage and downloaded from there.
 */
export async function chooseDestination(
  data: Dataset,
  format: Format,
  options: ConvertOptions,
): Promise<FileSystemFileHandle | null> {
  const picker = (globalThis as SavePicker).showSaveFilePicker;
  if (!picker) return null;
  const gzipped = options.compression && !["parquet", "feather", "xlsx"].includes(format);
  const { name } = outputName(data, format, gzipped);
  return picker({ suggestedName: name });
}

/** Converts a large file in the worker, writing the output to disk as it goes. */
export async function convertLarge(
  data: Dataset,
  format: Format,
  options: ConvertOptions,
  destination: FileSystemFileHandle | null,
  onProgress?: (progress: EngineProgress) => void,
  signal?: AbortSignal,
): Promise<Result> {
  const file = opened.get(data);
  if (file === undefined) throw new Error("This file is no longer open. Add it again.");
  const target: Target = destination
    ? { kind: "handle", handle: destination }
    : { kind: "private" };
  const job = nextJob++;
  const reply = await send(
    { type: "convert", job, file, format, options, target },
    onProgress,
    signal,
  );
  if (reply.type !== "converted") throw new Error("Conversion failed.");
  return { ...reply.result, ...(destination && { savedTo: destination.name }) };
}

/** Frees the private storage a large result's file takes. */
export function discardResult(result: Result) {
  if (!worker || result.savedTo || !(result.blob instanceof File)) return;
  if (result.blob.name.startsWith("output-"))
    worker.postMessage({ type: "discard", name: result.blob.name } satisfies Request);
}
