/**
 * Running totals of each column: everything the storage plan needs to know about its values,
 * without the values. Totals of separate chunks of a file merge, so a file of any length can be
 * planned one chunk at a time.
 */
import type { Cell, Dataset, Row } from "./conversion";
import { fixedPoint, fixedPointOfText, isDecimalText } from "./numbers";
import { NS_PER, UNITS, finer, parseTime, type TimeUnit } from "./time";
import { own } from "./utils";

/** The longest text one Excel cell holds. Longer text makes Excel report the file as damaged. */
export const EXCEL_CELL_LIMIT = 32_767;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Spreadsheets also run a formula that follows a leading tab or carriage return.
export const isFormulaLike = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  const c = value.charCodeAt(0);
  // =, +, -, @, tab and carriage return.
  return c === 61 || c === 43 || c === 45 || c === 64 || c === 9 || c === 13;
};

const isUuid = (value: string) => value.length === 36 && UUID.test(value);

/** Whether text has a letter that lowercase changes, without writing a lowercase copy. */
function hasUpper(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c >= 65 && c <= 90) return true;
    // Beyond ASCII, lowercase itself decides.
    if (c > 127) return value !== value.toLowerCase();
  }
  return false;
}

const POWERS_OF_TEN = Array.from({ length: 17 }, (_, i) => 10 ** i);

/** Digits of a safe whole number's size, as String(Math.abs(n)).length counts them. */
function digitsOf(n: number): number {
  const size = Math.abs(n);
  let digits = 1;
  while (digits < POWERS_OF_TEN.length && size >= POWERS_OF_TEN[digits]!) digits++;
  return digits;
}

/** Texts a text format may write for a missing value, counted so look-alikes can be reported. */
export const NULL_LOOKALIKES = new Set([
  "",
  "NA",
  "N/A",
  "n/a",
  "NULL",
  "null",
  "None",
  "#N/A",
  "<NA>",
]);

/**
 * The most distinct texts a column's totals list. Arrow files need a column's whole dictionary
 * before its first batch, so only a column whose texts are all listed can use one.
 */
export const DISTINCT_LIMIT = 65_536;

// Excel's calendar is only reliable from March 1900.
export const EXCEL_EARLIEST_NS = -2_203_891_200_000_000_000n;

export interface TimeStats {
  /** The coarsest unit that holds every value, counting whole days as "date". */
  finest: TimeUnit;
  /** The finest unit the text of any value uses. */
  textUnit: TimeUnit;
  /** Values whose text states an offset other than UTC. */
  offsets: number;
  min: bigint | null;
  max: bigint | null;
}

export interface ColumnStats {
  nulls: number;
  strings: number;
  numbers: number;
  booleans: number;
  /** Numbers that aren't safe integers, and exact decimal text too long for a number. */
  fractional: number;
  min: number;
  max: number;
  /** The most digits before and after the point that a fixed-point decimal of any value needs. */
  whole: number;
  places: number;
  nonFinite: number;
  /** Values out of range for a 32-bit float, and values a 32-bit float would round. */
  float32Unfit: number;
  float32Inexact: number;
  /** Whole numbers with 16 or more digits, more than Excel keeps. */
  longIntegers: number;
  /** Values that aren't UUID text, and UUID texts with capitals. */
  nonUuid: number;
  upper: number;
  /** Texts longer than an Excel cell holds. */
  long: number;
  formulas: number;
  /** How many texts equal each of NULL_LOOKALIKES. */
  words: Record<string, number>;
  /** Every distinct text in order of first appearance, or null past DISTINCT_LIMIT. */
  distinct: Set<string> | null;
  /** Only for date and time columns. */
  time?: TimeStats;
}

export interface DatasetStats {
  rows: number;
  /** Rows at the end in which every cell is empty. */
  trailingEmpty: number;
  columns: Map<string, ColumnStats>;
}

export function emptyStats(): ColumnStats {
  return {
    nulls: 0,
    strings: 0,
    numbers: 0,
    booleans: 0,
    fractional: 0,
    min: Infinity,
    max: -Infinity,
    whole: 1,
    places: 0,
    nonFinite: 0,
    float32Unfit: 0,
    float32Inexact: 0,
    longIntegers: 0,
    nonUuid: 0,
    upper: 0,
    long: 0,
    formulas: 0,
    words: {},
    distinct: new Set(),
  };
}

