import Papa from "papaparse";
import { Gunzip } from "fflate";
import type { DataType as ArrowType, Vector } from "apache-arrow";
import { EXCEL_COLUMN_LIMIT, planColumns, prepare, timeValuesOf, type Fidelity } from "./fidelity";
import type { ConvertOptions, MethodId } from "./methods";
import { decimalText, fromWords, isExact } from "./numbers";
import type { DatasetStats } from "./stats";
import { own, put } from "./utils";
import { MemorySink, ROW_GROUP, openWriter, type WriteSummary } from "./writers";
import { inferColumn, usesDecimalComma, type Spelling } from "./text";
import {
  NS_PER,
  RawTime,
  UNITS,
  coarsestUnit,
  detectTimes,
  floorDiv,
  formatTime,
  type TimeColumn,
  type TimeUnit,
} from "./time";

export type Cell = string | number | boolean | null;
export type Row = Record<string, Cell>;
export type Format = "csv" | "tsv" | "json" | "jsonl" | "xlsx" | "parquet" | "feather";
/** A number type that a Parquet or Arrow source declares for a column. */
export type NumberType = "int8" | "int16" | "int32" | "int64" | "float32" | "float64" | "decimal";
export interface Dataset {
  name: string;
  rows: Row[];
  columns: string[];
  bytes: number;
  format: Format;
  /** Date and time columns, whose cells hold ISO 8601 text. */
  times?: Record<string, TimeColumn>;
  /** Number types a source declares, so that 1.0 in a decimal column stays a decimal. */
  numbers?: Record<string, NumberType>;
  /** Exact decimal columns of a typed source, with their digits in all and after the point. */
  decimals?: Record<string, { precision: number; scale: number }>;
  /** How a text source spelled missing values, true and false, NaN and infinity. */
  spellings?: Record<string, Spelling>;
  /** The separator of the source CSV, kept when it is written as CSV again. */
  delimiter?: string;
  /** Whether the source CSV wrote decimals with a comma, such as 1,5. */
  decimalComma?: boolean;
  /** Totals gathered while reading a file in chunks, when `rows` holds only its first rows. */
  stats?: DatasetStats;
  /** Something about how the file was read that the person should know, such as skipped sheets. */
  notice?: string;
}
/** A size-reducing method that had an effect on a result. */
export interface AppliedMethod {
  id: MethodId;
  detail: string;
}
export interface Result {
  name: string;
  blob: Blob;
  rows: number;
  columns: number;
  elapsed: number;
  codec: string;
  fidelity: Fidelity[];
  applied: AppliedMethod[];
  sourceBytes: number;
  sourceName: string;
  schema: string;
  /** The name of the file a large output was saved to, when the person chose where. */
  savedTo?: string;
}
type Table = Omit<Dataset, "name" | "bytes" | "format">;

export const formats: Format[] = ["parquet", "csv", "xlsx", "json", "jsonl", "feather", "tsv"];
export const MAX_BYTES = 20 * 1024 * 1024;
export const MAX_ROWS = 100_000;
const FORMAT_ALIASES: Record<string, Format> = { ndjson: "jsonl", arrow: "feather" };

export function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** A file too large to read whole, which can still be read in chunks. */
export class TooLarge extends Error {}

/** Checks that every column has a name of its own. */
export function checkColumns(columns: string[]) {
  if (!columns.length)
    throw new Error("This file has no columns. Add a header or an object with named fields.");
  const unnamed = columns.findIndex((c) => !c.trim());
  if (unnamed >= 0)
    throw new Error(`Column ${unnamed + 1} has no name. Give every column a name in the header.`);
  const repeated = columns.find((c, i) => columns.indexOf(c) !== i);
  if (repeated !== undefined)
    throw new Error(`The column name “${repeated}” is used more than once. Names must be unique.`);
}

function validate(rows: unknown[], columns: string[]) {
  checkColumns(columns);
  if (rows.length > MAX_ROWS)
    throw new TooLarge(
      "This browser version supports up to 100,000 rows. Please use a smaller file.",
    );
}

/** Notes which text columns hold nothing but dates and times. */
function findTimes(columns: string[], rows: Row[]): Record<string, TimeColumn> {
  const found: Record<string, TimeColumn> = {};
  for (const column of columns) {
    const values = rows.map((row) => row[column] ?? null);
    if (!values.every((v) => v === null || typeof v === "string")) continue;
    const time = detectTimes(values as (string | null)[]);
    if (time) put(found, column, time);
  }
  return found;
}

const isBlank = (fields: string[]) => fields.length === 1 && !fields[0];

