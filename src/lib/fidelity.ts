import type { Cell, Dataset, Format, Row } from "./conversion";
import {
  AUDIENCES,
  DEFAULT_OPTIONS,
  columnChoice,
  type Audience,
  type ConvertOptions,
  type EncodingChoice,
  type TextStyle,
} from "./methods";
import {
  EXCEL_EARLIEST_NS,
  collectStats,
  columnStats,
  emptyTimeStats,
  statsOf,
  unitOf,
  type ColumnStats,
} from "./stats";
import { own, put } from "./utils";
import { NS_PER, UNITS, UNIT_NAMES, finer, formatTime, parseTime, type TimeUnit } from "./time";

export { EXCEL_CELL_LIMIT, isFormulaLike } from "./stats";

export type ColumnType =
  "null" | "mixed" | "int64" | "float64" | "boolean" | "string" | "timestamp" | "date";
export type StoredType =
  | Exclude<ColumnType, "mixed">
  | "int8"
  | "int16"
  | "int32"
  | "float32"
  | "decimal"
  | "uuid"
  | "removed";
/** A Parquet encoding to try. AUTO lets the writer use a dictionary wherever it pays off. */
export type ParquetEncoding =
  | "AUTO"
  | "PLAIN"
  | "RLE"
  | "RLE_DICTIONARY"
  | "DELTA_BINARY_PACKED"
  | "BYTE_STREAM_SPLIT"
  | "DELTA_BYTE_ARRAY"
  | "DELTA_LENGTH_BYTE_ARRAY"
  | "ALP";

/** How one column is stored. Writers follow it exactly, so it is also the report. */
export interface Fidelity {
  column: string;
  source: ColumnType;
  target: StoredType;
  affected: number;
  note: string;
  /** Dates and times: the stored unit, and whether values are UTC instants. */
  unit?: TimeUnit;
  utc?: boolean;
  zone?: string;
  /** Exact decimals: digits in all and after the point. */
  precision?: number;
  scale?: number;
  /** Parquet encodings to try. The smallest result is kept. */
  encodings?: ParquetEncoding[];
  /** False stores the column without compression. */
  compress?: boolean;
}

interface Profile {
  type: ColumnType;
  min: number;
  max: number;
  nulls: number;
}

/** Type, range and null count of a column, from its totals. */
export function profileOf(data: Dataset, column: string): Profile {
  const stats = columnStats(data, column);
  const kinds = [stats.numbers, stats.booleans, stats.strings].filter((n) => n > 0).length;
  // A decimal column whose values happen to be whole stays a decimal column.
  const declared = own(data.numbers, column);
  const integers = !stats.fractional && !(declared?.startsWith("float") || declared === "decimal");
  let type: ColumnType =
    kinds === 0
      ? "null"
      : kinds > 1
        ? "mixed"
        : stats.numbers
          ? integers
            ? "int64"
            : "float64"
          : stats.booleans
            ? "boolean"
            : "string";
  const time = own(data.times, column);
  if (time && type === "string") type = time.unit === "date" ? "date" : "timestamp";
  return { type, min: stats.min, max: stats.max, nulls: stats.nulls };
}

interface TimeValues {
  ns: (bigint | null)[];
  /** The finest unit the text of any value uses. */
  textUnit: TimeUnit;
  /** Values whose text states an offset other than UTC. */
  offsets: number;
}
const timeCache = new WeakMap<Dataset, Map<string, TimeValues>>();

/** A date or time column's values in nanoseconds. */
export function timeValuesOf(data: Dataset, column: string): TimeValues {
  let columns = timeCache.get(data);
  if (!columns) timeCache.set(data, (columns = new Map()));
  let result = columns.get(column);
  if (!result) {
    let textUnit: TimeUnit = "date";
    let offsets = 0;
    const ns = data.rows.map((row) => {
      const value = row[column];
      const parsed = typeof value === "string" ? parseTime(value) : null;
      if (!parsed) return null;
      textUnit = finer(textUnit, parsed.unit);
      if (parsed.offset) offsets++;
      return parsed.ns;
    });
    columns.set(column, (result = { ns, textUnit, offsets }));
  }
  return result;
}

