/**
 * Converts a file read in chunks, holding one chunk of rows at a time. The plan is made from the
 * totals of the first read; rounding and Unix times change values, so they take their own reads
 * first, to plan from the totals of the changed values.
 *
 * With a pool of workers, and a file whose first read noted where its rows start, every read is
 * split into runs of one row group each. Workers read, measure and encode runs at once, and the
 * results are taken in order, so the output is the same as when written in one pass.
 */
import {
  checkPlan,
  outputName,
  resultOf,
  type Dataset,
  type Format,
  type Result,
} from "./conversion";
import {
  changeRows,
  changedTimes,
  changesFor,
  planColumns,
  unixUnitOf,
  type Changes,
} from "./fidelity";
import type { ConvertOptions } from "./methods";
import type { Pool } from "./pool";
import { unitsOf, type Layout, type Progress, type ScannedFile } from "./scan";
import { collectStats, mergeDatasetStats, statsOf, type DatasetStats } from "./stats";
import { mergeDisplay, unpackStats, type UnitJob, type UnitResult } from "./tasks";
import type { TimeUnit } from "./time";
import { CHOICE_EVERY, ROW_GROUP, openAssembler, openWriter, type FileSink } from "./writers";
import { linkedSignal } from "./utils";

export type Stage = "measuring" | "writing";

export interface ConvertProgress extends Progress {
  stage: Stage;
  /** Which read of the file this is, of how many. */
  pass: number;
  passes: number;
}

export interface ChunkedOptions {
  onProgress?: (progress: ConvertProgress) => void;
  signal?: AbortSignal;
  chunkBytes?: number;
  /** Workers to read and encode runs of rows at once. */
  pool?: Pool;
}

let nextJob = 1;

/**
 * Runs one read of the file as runs of rows on the pool, giving each run's result in order.
 * At most two runs per worker wait at once, so results that finish early don't pile up. With
 * `follow`, a Parquet row group that doesn't lead its block of CHOICE_EVERY starts once the
 * block's first has chosen its encodings, from those choices.
 */
async function* runUnits(
  pool: Pool,
  file: ScannedFile,
  layout: Layout,
  job: Omit<UnitJob, "file" | "layout">,
  signal: AbortSignal | undefined,
  onProgress: (progress: Progress) => void,
  follow = false,
): AsyncGenerator<UnitResult> {
  const rows = statsOf(file.data).rows;
  const units = unitsOf(layout, rows, ROW_GROUP, file.file.size);
  const key = nextJob++;
  pool.share(key, { ...job, file: file.file, layout } satisfies UnitJob);
  const { signal: linked, abort } = linkedSignal(signal);
  const window = pool.size * 2;
  const pending: Promise<UnitResult>[] = [];
  // The first row group of each block, which those after it wait for.
  const leads = new Map<number, Promise<UnitResult>>();
  const start = (index: number) => {
    const task = { kind: "unit", job: key, unit: units[index]!, index } as const;
    const lead = index - (index % CHOICE_EVERY);
    if (!follow || lead === index) {
      const run = pool.run<UnitResult>(task, linked);
      if (follow) leads.set(index, run);
      leads.delete(index - 2 * CHOICE_EVERY);
      return run;
    }
    return leads
      .get(lead)!
      .then((first) =>
        pool.run<UnitResult>(
          first.kind === "encoded" && first.unit.kind === "parquet"
            ? { ...task, earlier: first.unit.group.choices }
            : task,
          linked,
        ),
      );
  };
  let next = 0;
  let read = 0;
  try {
    for (const unit of units) {
      while (next < units.length && pending.length < window) {
        const run = start(next);
        run.catch(() => {});
        pending.push(run);
        next++;
      }
      const result = await pending.shift()!;
      read += unit.count;
      onProgress({ done: unit.until, total: file.file.size, rows: read });
      yield result;
    }
  } finally {
    abort();
    pool.forget(key);
  }
}

/** A dataset with only what writers need, to send to every worker. */
function forWorkers(data: Dataset): Dataset {
  const stats = statsOf(data);
  const columns = new Map(
    [...stats.columns].map(([column, totals]) => [column, { ...totals, distinct: null }]),
  );
  return { ...data, rows: [], stats: { ...stats, columns } };
}