// A header without commas may come from a spreadsheet that separates CSV fields differently.
// Another separator is only used when every row agrees with it.
export function detectDelimiter(text: string): string {
  const width = (delimiter: string) =>
    Papa.parse<string[]>(text, { delimiter, preview: 1 }).data[0]?.length ?? 0;
  if (width(",") > 1) return ",";
  const found = [";", "\t", "|"].find((delimiter) => {
    const expected = width(delimiter);
    if (expected < 2) return false;
    const { data } = Papa.parse<string[]>(text, { delimiter });
    return data.every((fields) => fields.length === expected || isBlank(fields));
  });
  return found ?? ",";
}

function parseDelimited(text: string, delimiter: string): Table {
  const { data: lines, errors } = Papa.parse<string[]>(text, { delimiter });
  const problem = errors[0];
  if (problem) throw new Error(`Row ${(problem.row ?? 0) + 1}: ${problem.message}.`);
  // The line break that ends the file is not a row.
  if (/[\r\n]$/.test(text) && isBlank(lines.at(-1) ?? [])) lines.pop();
  while (lines[0] && isBlank(lines[0])) lines.shift();
  const columns = lines[0] ?? [];
  // In a file with one column, a blank line is a row with an empty value.
  const body = lines.slice(1).filter((fields) => columns.length === 1 || !isBlank(fields));
  validate(body, columns);
  body.forEach(({ length }, index) => {
    if (length !== columns.length)
      throw new Error(
        `Row ${index + 2} has ${length} field${length === 1 ? "" : "s"}; expected ${columns.length}.`,
      );
  });
  const decimalComma = usesDecimalComma(delimiter, body);
  const inferred = columns.map((_, i) =>
    inferColumn(
      body.map((values) => values[i] ?? ""),
      decimalComma,
    ),
  );
  const rows = body.map((_, r) =>
    Object.fromEntries(columns.map((c, i) => [c, inferred[i]?.cells[r] ?? null])),
  );
  const numbers: Record<string, NumberType> = {};
  const spellings: Record<string, Spelling> = {};
  columns.forEach((column, i) => {
    const { isFloat, spelling } = inferred[i] ?? { isFloat: false, spelling: {} };
    if (isFloat) put(numbers, column, "float64");
    if (Object.keys(spelling).length) put(spellings, column, spelling);
  });
  const times = findTimes(columns, rows);
  return {
    rows,
    columns,
    delimiter,
    numbers,
    spellings,
    times,
    ...(decimalComma && { decimalComma }),
  };
}

// JSON numbers with more digits than a double holds would lose them when parsed, so they are
// kept as text, as in CSV. Browsers without the source text can only catch large integers.
function keepExactNumbers(key: string, value: unknown, context?: { source?: string }) {
  if (typeof value !== "number") return value;
  const source = context?.source;
  const isLargeInteger = Number.isInteger(value) && !Number.isSafeInteger(value);
  if (source === undefined) {
    if (isLargeInteger)
      throw new Error(`“${key}” has a number too large to read exactly. Put it in quotes.`);
    return value;
  }
  if (isLargeInteger && /^-?\d+$/.test(source)) return source;
  return isExact(source, value) ? value : source;
}

function parseJson(text: string, label = "This file"): unknown {
  try {
    // Only a run of 16 or more digits, with or without a decimal point, can lose any.
    return /\d[\d.]{15}/.test(text)
      ? JSON.parse(text, keepExactNumbers as (key: string, value: unknown) => unknown)
      : JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new Error(`${label} is not valid JSON. ${error.message}.`);
    throw error;
  }
}

function parseObjects(values: unknown): Table {
  if (!Array.isArray(values)) throw new Error("JSON must contain an array of objects.");
  const names = new Set<string>();
  const rows = values.map((value: unknown, i): Row => {
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new Error(`Row ${i + 1} must be an object.`);
    for (const [key, cell] of Object.entries(value)) {
      names.add(key);
      if (cell !== null && !["string", "boolean", "number"].includes(typeof cell))
        throw new Error(`Nested data in “${key}” is not supported in this browser version.`);
      if (typeof cell === "number" && !Number.isFinite(cell))
        throw new Error(`Non-finite number in “${key}”.`);
    }
    return value as Row;
  });
  if (!rows.length) throw new Error("This file has no rows, so there is nothing to convert.");
  const columns = [...names];
  validate(rows, columns);
  for (const row of rows) for (const c of columns) if (!Object.hasOwn(row, c)) row[c] = null;
  return { rows, columns, times: findTimes(columns, rows) };
}