/** The fewest bits, out of 8, 16, 32 and 64, that hold every whole number from min to max. */
export function bitsFor(min: number, max: number): 8 | 16 | 32 | 64 {
  for (const bits of [8, 16, 32] as const) {
    const limit = 2 ** (bits - 1);
    if (min >= -limit && max < limit) return bits;
  }
  return 64;
}

/** The most columns an Excel sheet holds. */
export const EXCEL_COLUMN_LIMIT = 16_384;

export const isNonFinite = (value: unknown) => typeof value === "number" && !Number.isFinite(value);

// Names Spark refuses to write, and older versions refuse to read, in Parquet.
const SPARK_UNSAFE_NAME = /[ ,;{}()\n\t=]/;
// pandas' default nanosecond timestamps cover 1677-09-21 to 2262-04-11.
const PANDAS_NS_RANGE = [-9_223_372_036_854_775_807n, 9_223_372_036_854_775_807n] as const;

const plural = (count: number, noun: string) =>
  `${count.toLocaleString("en-US")} ${noun}${count === 1 ? "" : "s"}`;

/** How text formats spell special values in a column: the audience's, or the source's for "any". */
export function styleFor(data: Dataset, column: string, audience: Audience): TextStyle {
  const style = AUDIENCES[audience].text;
  if (audience !== "any") return style;
  return { ...style, ...own(data.spellings, column) };
}

export type ReportOptions = ConvertOptions;

/** Columns the methods that change the data apply to: Unix times, rounding and removal. */
export function changesFor(data: Dataset, options: ReportOptions) {
  const { places, dropEmpty } = options;
  const unix = new Map<string, TimeUnit>();
  const mode = (column: string) => columnChoice(options, column).mode;
  for (const column of data.columns) {
    const unit = columnChoice(options, column).unixTime;
    if (unit && profileOf(data, column).type === "int64") unix.set(column, unit);
  }
  const floats =
    places === null
      ? []
      : data.columns.filter((c) => mode(c) === "shrink" && profileOf(data, c).type === "float64");
  const empty =
    dropEmpty && statsOf(data).rows
      ? data.columns.filter((c) => mode(c) === "shrink" && profileOf(data, c).type === "null")
      : [];
  const removed = new Set(empty.length < data.columns.length ? empty : []);
  return { unix, floats, removed };
}

/** Unix times are written in the coarsest unit their values need, at least whole seconds. */
export function unixUnitOf(values: readonly Cell[], unit: TimeUnit, start: TimeUnit = "s") {
  let display = start;
  for (const value of values)
    if (typeof value === "number" && display !== "ns")
      display = unitOf(BigInt(value) * NS_PER[unit], display);
  return display;
}

export interface Changes {
  /** Unix time columns: the unit of their numbers, and the unit their times are written in. */
  unix: Map<string, { unit: TimeUnit; display: TimeUnit }>;
  floats: string[];
  places: number | null;
}

/** Applies Unix times and rounding to rows, counting each value rounding changes. */
export function changeRows(rows: readonly Row[], changes: Changes, rounded: Map<string, number>) {
  const { unix, floats, places } = changes;
  return rows.map((row): Row => {
    const copy = { ...row };
    for (const [column, { unit, display }] of unix) {
      const value = row[column];
      if (typeof value === "number")
        copy[column] = formatTime(BigInt(value) * NS_PER[unit], display, true);
    }
    for (const column of floats) {
      const value = row[column];
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      // Adding 0 turns -0 into 0.
      const next = Number(value.toFixed(places ?? 0)) + 0;
      if (next !== value) rounded.set(column, (rounded.get(column) ?? 0) + 1);
      copy[column] = next;
    }
    return copy;
  });
}

/** The times of the data once Unix time columns become UTC times. */
export function changedTimes(data: Dataset, unix: ReadonlyMap<string, TimeUnit>) {
  const times = { ...data.times };
  for (const [column, unit] of unix) put(times, column, { unit, utc: true });
  return times;
}