export async function convertChunked(
  file: ScannedFile,
  format: Format,
  options: ConvertOptions,
  sink: FileSink,
  { onProgress, signal, chunkBytes, pool }: ChunkedOptions = {},
): Promise<Result> {
  const start = performance.now();
  const source = file.data;
  if (options.sortBy)
    throw new Error(
      "Sorting needs the whole file in memory, so it isn’t available for a file this large. Turn sorting off to convert it.",
    );
  const { unix, floats, removed } = changesFor(source, options);
  const changing = unix.size > 0 || floats.length > 0;
  const passes = 1 + (unix.size ? 1 : 0) + (changing ? 1 : 0);
  const parallel =
    pool && file.layout && statsOf(source).rows > 0 ? { pool, layout: file.layout } : null;
  let pass = 0;
  const report = (stage: Stage) => {
    const at = ++pass;
    return (progress: Progress) => onProgress?.({ ...progress, stage, pass: at, passes });
  };
  const read = (stage: Stage) =>
    file.rows({
      ...(signal && { signal }),
      ...(chunkBytes && { chunkBytes }),
      onProgress: report(stage),
    });
  const units = (job: Omit<UnitJob, "file" | "layout">, stage: Stage, follow = false) =>
    runUnits(parallel!.pool, file, parallel!.layout, job, signal, report(stage), follow);

  const changes: Changes = { unix: new Map(), floats, places: options.places };
  const rounded = new Map<string, number>();
  let data = source;
  if (unix.size) {
    const display = new Map<string, TimeUnit>();
    if (parallel) {
      const columns = [...unix];
      for await (const result of units(
        { changes: null, work: { kind: "unix", columns } },
        "measuring",
      ))
        if (result.kind === "unix") mergeDisplay(display, result.display);
    } else {
      for await (const rows of read("measuring"))
        for (const [column, unit] of unix)
          display.set(
            column,
            unixUnitOf(
              rows.map((row) => row[column] ?? null),
              unit,
              display.get(column),
            ),
          );
    }
    for (const [column, unit] of unix)
      changes.unix.set(column, { unit, display: display.get(column) ?? "s" });
  }
  if (changing) {
    const times = changedTimes(source, unix);
    const meta = { times, ...(source.decimals && { decimals: source.decimals }) };
    let stats: DatasetStats = collectStats([], source.columns, meta);
    if (parallel) {
      for await (const result of units({ changes, work: { kind: "stats", meta } }, "measuring")) {
        if (result.kind !== "stats") continue;
        stats = mergeDatasetStats(stats, unpackStats(result, stats), true);
        for (const [column, n] of result.rounded)
          rounded.set(column, (rounded.get(column) ?? 0) + n);
      }
    } else {
      for await (const rows of read("measuring"))
        stats = mergeDatasetStats(
          stats,
          collectStats(changeRows(rows, changes, rounded), source.columns, meta),
        );
    }
    data = { ...source, times, stats, rows: changeRows(source.rows, changes, new Map()) };
  }

  const fidelity = planColumns({ data, rounded, removed, unix }, format, options);
  const plan = checkPlan(fidelity, format, options);
  try {
    let count = 0;
    const assembler = parallel && (await openAssembler(format, plan, options, sink));
    let summary;
    if (assembler) {
      const work = { kind: "encode", format, data: forWorkers(data), plan, options } as const;
      const job = { changes: changing ? changes : null, work };
      for await (const result of units(job, "writing", format === "parquet"))
        if (result.kind === "encoded") await assembler.add(result.unit);
      count = statsOf(source).rows;
      summary = await assembler.finish();
    } else {
      const writer = await openWriter(format, data, plan, options, sink);
      if (parallel) {
        const job = { changes: changing ? changes : null, work: { kind: "rows" } } as const;
        for await (const result of units(job, "writing")) {
          if (result.kind !== "rows") continue;
          await writer.add(result.rows);
          count += result.rows.length;
        }
      } else {
        for await (const rows of read("writing")) {
          await writer.add(changing ? changeRows(rows, changes, new Map()) : rows);
          count += rows.length;
        }
      }
      summary = await writer.finish();
    }
    const { name, type } = outputName(source, format, summary.isGzipFile);
    const blob = await sink.close(type);
    const run = { source, data, format, options, fidelity, sortBy: "", rows: count, start };
    return resultOf({ ...run, name, blob }, summary);
  } catch (error) {
    await sink.discard?.();
    throw error;
  }
}