export function parseText(text: string, format: "csv" | "tsv" | "json" | "jsonl"): Table {
  text = text.replace(/^\uFEFF/, "");
  if (format === "csv") return parseDelimited(text, detectDelimiter(text));
  if (format === "tsv") return parseDelimited(text, "\t");
  if (format === "json") return parseObjects(parseJson(text));
  const values: unknown[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.trim()) values.push(parseJson(line, `Line ${i + 1}`));
  });
  return parseObjects(values);
}

function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("This file is not valid UTF-8 text. Save it again with UTF-8 encoding.");
  }
}

const GZIP_SLICE = 64 * 1024;

// Expands in slices so that an oversized archive is rejected before it fills memory. Archives
// made of several gzip members are read in full.
function expand(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let memberStart = 0;
  const stream = new Gunzip((chunk) => {
    total += chunk.length;
    if (total > MAX_BYTES) throw new TooLarge("Expanded file exceeds the 20 MB safety limit.");
    chunks.push(chunk);
  });
  stream.onmember = () => {
    memberStart = total;
  };
  for (let i = 0; i < bytes.length; i += GZIP_SLICE) stream.push(bytes.slice(i, i + GZIP_SLICE));

  // The last four bytes hold the expanded length of the last member.
  const expected =
    bytes.length < 18
      ? -1
      : new DataView(bytes.buffer, bytes.byteOffset).getUint32(bytes.length - 4, true);
  if (total - memberStart !== expected) throw new Error("This gzip file is incomplete or damaged.");

  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

function gunzip(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  try {
    return expand(bytes);
  } catch (error) {
    // Tape and block tools pad archives with zeros. The trailer itself can end in up to eight zero
    // bytes, so each possible amount of padding is tried once the padding is stripped.
    let end = bytes.length;
    while (end > 0 && bytes[end - 1] === 0) end--;
    if (end < bytes.length)
      for (let keep = 0; keep <= 8 && end + keep < bytes.length; keep++) {
        try {
          return expand(bytes.subarray(0, end + keep));
        } catch {
          // Try the next amount.
        }
      }
    // fflate's own errors carry a code; the size limit is ours and already explains itself.
    if (error instanceof Error && "code" in error)
      throw new Error("This file ends in .gz but is not a valid gzip file. It may be damaged.");
    throw error;
  }
}

/** What a typed source declares about a column, beyond its values. */
interface ColumnInfo {
  number?: NumberType;
  time?: TimeColumn;
  decimal?: { precision: number; scale: number };
}

function toCell(value: unknown, column: string): Cell {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
    return value;
  if (typeof value === "bigint") {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : String(value);
  }
  throw new Error(`Nested or binary data in “${column}” is not supported in this browser version.`);
}

/** Exact decimal text as a number when a double holds it, or as text when it doesn't. */
function decimalCell(text: string): Cell {
  const n = Number(text);
  return isExact(text, n) ? n : text;
}

const nsOf = (value: unknown): bigint | null =>
  value instanceof RawTime
    ? value.ns
    : value instanceof Date && !Number.isNaN(value.getTime())
      ? BigInt(value.getTime()) * NS_PER.ms
      : null;

/**
 * Builds rows from columns of raw values. Times become ISO text with as many decimals as the
 * column needs. A column of nothing but dates, as Excel gives them, becomes a date column.
 */
function toTable(
  columns: string[],
  values: unknown[][],
  length: number,
  info: ColumnInfo[] = [],
): Table {
  const times: Record<string, TimeColumn> = {};
  const numbers: Record<string, NumberType> = {};
  const decimals: Record<string, { precision: number; scale: number }> = {};
  const cells = columns.map((column, i): Cell[] => {
    const raw = values[i] ?? [];
    const { number, decimal } = info[i] ?? {};
    let { time } = info[i] ?? {};
    if (number) put(numbers, column, number);
    if (decimal) put(decimals, column, decimal);
    const filled = raw.filter((v) => v !== null && v !== undefined);
    // Excel and some readers return plain dates. With no zone stated, they are clock times.
    if (!time && filled.length && filled.every((v) => v instanceof Date)) {
      const ns = filled.map((v) => nsOf(v) ?? 0n);
      time = { unit: coarsestUnit(ns, true), utc: false };
    }
    if (time) {
      put(times, column, time);
      const ns = raw.map(nsOf);
      const shown = coarsestUnit(
        ns.filter((v): v is bigint => v !== null),
        time.unit === "date",
      );
      return ns.map((v) => (v === null ? null : formatTime(v, shown, time.utc)));
    }
    return raw.map((v) => {
      const ns = nsOf(v);
      if (ns !== null) return formatTime(ns, ns % NS_PER.s ? "ms" : "s", false);
      return toCell(v, column);
    });
  });
  const rows = Array.from({ length }, (_, r) =>
    Object.fromEntries(columns.map((c, i) => [c, cells[i]?.[r] ?? null])),
  );
  return { rows, columns, times, numbers, decimals };
}

async function explainFailure<T>(kind: string, read: () => T | Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    const detail = error instanceof Error && kind !== "Excel" ? ` (${error.message})` : "";
    throw new Error(
      `This ${kind} file could not be read. It may be damaged, password-protected or use an unsupported feature.${detail}`,
    );
  }
}

