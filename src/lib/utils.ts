import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// Column names come from files, and a plain lookup of a name such as "__proto__" or "constructor"
// finds Object.prototype instead of nothing. Records keyed by column name go through these.

/** A record's own value for a key, never one inherited from Object.prototype. */
export function own<T>(
  record: Readonly<Record<string, T>> | undefined,
  key: string,
): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Sets a key as an own property, which plain assignment doesn't do for "__proto__". */
export function put<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** A signal that aborts with `signal`, or when `abort` is called. */
export function linkedSignal(signal?: AbortSignal) {
  const controller = new AbortController();
  const stop = () => controller.abort(signal?.reason);
  if (signal?.aborted) stop();
  else signal?.addEventListener("abort", stop, { once: true });
  return {
    signal: controller.signal,
    abort: () => {
      signal?.removeEventListener("abort", stop);
      controller.abort();
    },
  };
}