export function emptyTimeStats(): TimeStats {
  return { finest: "date", textUnit: "date", offsets: 0, min: null, max: null };
}

/** The coarsest unit, at least `unit`, of which ns is a whole number. */
export function unitOf(ns: bigint, unit: TimeUnit = "date"): TimeUnit {
  while (unit !== "ns" && ns % NS_PER[unit] !== 0n) unit = UNITS[UNITS.indexOf(unit) + 1]!;
  return unit;
}

/** Adds one moment, in nanoseconds, to a column's time totals. */
export function addTime(time: TimeStats, ns: bigint, textUnit: TimeUnit, offset: boolean) {
  if (time.finest !== "ns") time.finest = unitOf(ns, time.finest);
  time.textUnit = finer(time.textUnit, textUnit);
  if (offset) time.offsets++;
  if (time.min === null || ns < time.min) time.min = ns;
  if (time.max === null || ns > time.max) time.max = ns;
}

/**
 * Adds one cell to a column's totals. `decimalText` marks a column of exact decimals; `text` is
 * the plain decimal text a number was read exactly from, which saves writing it out again.
 */
export function addCell(stats: ColumnStats, value: Cell, decimalText = false, text?: string) {
  if (value === null) {
    stats.nulls++;
    return;
  }
  stats.nonUuid += typeof value === "string" && isUuid(value) ? 0 : 1;
  if (typeof value === "boolean") {
    stats.booleans++;
    return;
  }
  if (typeof value === "string") {
    // A declared decimal too long for a number is held as its text, and is still a number.
    if (decimalText && isDecimalText(value)) {
      stats.numbers++;
      stats.fractional++;
      if (isFormulaLike(value)) stats.formulas++;
      return;
    }
    stats.strings++;
    const { distinct } = stats;
    if (distinct && !distinct.has(value)) {
      if (distinct.size < DISTINCT_LIMIT) distinct.add(value);
      else stats.distinct = null;
    }
    if (value.length > EXCEL_CELL_LIMIT) stats.long++;
    if (isFormulaLike(value)) stats.formulas++;
    if (hasUpper(value)) stats.upper++;
    if (NULL_LOOKALIKES.has(value)) stats.words[value] = (stats.words[value] ?? 0) + 1;
    return;
  }
  stats.numbers++;
  if (!Number.isSafeInteger(value)) stats.fractional++;
  if (value < stats.min) stats.min = value;
  if (value > stats.max) stats.max = value;
  if (!Number.isFinite(value)) {
    stats.nonFinite++;
    return;
  }
  if (Number.isInteger(value) && Math.abs(value) >= 1e15) stats.longIntegers++;
  const single = Math.fround(value);
  if (value !== 0 && (!Number.isFinite(single) || single === 0)) stats.float32Unfit++;
  if (!Object.is(single, value)) stats.float32Inexact++;
  if (Number.isInteger(value) && Number.isSafeInteger(value)) {
    // A whole number needs no places, and its digits are those of its size.
    const digits = digitsOf(value);
    if (digits > stats.whole) stats.whole = digits;
    return;
  }
  const point = (text !== undefined && fixedPointOfText(text)) || fixedPoint(value);
  if (point) {
    stats.whole = Math.max(stats.whole, point.precision - point.scale);
    stats.places = Math.max(stats.places, point.scale);
  }
}

export function mergeTime(
  a: TimeStats | undefined,
  b: TimeStats | undefined,
): TimeStats | undefined {
  if (!a || !b) return a ?? b;
  const min = a.min === null ? b.min : b.min === null || a.min < b.min ? a.min : b.min;
  const max = a.max === null ? b.max : b.max === null || a.max > b.max ? a.max : b.max;
  return {
    finest: finer(a.finest, b.finest),
    textUnit: finer(a.textUnit, b.textUnit),
    offsets: a.offsets + b.offsets,
    min,
    max,
  };
}