async function readXlsx(bytes: Uint8Array<ArrayBuffer>): Promise<Table> {
  const { Workbook } = await import("exceljs");
  const book = new Workbook();
  await explainFailure("Excel", () => book.xlsx.load(bytes.buffer));
  const sheet = book.worksheets[0];
  if (!sheet) throw new Error("The workbook has no sheets.");
  const sheets = book.worksheets.length;
  const notice =
    sheets > 1
      ? {
          notice: `Only the first sheet, “${sheet.name}”, was opened. This workbook has ${sheets} sheets.`,
        }
      : {};
  const columns: string[] = [];
  sheet.getRow(1).eachCell({ includeEmpty: true }, (cell) => {
    columns.push(cell.text);
  });
  while (columns.length && !columns.at(-1)?.trim()) columns.pop();
  const values = columns.map((): unknown[] => []);
  // Every row up to the last one with a value is kept, empty ones too, so rows never shift.
  // Empty rows after it are formatting, not data, as pandas also reads them.
  let length = 0;
  for (let n = 2; n <= sheet.rowCount; n++) {
    const row = sheet.findRow(n);
    row?.eachCell((_, i) => {
      if (i > columns.length) throw new Error(`Row ${n} has a value in a column with no header.`);
    });
    let filled = false;
    values.forEach((column, i) => {
      const cell = row?.getCell(i + 1);
      const value = !cell ? null : cell.formula ? cell.result : cell.value;
      // Rich text, hyperlinks and errors are objects whose text is what Excel displays.
      const isRich = typeof value === "object" && value !== null && !(value instanceof Date);
      const cellValue = !isRich ? value : "error" in value ? String(value.error) : cell?.text;
      if (cellValue !== null && cellValue !== undefined && cellValue !== "") filled = true;
      column.push(cellValue);
    });
    if (filled) length = n - 1;
  }
  for (const column of values) column.length = length;
  return { ...toTable(columns, values, length), ...notice };
}

interface ParquetElement {
  name: string;
  type?: string;
  converted_type?: string;
  logical_type?: { type: string; isAdjustedToUTC?: boolean; unit?: string };
  precision?: number;
  scale?: number;
}

const PARQUET_UNITS: Record<string, TimeUnit> = { MILLIS: "ms", MICROS: "us", NANOS: "ns" };

/** What a Parquet column declares about its number or time type. */
function parquetInfo(element: ParquetElement, decimal?: ColumnInfo["decimal"]): ColumnInfo {
  const { type, converted_type: converted, logical_type: logical } = element;
  if (decimal) return { number: "decimal", decimal };
  if (logical?.type === "TIMESTAMP")
    return {
      time: { unit: PARQUET_UNITS[logical.unit ?? ""] ?? "ms", utc: !!logical.isAdjustedToUTC },
    };
  // The older converted types always mean moments in UTC.
  if (converted === "TIMESTAMP_MILLIS") return { time: { unit: "ms", utc: true } };
  if (converted === "TIMESTAMP_MICROS") return { time: { unit: "us", utc: true } };
  // Spark and Impala's legacy INT96 times; PyArrow reads them as clock times in nanoseconds.
  if (type === "INT96" && !converted) return { time: { unit: "ns", utc: false } };
  if (converted === "DATE" || logical?.type === "DATE")
    return { time: { unit: "date", utc: false } };
  if (type === "DOUBLE") return { number: "float64" };
  if (type === "FLOAT") return { number: "float32" };
  if (type === "INT64") return { number: "int64" };
  if (type !== "INT32") return {};
  if (converted === "INT_8") return { number: "int8" };
  if (converted === "INT_16") return { number: "int16" };
  return { number: "int32" };
}

const isTimeOfDay = ({ converted_type: c, logical_type: l }: ParquetElement) =>
  l?.type === "TIME" || c === "TIME_MILLIS" || c === "TIME_MICROS";