/** Applies the methods that change the data itself: Unix times, rounding and removing columns. */
export function prepare(data: Dataset, options: ReportOptions) {
  const rounded = new Map<string, number>();
  const { unix, floats, removed } = changesFor(data, options);
  let result = data;
  if (unix.size || floats.length) {
    const units = new Map(
      [...unix].map(([column, unit]) => {
        const values = data.rows.map((row) => row[column] ?? null);
        return [column, { unit, display: unixUnitOf(values, unit) }] as const;
      }),
    );
    const rows = changeRows(data.rows, { unix: units, floats, places: options.places }, rounded);
    const times = changedTimes(data, unix);
    // Totals gathered while reading describe the rows before these changes. A file read in
    // chunks keeps them for the columns that don't change; the changed columns are estimated
    // from the rows at hand until the conversion reads them all.
    const { stats: before, ...rest } = data;
    result = { ...rest, rows, times };
    if (before) {
      const meta = { times, ...(data.decimals && { decimals: data.decimals }) };
      const estimated = collectStats(rows, data.columns, meta).columns;
      const columns = new Map(before.columns);
      for (const column of [...unix.keys(), ...floats]) columns.set(column, estimated.get(column)!);
      result.stats = { ...before, columns };
    }
  }
  return { data: result, rounded, removed, unix };
}

const ENCODING_OF: Record<Exclude<EncodingChoice, "auto">, ParquetEncoding[]> = {
  plain: ["PLAIN"],
  dictionary: ["RLE_DICTIONARY"],
  delta: ["DELTA_BINARY_PACKED"],
  runs: ["RLE"],
  split: ["BYTE_STREAM_SPLIT"],
  prefix: ["DELTA_BYTE_ARRAY", "DELTA_LENGTH_BYTE_ARRAY"],
  alp: ["ALP"],
};

/** Which encodings each stored type can use in Parquet. */
function encodingsFor(target: StoredType): EncodingChoice[] {
  if (target === "boolean") return ["plain", "runs"];
  if (target === "float32" || target === "float64") return ["plain", "dictionary", "split", "alp"];
  if (target === "string") return ["plain", "dictionary", "prefix"];
  if (target === "uuid") return ["plain", "dictionary"];
  if (target === "null" || target === "removed") return ["plain"];
  return ["plain", "dictionary", "delta"]; // Whole numbers, dates, times and decimals.
}

/** The encodings a column may use in Parquet, for the choice menu of each column. */
export const encodingChoicesFor = (target: StoredType): EncodingChoice[] => [
  "auto",
  ...encodingsFor(target),
];

