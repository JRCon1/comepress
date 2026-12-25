/**
 * Workers that share the reading and encoding of a large file, one task each at a time. Values
 * every task of a job needs are shared once per worker rather than sent with each task.
 */
import { runTask, type Task } from "./tasks";

export interface Pool {
  /** Tasks that run at once. */
  readonly size: number;
  /** Runs a task when a worker is free. Aborting drops it, or stops the worker running it. */
  run<T>(task: Task, signal?: AbortSignal): Promise<T>;
  share(key: number, value: unknown): void;
  forget(key: number): void;
}

const aborted = (signal: AbortSignal) =>
  signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");

/**
 * Runs tasks here, one after another. `size` is how many parts work is planned in, so the same
 * splitting and merging run as with workers: for tests, and where workers can't start.
 */
export function localPool(size = 1): Pool {
  const shared = new Map<number, unknown>();
  let queue = Promise.resolve();
  return {
    size,
    run<T>(task: Task, signal?: AbortSignal) {
      const result = queue.then(async () => {
        if (signal?.aborted) throw aborted(signal);
        return (await runTask(task, shared, signal)).value as T;
      });
      queue = result.then(
        () => {},
        () => {},
      );
      return result;
    },
    share: (key, value) => void shared.set(key, value),
    forget: (key) => void shared.delete(key),
  };
}

export type PoolRequest =
  | { type: "share"; key: number; value: unknown }
  | { type: "forget"; key: number }
  | { type: "run"; id: number; task: Task };

export type PoolReply =
  { id: number; ok: true; value: unknown } | { id: number; ok: false; message: string };

interface Pending {
  id: number;
  task: Task;
  signal: AbortSignal | undefined;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

/** Runs tasks on `size` workers made by `create`, which run `serveTasks`. */
export function workerPool(size: number, create: () => Worker): Pool {
  const shared = new Map<number, unknown>();
  const queue: Pending[] = [];
  let nextId = 1;

  type Slot = { worker: Worker; job: Pending | null };
  /** Gives a slot a fresh worker, which learns every shared value. */
  const start = (slot: Slot) => {
    const worker = create();
    slot.worker = worker;
    slot.job = null;
    for (const [key, value] of shared)
      worker.postMessage({ type: "share", key, value } satisfies PoolRequest);
    worker.onmessage = (event: MessageEvent<PoolReply>) => {
      const { job } = slot;
      if (slot.worker !== worker || !job || job.id !== event.data.id) return;
      slot.job = null;
      if (event.data.ok) job.resolve(event.data.value);
      else job.reject(new Error(event.data.message));
      pump();
    };
    worker.onerror = (event) => {
      event.preventDefault();
      if (slot.worker !== worker) return;
      const { job } = slot;
      restart(slot);
      job?.reject(new Error(event.message || "A worker stopped unexpectedly."));
      pump();
    };
  };
  // A worker stopped mid-task is replaced by a fresh one.
  const restart = (slot: Slot) => {
    slot.worker.terminate();
    start(slot);
  };
  const slots: Slot[] = [];

  const pump = () => {
    for (;;) {
      const job = queue.shift();
      if (!job) return;
      if (job.signal?.aborted) {
        job.reject(aborted(job.signal));
        continue;
      }
      let slot = slots.find((s) => !s.job);
      if (!slot && slots.length < size) {
        slot = { job: null } as Slot;
        start(slot);
        slots.push(slot);
      }
      if (!slot) {
        queue.unshift(job);
        return;
      }
      slot.job = job;
      slot.worker.postMessage({ type: "run", id: job.id, task: job.task } satisfies PoolRequest);
    }
  };

  return {
    size,
    run<T>(task: Task, signal?: AbortSignal) {
      return new Promise<T>((resolve, reject) => {
        const job: Pending = {
          id: nextId++,
          task,
          signal,
          resolve: resolve as (value: unknown) => void,
          reject,
        };
        signal?.addEventListener(
          "abort",
          () => {
            const index = queue.indexOf(job);
            if (index >= 0) queue.splice(index, 1);
            const slot = slots.find((s) => s.job === job);
            if (slot) {
              restart(slot);
              pump();
            }
            reject(aborted(signal));
          },
          { once: true },
        );
        queue.push(job);
        pump();
      });
    },
    share(key, value) {
      shared.set(key, value);
      for (const { worker } of slots)
        worker.postMessage({ type: "share", key, value } satisfies PoolRequest);
    },
    forget(key) {
      shared.delete(key);
      for (const { worker } of slots)
        worker.postMessage({ type: "forget", key } satisfies PoolRequest);
    },
  };
}

/** Answers a pool's requests, in a worker. */
export function serveTasks(port: {
  postMessage(reply: PoolReply, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<PoolRequest>) => void) | null;
}) {
  const shared = new Map<number, unknown>();
  port.onmessage = async ({ data: request }) => {
    if (request.type === "share") return void shared.set(request.key, request.value);
    if (request.type === "forget") return void shared.delete(request.key);
    try {
      const { value, transfer } = await runTask(request.task, shared);
      port.postMessage({ id: request.id, ok: true, value }, transfer);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      port.postMessage({ id: request.id, ok: false, message });
    }
  };
}