/** A raw Parquet decimal, an INT32, INT64 or big-endian two's-complement bytes, as a whole number. */
function rawDecimal(value: unknown): bigint | null {
  if (typeof value === "number") return BigInt(value);
  if (typeof value === "bigint") return value;
  if (!(value instanceof Uint8Array)) return null;
  let n = 0n;
  for (const byte of value) n = (n << 8n) | BigInt(byte);
  const bits = BigInt(value.length * 8);
  return value.length && n >= 1n << (bits - 1n) ? n - (1n << bits) : n;
}

async function readParquet(bytes: Uint8Array<ArrayBuffer>): Promise<Table> {
  const [{ parquetRead, parquetMetadata, parquetSchema }, { compressors }] = await Promise.all([
    import("hyparquet"),
    import("hyparquet-compressors"),
  ]);
  const file = bytes.buffer;
  const metadata = await explainFailure("Parquet", () => parquetMetadata(file));
  if (Number(metadata.num_rows) > MAX_ROWS) throw new Error("This file exceeds 100,000 rows.");

  // The reader turns decimals into doubles, which lose digits beyond about 16. Without their
  // decimal type, it returns the exact whole numbers instead, which are scaled here.
  const decimals = new Map<string, ColumnInfo["decimal"]>();
  metadata.schema = metadata.schema.map((element) => {
    const { converted_type, logical_type, ...rest } = element;
    const isDecimal = converted_type === "DECIMAL" || logical_type?.type === "DECIMAL";
    if (!isDecimal || element.type === "BYTE_ARRAY") return element;
    const scale = element.scale ?? (logical_type?.type === "DECIMAL" ? logical_type.scale : 0);
    const precision =
      element.precision ?? (logical_type?.type === "DECIMAL" ? logical_type.precision : 38);
    decimals.set(element.name, { precision, scale });
    return rest;
  });

  // Times arrive in their declared unit, so nanoseconds are not rounded to milliseconds.
  const parsers = {
    timestampFromMilliseconds: (v: bigint) => new RawTime(v, "ms"),
    timestampFromMicroseconds: (v: bigint) => new RawTime(v, "us"),
    timestampFromNanoseconds: (v: bigint) => new RawTime(v, "ns"),
    dateFromDays: (v: number) => new RawTime(BigInt(v), "date"),
  };
  // Rows as arrays: as object keys, a column named __proto__ would be lost.
  const raw = await explainFailure(
    "Parquet",
    () =>
      new Promise<unknown[][]>((resolve, reject) => {
        parquetRead({ file, metadata, compressors, parsers, onComplete: resolve }).catch(reject);
      }),
  );
  const fields = parquetSchema(metadata).children.map((child) => child.element as ParquetElement);
  const columns = fields.map((element) => element.name);
  const info = fields.map((element) => parquetInfo(element, decimals.get(element.name)));
  const values = columns.map((_, i) => {
    const decimal = info[i]?.decimal;
    return raw.map((row): unknown => {
      const value = row[i];
      if (!decimal) return value;
      const steps = rawDecimal(value);
      return steps === null ? value : decimalCell(decimalText(steps, decimal.scale));
    });
  });
  const table = toTable(columns, values, raw.length, info);
  return { ...table, ...parquetNotice(metadata.key_value_metadata, fields) };
}

/** Tells the person what a Parquet file holds that this edition doesn't keep. */
function parquetNotice(
  keyValues: { key: string; value?: string }[] | undefined,
  fields: ParquetElement[],
): { notice?: string } {
  const notes: string[] = [];
  const times = fields.filter(isTimeOfDay).map((f) => `“${f.name}”`);
  if (times.length)
    notes.push(
      `Time-of-day columns (${times.join(", ")}) are read as whole numbers since midnight.`,
    );
  const pandas = keyValues?.find((kv) => kv.key === "pandas")?.value;
  try {
    const categories = (
      JSON.parse(pandas ?? "{}") as { columns?: { name: string; pandas_type: string }[] }
    ).columns?.filter((c) => c.pandas_type === "categorical");
    if (categories?.length)
      notes.push("pandas category types in this file are read as plain values and aren’t kept.");
  } catch {
    // Metadata that isn't JSON says nothing about categories.
  }
  return notes.length ? { notice: notes.join(" ") } : {};
}

const UTC_ZONES = new Set(["UTC", "Etc/UTC", "Z", "+00:00", "GMT", "Etc/GMT"]);
const ARROW_UNITS: TimeUnit[] = ["s", "ms", "us", "ns"];