/** How each column is stored in the output. Writers follow this plan, so it also is the report. */
export function planColumns(
  { data, rounded, removed, unix }: ReturnType<typeof prepare>,
  format: Format,
  options: ReportOptions,
): Fidelity[] {
  const isText = format === "csv" || format === "tsv";
  const isTyped = format === "parquet" || format === "feather";
  const fromText = ["csv", "tsv"].includes(data.format);
  // Times found in CSV or JSON text were text to begin with.
  const timesFromText = fromText || ["json", "jsonl"].includes(data.format);
  const { audience } = options;
  const lowerNames = data.columns.map((c) => c.toLowerCase());
  // Empty rows at the end of a sheet look like the end of the sheet, so Excel can't keep them.
  const firstKept = data.columns.find((c) => !removed.has(c));
  // Removed columns are empty, so they never make a row look filled.
  const totals = statsOf(data);
  const trailingEmpty = format === "xlsx" ? totals.trailingEmpty : 0;

  return data.columns.map((column): Fidelity => {
    const { type: source, min, max, nulls } = profileOf(data, column);
    const stats: ColumnStats = columnStats(data, column);
    const filled = totals.rows - nulls;
    if (removed.has(column)) {
      const note = "Empty column removed";
      return { column, source, target: "removed", affected: totals.rows, note };
    }
    const choice = columnChoice(options, column);
    const keep = choice.mode === "keep";

    const declared = own(data.numbers, column);
    const declaredDecimal = own(data.decimals, column);
    const time = own(data.times, column);
    const storage: Partial<Fidelity> = {};
    let target: StoredType = source === "mixed" ? "string" : source;
    let affected = 0;
    const notes: string[] = [];
    const change = (cells: number, note: string) => {
      affected = Math.max(affected, cells);
      notes.push(note);
    };

    const roundedCells = rounded.get(column) ?? 0;
    if (roundedCells)
      change(
        roundedCells,
        `${plural(roundedCells, "value")} rounded to ${plural(options.places ?? 0, "decimal place")}`,
      );
    const unixUnit = unix.get(column);
    if (unixUnit)
      change(filled, `Read as Unix time in ${UNIT_NAMES[unixUnit]} and stored as UTC times`);

    if (isText) {
      const style = styleFor(data, column, audience);
      target = source === "null" ? "null" : "string";
      if (source !== "string" && source !== "null") {
        if (!(time ? timesFromText : fromText) && !unixUnit)
          change(filled, "Text format loses type information; download the schema sidecar");
        else if (source === "float64")
          notes.push(
            "Numbers keep their value but may be written differently, such as 1.50 as 1.5",
          );
      }
      if (time && style.time.separator === " ") {
        notes.push("Times written as 2026-12-01 09:30:00, which Excel recognises");
        if (time.utc) change(filled, "Excel has no time zones, so UTC times lose their Z");
      }
      const isTextual = source === "string" || source === "mixed";
      const lookalikes = isTextual ? (stats.words[style.null] ?? 0) : 0;
      if (lookalikes)
        change(
          lookalikes,
          style.null
            ? `${plural(lookalikes, "text")} reading “${style.null}” can’t be told apart from missing values`
            : `${plural(lookalikes, "empty text")} can’t be told apart from null`,
        );
      const spelled = own(data.spellings, column);
      if (spelled?.null !== undefined && spelled.null !== style.null && nulls)
        notes.push(`Missing values written as “${style.null}” instead of “${spelled.null}”`);
      if (spelled?.true !== undefined && spelled.true !== style.true)
        notes.push(`True and false written as ${style.true} and ${style.false}`);
    } else if (source === "mixed" && isTyped) {
      change(filled, "Mixed values converted to strings");
    } else if ((source === "timestamp" || source === "date") && time) {
      const { finest, offsets, min: earliest, max: latest } = stats.time ?? emptyTimeStats();
      if (offsets && (isTyped || format === "xlsx"))
        change(
          offsets,
          `${plural(offsets, "time")} stated a UTC offset; stored as the same moment in UTC, without the offset`,
        );
      if (isTyped) {
        const readable = AUDIENCES[audience].finestTime;
        // Whole days count as dates only where the column may become a date column.
        const fitsAll = (allowDate: boolean) => (allowDate ? finest : finer(finest, "s"));
        let unit = time.unit;
        if (!keep && options.timePrecision) unit = fitsAll(time.unit === "date" || !time.utc);
        // An audience that can't read a unit gets a coarser one when every value fits it.
        if (UNITS.indexOf(unit) > UNITS.indexOf(readable)) {
          const fits = fitsAll(false);
          if (UNITS.indexOf(fits) <= UNITS.indexOf(readable)) unit = readable;
          else
            notes.push(
              `${AUDIENCES[audience].label} can’t read ${UNIT_NAMES[unit]}; kept so that no time changes`,
            );
        }
        // Parquet's coarsest timestamp unit is the millisecond.
        if (format === "parquet" && unit === "s") unit = "ms";
        target = unit === "date" ? "date" : "timestamp";
        Object.assign(storage, { unit, utc: time.utc }, time.zone && { zone: time.zone });
        if (unit !== time.unit)
          notes.push(
            unit === "date"
              ? "Stored as dates, since every time is midnight"
              : `Stored in ${UNIT_NAMES[unit]} instead of ${UNIT_NAMES[time.unit]}. Every time fits`,
          );
        if (target === "timestamp")
          notes.push(
            time.utc ? "Stored as moments in UTC" : "Stored as clock times with no time zone",
          );
        if (time.zone && format === "parquet")
          notes.push(`Parquet has no named zones, so the “${time.zone}” label isn’t kept`);
        if (
          audience === "python" &&
          ((earliest !== null && earliest < PANDAS_NS_RANGE[0]) ||
            (latest !== null && latest > PANDAS_NS_RANGE[1]))
        )
          notes.push(
            "Some times fall outside 1677–2262, which pandas’ default timestamps can’t hold",
          );
        if (audience === "spark" && target === "timestamp" && !time.utc)
          notes.push(
            "Spark reads times with no zone as TIMESTAMP_NTZ, which needs Spark 3.4 or later",
          );
        if (audience === "r" && target === "timestamp" && !time.utc)
          notes.push("R shows times with no zone in your computer’s time zone");
      } else if (format === "xlsx") {
        // Excel's calendar is only reliable from March 1900, and it keeps milliseconds at most.
        const early = earliest !== null && earliest < EXCEL_EARLIEST_NS;
        if (early) {
          target = "string";
          change(filled, "Dates before March 1900 written as ISO text, which Excel can’t store");
        } else if (UNITS.indexOf(time.unit) > UNITS.indexOf("ms")) {
          target = "string";
          change(
            filled,
            `Excel keeps milliseconds at most, so these ${UNIT_NAMES[time.unit]} times are written as text`,
          );
        } else {
          Object.assign(storage, { unit: time.unit, utc: time.utc });
          if (time.utc)
            change(filled, "Excel has no time zones, so UTC times are saved as clock times");
          else notes.push("Dates kept as Excel dates");
        }
      } else {
        target = "string";
        if (!timesFromText || unixUnit) change(filled, "Dates written as ISO text");
      }
    } else if (source === "int64" && isTyped) {
      const declaredBits = Number(declared?.startsWith("int") ? declared.slice(3) : NaN);
      const needs = bitsFor(min, max);
      const bits = (
        keep ? Math.max(needs, declaredBits || 64) : Math.max(options.integers, needs)
      ) as 8 | 16 | 32 | 64;
      target = `int${bits}`;
      const range = `${min.toLocaleString("en-US")} to ${max.toLocaleString("en-US")}`;
      if (bits > declaredBits)
        notes.push(
          `Stored in ${bits} bits; the original file used ${declaredBits}. Every value fits`,
        );
      else if (bits < 64 && !keep)
        notes.push(`Stored in ${bits} bits instead of 64. Every value fits (${range})`);
      else if (options.integers < 64 && !keep)
        notes.push("Kept at 64 bits because its values need them");
      if (audience === "python" && nulls)
        notes.push(
          'pandas reads whole numbers with missing values as decimals unless dtype_backend="pyarrow"',
        );
      if (audience === "r" && bits === 64 && (min < -2_147_483_647 || max > 2_147_483_647))
        notes.push("R reads values beyond ±2,147,483,647 as integer64 from the bit64 package");
    } else if (source === "float64" && isTyped) {
      // The fixed-point form that holds every value: the most whole digits and the most places.
      // Infinity and NaN have no fixed-point form.
      const fitted = stats.nonFinite ? null : { precision: stats.whole, scale: stats.places };
      if (declaredDecimal) {
        target = "decimal";
        Object.assign(storage, declaredDecimal);
        notes.push(`Kept as exact decimals with ${plural(declaredDecimal.scale, "place")}`);
      } else if (
        options.exactDecimals &&
        !keep &&
        fitted &&
        fitted.precision + fitted.scale <= 18 &&
        filled
      ) {
        target = "decimal";
        Object.assign(storage, { precision: fitted.precision + fitted.scale, scale: fitted.scale });
        notes.push(
          `Stored as exact decimals with ${plural(fitted.scale, "place")}. Every value is exact`,
        );
        if (format === "feather")
          notes.push("Arrow stores exact decimals in 16 bytes each, twice a float");
      } else if (options.decimals === 32 && choice.mode === "shrink") {
        if (stats.float32Unfit) {
          notes.push("Kept at 64 bits because some values are out of range for 32");
        } else {
          target = "float32";
          const inexact = stats.float32Inexact;
          if (inexact)
            change(inexact, `${plural(inexact, "value")} rounded to about 7 digits (32-bit)`);
          else notes.push("Stored in 32 bits instead of 64. Every value is exact");
        }
      } else if (declared === "float32" && (keep || options.decimals === 64)) {
        if (keep) target = "float32";
        else notes.push("Stored in 64 bits; the original file used 32. Every value is exact");
      }
      if (target === "decimal" && audience === "python")
        notes.push(
          "pandas reads exact decimals as slow Python objects; fine for storage, not for models",
        );
    } else if (source === "string" && format === "parquet" && options.uuid && !keep && filled) {
      if (!stats.nonUuid) {
        target = "uuid";
        const { upper } = stats;
        if (upper) change(upper, `${plural(upper, "ID")} written in lowercase`);
        else notes.push("Stored as 16-byte UUIDs. Every ID is kept");
        if (audience === "spark") notes.push("Spark reads UUIDs as raw bytes");
      }
    } else if (source === "boolean" && isTyped && audience === "python" && nulls) {
      notes.push(
        'pandas reads true/false with missing values as objects unless dtype_backend="pyarrow"',
      );
    }

    if (format === "xlsx") {
      const { long } = stats;
      if (long) change(long, `${plural(long, "value")} cut to Excel’s limit of 32,767 characters`);
      if (trailingEmpty && column === firstKept)
        change(
          trailingEmpty,
          `${plural(trailingEmpty, "empty row")} at the end can’t be kept: Excel can’t tell them from the end of the sheet`,
        );
    }
    if (format === "xlsx" || (isText && audience === "excel")) {
      const digits = stats.longIntegers;
      if (digits)
        notes.push(
          `${plural(digits, "number")} have 16 or more digits; Excel shows and saves only 15`,
        );
    }
    if (isText) {
      const { formulas } = stats;
      if (formulas && options.escapeFormulas)
        change(formulas, `${plural(formulas, "formula-like value")} escaped for safety`);
      else if (formulas)
        notes.push(`${plural(formulas, "formula-like value")} left as is; open with care`);
    }
    if (format === "json" || format === "jsonl" || format === "xlsx") {
      const { nonFinite } = stats;
      if (nonFinite)
        change(nonFinite, `${plural(nonFinite, "non-finite number")} replaced with null`);
    }
    if (audience === "spark" && isTyped) {
      if (SPARK_UNSAFE_NAME.test(column))
        notes.push(
          "Spark can’t write names with spaces or ,;{}()= and older versions can’t read them",
        );
      const lower = column.toLowerCase();
      if (lowerNames.indexOf(lower) !== lowerNames.lastIndexOf(lower))
        notes.push("Another column differs only in capitals; Spark treats them as the same");
    }

    if (format === "parquet") {
      storage.compress = !keep;
      storage.encodings = keep
        ? ["PLAIN"]
        : chooseEncodings(target, choice.encoding, options, notes);
    } else if (format === "feather" && keep) {
      storage.encodings = ["PLAIN"];
    }
    return {
      column,
      source,
      target,
      affected,
      note: notes.join(". ") || "Values preserved",
      ...storage,
    };
  });
}