function mergeDistinct(
  a: Set<string> | null,
  b: Set<string> | null,
  inPlace: boolean,
): Set<string> | null {
  if (!a || !b) return null;
  const all = inPlace ? a : new Set(a);
  for (const value of b) {
    if (all.size >= DISTINCT_LIMIT && !all.has(value)) return null;
    all.add(value);
  }
  return all;
}

/**
 * The totals of two chunks of a column, `a` first. `inPlace` adds b's distinct texts to a's
 * list rather than copying it, for totals gathered from many chunks.
 */
export function mergeStats(a: ColumnStats, b: ColumnStats, inPlace = false): ColumnStats {
  const words = { ...a.words };
  for (const [word, n] of Object.entries(b.words)) words[word] = (words[word] ?? 0) + n;
  const time = mergeTime(a.time, b.time);
  return {
    nulls: a.nulls + b.nulls,
    strings: a.strings + b.strings,
    numbers: a.numbers + b.numbers,
    booleans: a.booleans + b.booleans,
    fractional: a.fractional + b.fractional,
    min: Math.min(a.min, b.min),
    max: Math.max(a.max, b.max),
    whole: Math.max(a.whole, b.whole),
    places: Math.max(a.places, b.places),
    nonFinite: a.nonFinite + b.nonFinite,
    float32Unfit: a.float32Unfit + b.float32Unfit,
    float32Inexact: a.float32Inexact + b.float32Inexact,
    longIntegers: a.longIntegers + b.longIntegers,
    nonUuid: a.nonUuid + b.nonUuid,
    upper: a.upper + b.upper,
    long: a.long + b.long,
    formulas: a.formulas + b.formulas,
    words,
    distinct: mergeDistinct(a.distinct, b.distinct, inPlace),
    ...(time && { time }),
  };
}

/** The totals of two consecutive chunks of a file, `a` first; `inPlace` as for mergeStats. */
export function mergeDatasetStats(a: DatasetStats, b: DatasetStats, inPlace = false): DatasetStats {
  const columns = new Map(a.columns);
  for (const [column, stats] of b.columns) {
    const earlier = columns.get(column);
    columns.set(column, earlier ? mergeStats(earlier, stats, inPlace) : stats);
  }
  return {
    rows: a.rows + b.rows,
    trailingEmpty: b.trailingEmpty === b.rows ? a.trailingEmpty + b.rows : b.trailingEmpty,
    columns,
  };
}

const isEmptyCell = (value: Cell | undefined) =>
  value === null || value === undefined || value === "";

/** Totals of a chunk of rows. Date and time columns are read from their ISO text. */
export function collectStats(
  rows: readonly Row[],
  columns: readonly string[],
  meta: Pick<Dataset, "times" | "decimals"> = {},
): DatasetStats {
  const result = new Map<string, ColumnStats>();
  for (const column of columns) {
    const stats = emptyStats();
    const decimalText = own(meta.decimals, column) !== undefined;
    const isTime = own(meta.times, column) !== undefined;
    const time = isTime ? emptyTimeStats() : undefined;
    for (const row of rows) {
      const value = row[column] ?? null;
      addCell(stats, value, decimalText);
      if (time && typeof value === "string") {
        const parsed = parseTime(value);
        if (parsed) addTime(time, parsed.ns, parsed.unit, parsed.offset !== 0);
      }
    }
    if (time) stats.time = time;
    result.set(column, stats);
  }
  let trailingEmpty = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (columns.some((c) => !isEmptyCell(row?.[c]))) break;
    trailingEmpty++;
  }
  return { rows: rows.length, trailingEmpty, columns: result };
}

const cache = new WeakMap<Dataset, DatasetStats>();

/** A dataset's totals: those a chunked read gathered, or those of its rows. */
export function statsOf(data: Dataset): DatasetStats {
  if (data.stats) return data.stats;
  let stats = cache.get(data);
  if (!stats) cache.set(data, (stats = collectStats(data.rows, data.columns, data)));
  return stats;
}

/** A column's totals; an unknown column has none. */
export function columnStats(data: Dataset, column: string): ColumnStats {
  return statsOf(data).columns.get(column) ?? emptyStats();
}