/** Each value of an Arrow column as stored, without the reader's conversion to numbers. */
function rawValues(vector: Vector, stride = 1): unknown[] {
  const out: unknown[] = [];
  for (const data of vector.data) {
    const stored = data.values as ArrayLike<unknown> & {
      subarray?: (a: number, b: number) => unknown;
    };
    for (let i = 0; i < data.length; i++) {
      if (!data.getValid(i)) out.push(null);
      else out.push(stride === 1 ? stored[i] : stored.subarray?.(i * stride, (i + 1) * stride));
    }
  }
  return out;
}

async function readArrow(bytes: Uint8Array<ArrayBuffer>): Promise<Table> {
  const [arrow, { decompressZstd }, { decodeLz4Frame }] = await Promise.all([
    import("apache-arrow"),
    import("hyparquet-compressors"),
    import("./lz4-frame"),
  ]);
  const { compressionRegistry, CompressionType, DataType } = arrow;
  compressionRegistry.set(CompressionType.LZ4_FRAME, { decode: decodeLz4Frame });
  // Arrow needs each buffer to start at an aligned offset, which the copy guarantees.
  compressionRegistry.set(CompressionType.ZSTD, { decode: (data) => decompressZstd(data).slice() });
  const table = await explainFailure("Arrow", () => arrow.tableFromIPC(bytes));
  if (table.numRows > MAX_ROWS) throw new Error("This file exceeds 100,000 rows.");
  const { fields } = table.schema;
  const timeOfDay: string[] = [];
  const info: ColumnInfo[] = [];
  const values = fields.map(({ type, name }: { type: ArrowType; name: string }, i) => {
    const vector = table.getChildAt(i);
    if (!vector) return [];
    if (DataType.isTimestamp(type)) {
      const unit = ARROW_UNITS[type.unit] ?? "ms";
      const zone = type.timezone;
      info[i] = {
        time: { unit, utc: !!zone, ...(zone && !UTC_ZONES.has(zone) && { zone }) },
      };
      return rawValues(vector).map((v) =>
        v === null ? null : new RawTime(BigInt(v as bigint), unit),
      );
    }
    if (DataType.isDate(type)) {
      info[i] = { time: { unit: "date", utc: false } };
      // Date32 counts days; Date64 counts milliseconds, which always fall on a day.
      const perDay = type.unit === arrow.DateUnit.DAY ? 1n : 86_400_000n;
      return rawValues(vector).map((v) =>
        v === null ? null : new RawTime(floorDiv(BigInt(v as number | bigint), perDay), "date"),
      );
    }
    if (DataType.isDecimal(type)) {
      const { scale, precision, bitWidth } = type;
      info[i] = { number: "decimal", decimal: { precision, scale } };
      return rawValues(vector, bitWidth / 32).map((words) =>
        words instanceof Uint32Array ? decimalCell(decimalText(fromWords(words), scale)) : null,
      );
    }
    if (DataType.isTime(type)) timeOfDay.push(`“${name}”`);
    if (DataType.isFloat(type))
      info[i] = { number: type.precision === arrow.Precision.DOUBLE ? "float64" : "float32" };
    else if (DataType.isInt(type)) info[i] = { number: `int${type.bitWidth}` as NumberType };
    return Array.from(vector, (value: unknown) => value);
  });
  const columns = fields.map((field) => field.name);
  const result = toTable(columns, values, table.numRows, info);
  if (!timeOfDay.length) return result;
  return {
    ...result,
    notice: `Time-of-day columns (${timeOfDay.join(", ")}) are read as whole numbers since midnight.`,
  };
}

export function detectFormat(bytes: Uint8Array, name: string): Format {
  const magic = new TextDecoder().decode(bytes.slice(0, 6));
  if (magic.startsWith("PAR1")) return "parquet";
  if (magic === "ARROW1") return "feather";
  const extension = name.split(".").pop()?.toLowerCase() ?? "";
  const format = FORMAT_ALIASES[extension] ?? formats.find((f) => f === extension);
  if (!format)
    throw new Error(
      "Supported inputs: CSV, TSV, JSON, JSONL, XLSX, Parquet, and Arrow IPC. Legacy XLS and SQLite need the Python engine.",
    );
  return format;
}

