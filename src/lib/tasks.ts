/**
 * The work a pool's workers do: reading a part of a file, and reading, measuring or encoding a run
 * of its rows. Plain data in and out, so it can run in a worker or right here.
 */
import type { Dataset, Format, Row } from "./conversion";
import { changeRows, unixUnitOf, type Changes, type Fidelity } from "./fidelity";
import type { ConvertOptions } from "./methods";
import { WORKER_CHUNK, scanPart, unitRows, type Layout, type PartTask, type Unit } from "./scan";
import { collectStats, type DatasetStats } from "./stats";
import { finer, type TimeUnit } from "./time";
import { encodeUnit, encodesInParts, type Choices, type EncodedUnit } from "./writers";

/** What every run of one conversion shares, sent to each worker once. */
export interface UnitJob {
  file: Blob;
  layout: Layout;
  /** Unix times and rounding, applied as rows are read. Measuring Unix times reads them as they are. */
  changes: Changes | null;
  work:
    | { kind: "rows" }
    | { kind: "unix"; columns: [string, TimeUnit][] }
    | { kind: "stats"; meta: Pick<Dataset, "times" | "decimals"> }
    | { kind: "encode"; format: Format; data: Dataset; plan: Fidelity[]; options: ConvertOptions };
}

export type Task =
  | { kind: "scan"; task: PartTask }
  /** `earlier` holds the encodings an earlier Parquet row group chose, to start from. */
  | { kind: "unit"; job: number; unit: Unit; index: number; earlier?: Choices };

export type UnitResult =
  | { kind: "rows"; rows: Row[] }
  | { kind: "unix"; display: [string, TimeUnit][] }
  | {
      kind: "stats";
      /** Totals without their distinct texts, which come packed as JSON, one string a column. */
      stats: DatasetStats;
      distinct: [string, string | null][];
      rounded: [string, number][];
    }
  | { kind: "encoded"; unit: EncodedUnit };

/** Runs a task; `transfer` lists the buffers a worker can hand back without copying. */
export async function runTask(
  task: Task,
  shared: ReadonlyMap<number, unknown>,
  signal?: AbortSignal,
): Promise<{ value: unknown; transfer: ArrayBuffer[] }> {
  if (task.kind === "scan") return { value: await scanPart(task.task, signal), transfer: [] };
  const job = shared.get(task.job) as UnitJob | undefined;
  if (!job) throw new Error("A worker was given a run of rows without its conversion.");
  let rows: Row[] = [];
  const read = { chunkBytes: WORKER_CHUNK, ...(signal && { signal }) };
  for await (const batch of unitRows(job.file, job.layout, task.unit, read))
    rows = rows.length ? rows.concat(batch) : batch;
  const { work, changes } = job;
  if (work.kind === "unix") {
    const display = work.columns.map(([column, unit]): [string, TimeUnit] => [
      column,
      unixUnitOf(
        rows.map((row) => row[column] ?? null),
        unit,
      ),
    ]);
    return { value: { kind: "unix", display } satisfies UnitResult, transfer: [] };
  }
  const rounded = new Map<string, number>();
  if (changes) rows = changeRows(rows, changes, rounded);
  if (work.kind === "rows")
    return { value: { kind: "rows", rows } satisfies UnitResult, transfer: [] };
  if (work.kind === "stats") {
    const stats = collectStats(rows, job.layout.columns, work.meta);
    const distinct: [string, string | null][] = [];
    for (const [column, totals] of stats.columns) {
      distinct.push([column, totals.distinct && JSON.stringify([...totals.distinct])]);
      totals.distinct = null;
    }
    const value: UnitResult = { kind: "stats", stats, distinct, rounded: [...rounded] };
    return { value, transfer: [] };
  }
  const { format, data, plan, options } = work;
  if (!encodesInParts(format)) throw new Error(`Workers can't encode ${format} files.`);
  const unit = await encodeUnit(format, data, plan, options, rows, task.index === 0, task.earlier);
  const bytes = unit.kind === "parquet" ? unit.group.bytes : unit.piece.bytes;
  return {
    value: { kind: "encoded", unit } satisfies UnitResult,
    transfer: [bytes.buffer as ArrayBuffer],
  };
}

/** The finer of two Unix display units for each column. */
export function mergeDisplay(
  into: Map<string, TimeUnit>,
  display: readonly [string, TimeUnit][],
): Map<string, TimeUnit> {
  for (const [column, unit] of display) {
    const earlier = into.get(column);
    into.set(column, earlier ? finer(earlier, unit) : unit);
  }
  return into;
}

/** A run's totals with their distinct texts read back, where the runs before still need them. */
export function unpackStats(
  result: Extract<UnitResult, { kind: "stats" }>,
  before: DatasetStats,
): DatasetStats {
  for (const [column, packed] of result.distinct) {
    const totals = result.stats.columns.get(column);
    const needed = before.columns.get(column)?.distinct !== null;
    if (totals && packed !== null && needed)
      totals.distinct = new Set(JSON.parse(packed) as string[]);
  }
  return result.stats;
}