function chooseEncodings(
  target: StoredType,
  chosen: EncodingChoice,
  options: ReportOptions,
  notes: string[],
): ParquetEncoding[] {
  const allowed = encodingsFor(target);
  if (chosen !== "auto") {
    if (allowed.includes(chosen)) return ENCODING_OF[chosen];
    notes.push(
      "The chosen encoding doesn’t suit this column’s type, so one was picked automatically",
    );
  }
  if (target === "boolean") return options.runs ? ["PLAIN", "RLE"] : ["PLAIN"];
  const usual: ParquetEncoding = options.dictionary ? "AUTO" : "PLAIN";
  const candidates: ParquetEncoding[] = [usual];
  if (allowed.includes("delta") && options.delta) candidates.push("DELTA_BINARY_PACKED");
  if (allowed.includes("split") && options.split) candidates.push("BYTE_STREAM_SPLIT");
  if (allowed.includes("alp") && options.alp) candidates.push("ALP");
  if (allowed.includes("prefix") && options.prefix)
    candidates.push("DELTA_BYTE_ARRAY", "DELTA_LENGTH_BYTE_ARRAY");
  return candidates;
}

export function fidelityFor(
  data: Dataset,
  format: Format,
  options: ReportOptions = DEFAULT_OPTIONS,
): Fidelity[] {
  return planColumns(prepare(data, options), format, options);
}

const UNIT_SHORT = { date: "days", s: "s", ms: "ms", us: "µs", ns: "ns" } as const;

/** What a column becomes, in a few words, such as "timestamp · µs · UTC". */
export function storedAs(f: Fidelity): string {
  const parts: string[] = [f.target];
  if (f.target === "timestamp" && f.unit) parts.push(UNIT_SHORT[f.unit], f.utc ? "UTC" : "no zone");
  if (f.target === "decimal" && f.scale !== undefined)
    parts[0] = `decimal(${f.precision}, ${f.scale})`;
  if (f.compress === false) parts.push("uncompressed");
  return parts.join(" · ");
}