export async function readFile(file: File): Promise<Dataset> {
  if (!file.size) throw new Error("This file is empty.");
  if (file.size > MAX_BYTES) throw new TooLarge("Please choose a file smaller than 20 MB.");
  let bytes = new Uint8Array(await file.arrayBuffer());
  let name = file.name;
  if (/\.gz$/i.test(name)) {
    bytes = gunzip(bytes);
    name = name.slice(0, -3);
  }
  const format = detectFormat(bytes, name);
  let table: Table;
  if (format === "xlsx") table = await readXlsx(bytes);
  else if (format === "parquet") table = await readParquet(bytes);
  else if (format === "feather") table = await readArrow(bytes);
  else table = parseText(decodeText(bytes), format);
  validate(table.rows, table.columns);
  return { ...table, name: file.name, bytes: file.size, format };
}

const collator = new Intl.Collator(undefined, { numeric: true });

/** Numbers by value, then text in natural order, then nulls. */
function compareCells(a: Cell, b: Cell): number {
  if (a === null || b === null) return Number(a === null) - Number(b === null);
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "number") return -1;
  if (typeof b === "number") return 1;
  return collator.compare(String(a), String(b));
}

/** Rows in the order of one column. Times compare as moments, whatever offset their text states. */
function sortRows(data: Dataset, rows: Row[], column: string): Row[] {
  if (!own(data.times, column)) {
    return [...rows].sort((a, b) => compareCells(a[column] ?? null, b[column] ?? null));
  }
  const { ns } = timeValuesOf(data, column);
  const order = rows.map((_, i) => i);
  order.sort((i, j) => {
    const a = ns[i] ?? null;
    const b = ns[j] ?? null;
    if (a === null || b === null) return Number(a === null) - Number(b === null);
    return a < b ? -1 : a > b ? 1 : 0;
  });
  return order.map((i) => rows[i] as Row);
}

function listNames(names: Iterable<string>): string {
  const all = [...names];
  const shown = all.slice(0, 4).join(", ");
  return all.length > 4 ? `${shown} and ${all.length - 4} more` : shown;
}

const UNIT_LABELS: Record<TimeUnit, string> = {
  date: "dates",
  s: "s",
  ms: "ms",
  us: "µs",
  ns: "ns",
};

/** Lists the methods that had an effect, with what they were applied to. */
function describeApplied(
  format: Format,
  options: ConvertOptions,
  data: Dataset,
  plan: Fidelity[],
  codec: string,
  encodings: Partial<Record<string, Set<string>>>,
): AppliedMethod[] {
  const columnsWhere = (test: (f: Fidelity) => boolean) =>
    listNames(plan.filter(test).map((f) => f.column));
  const narrowed = plan.filter((f) => /^int(8|16|32)$/.test(f.target));
  const retimed = plan.filter((f) => {
    const declared = own(data.times, f.column)?.unit;
    return (
      options.timePrecision &&
      !!f.unit &&
      !!declared &&
      UNITS.indexOf(f.unit) < UNITS.indexOf(declared)
    );
  });
  const isCompressed = codec !== "None";
  const encoded = (...names: string[]) =>
    listNames(new Set(names.flatMap((name) => [...(encodings[name] ?? [])])));
  const details: Partial<Record<MethodId, string | false>> = {
    integers: listNames(narrowed.map((f) => `${f.column} 64 → ${f.target.slice(3)}-bit`)),
    timePrecision: listNames(
      retimed.map(
        (f) =>
          `${f.column} ${UNIT_LABELS[own(data.times, f.column)?.unit ?? "ns"]} → ${UNIT_LABELS[f.unit ?? "ns"]}`,
      ),
    ),
    codec: format === "parquet" && isCompressed && codec,
    effort: format !== "parquet" && isCompressed && codec,
    dictionary: encoded("RLE_DICTIONARY"),
    delta: encoded("DELTA_BINARY_PACKED"),
    runs:
      format === "parquet" &&
      encoded("RLE") &&
      columnsWhere((f) => f.target === "boolean" && !!encodings["RLE"]?.has(f.column)),
    split: encoded("BYTE_STREAM_SPLIT"),
    prefix: encoded("DELTA_BYTE_ARRAY", "DELTA_LENGTH_BYTE_ARRAY"),
    alp: encoded("ALP"),
    exactDecimals: columnsWhere((f) => f.target === "decimal" && !own(data.decimals, f.column)),
    uuid: columnsWhere((f) => f.target === "uuid"),
    pageIndex: format === "parquet" && options.pageIndex && "Minimum and maximum of every page",
    compactJson: format === "json" && options.compactJson && "Line breaks and indentation removed",
    sort: options.sortBy && `By ${options.sortBy}`,
    decimals: columnsWhere(
      (f) => f.target === "float32" && own(data.numbers, f.column) !== "float32",
    ),
    places: columnsWhere((f) => f.note.includes("decimal place")),
    dropEmpty: columnsWhere((f) => f.target === "removed"),
  };
  return (Object.entries(details) as [MethodId, string | false][]).flatMap(([id, detail]) =>
    detail ? [{ id, detail }] : [],
  );
}

const TEXT_MIME: Partial<Record<Format, string>> = { csv: "text/csv", json: "application/json" };

/** Stops a plan strict mode or Excel can't accept, and returns the columns it keeps. */
export function checkPlan(fidelity: Fidelity[], format: Format, options: ConvertOptions) {
  const changed = fidelity.filter((f) => f.affected > 0);
  if (options.strict && changed[0]) {
    const subject = changed.length === 1 ? "a column" : `${changed.length} columns`;
    throw new Error(
      `Strict mode stopped this conversion because ${subject} would change. “${changed[0].column}”: ${changed[0].note}. Adjust the settings or turn strict mode off.`,
    );
  }
  const plan = fidelity.filter((f) => f.target !== "removed");
  if (format === "xlsx" && plan.length > EXCEL_COLUMN_LIMIT)
    throw new Error(
      `Excel holds at most ${EXCEL_COLUMN_LIMIT.toLocaleString("en-US")} columns, and this file has ${plan.length.toLocaleString("en-US")}. Choose another format.`,
    );
  return plan;
}

/** The output's file name and type. */
export function outputName(source: Dataset, format: Format, isGzipFile: boolean) {
  const baseName = source.name.replace(/\.gz$/i, "").replace(/\.[^.]+$/, "") || "converted";
  const type = (isGzipFile ? "application/gzip" : TEXT_MIME[format]) ?? "application/octet-stream";
  return { name: `${baseName}.${format}${isGzipFile ? ".gz" : ""}`, type };
}

/** Describes a finished conversion. */
export function resultOf(
  run: {
    source: Dataset;
    data: Dataset;
    format: Format;
    options: ConvertOptions;
    fidelity: Fidelity[];
    sortBy: string;
    rows: number;
    start: number;
    name: string;
    blob: Blob;
  },
  { codec, encodings }: WriteSummary,
): Result {
  const { source, data, format, options, fidelity, sortBy } = run;
  const plan = fidelity.filter((f) => f.target !== "removed");
  const schema = {
    columns: plan.map((f) => ({
      name: f.column,
      type: f.source,
      storedAs: f.target,
      ...(f.unit && { unit: f.unit, utc: f.utc }),
      ...(f.zone && { zone: f.zone }),
      ...(f.scale !== undefined && { precision: f.precision, scale: f.scale }),
    })),
    null: "",
    rowOrder: sortBy ? `sorted by ${sortBy}` : "preserved",
  };
  return {
    name: run.name,
    blob: run.blob,
    rows: run.rows,
    columns: plan.length,
    elapsed: performance.now() - run.start,
    codec,
    fidelity,
    applied: describeApplied(format, { ...options, sortBy }, data, fidelity, codec, encodings),
    sourceBytes: source.bytes,
    sourceName: source.name,
    schema: JSON.stringify(schema, null, 2),
  };
}

export async function convert(
  source: Dataset,
  format: Format,
  options: ConvertOptions,
): Promise<Result> {
  const start = performance.now();
  const prepared = prepare(source, options);
  const data = prepared.data;
  const fidelity = planColumns(prepared, format, options);
  const plan = checkPlan(fidelity, format, options);
  const columns = plan.map((f) => f.column);
  // A removed column, or one from a file opened earlier, has nothing to sort by.
  const sortBy = columns.includes(options.sortBy) ? options.sortBy : "";
  const rows = sortBy ? sortRows(data, data.rows, sortBy) : data.rows;
  const sink = new MemorySink();
  const writer = await openWriter(format, data, plan, options, sink);
  for (let i = 0; i < rows.length; i += ROW_GROUP) await writer.add(rows.slice(i, i + ROW_GROUP));
  const summary = await writer.finish();
  const { name, type } = outputName(source, format, summary.isGzipFile);
  const blob = await sink.close(type);
  const run = { source, data, format, options, fidelity, sortBy, rows: rows.length, start };
  return resultOf({ ...run, name, blob }, summary);
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export async function deliverFile(blob: Blob, filename: string) {
  const file = new File([blob], filename, { type: blob.type });
  if (matchMedia("(pointer: coarse)").matches && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: filename });
      return;
    } catch (e) {
      if ((e as DOMException).name === "AbortError") return;
    }
  }
  downloadBlob(blob, filename);
}
