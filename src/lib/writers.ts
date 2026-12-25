/**
 * Writers for every output format. Each takes rows a chunk at a time and hands bytes to a sink as
 * soon as they are ready, so an output of any size never has to be held in memory. Small files
 * pass through the same writers as one chunk.
 */
import Papa from "papaparse";
import type { DataType as ArrowType, Vector } from "apache-arrow";
import type { Cell, Dataset, Format, Row } from "./conversion";
import {
  EXCEL_CELL_LIMIT,
  isFormulaLike,
  isNonFinite,
  styleFor,
  type Fidelity,
  type ParquetEncoding,
} from "./fidelity";
import { crc32, crc32Combine } from "./crc32";
import { AUDIENCES, GZIP_LEVELS, ZSTD_LEVELS, type ConvertOptions } from "./methods";
import { isDecimalText, toWords, unscaled } from "./numbers";
import { columnStats } from "./stats";
import { cellText } from "./text";
import { NS_PER, floorDiv, formatTime, parseTime } from "./time";
import { own } from "./utils";

type Pako = typeof import("pako");

/** Where a writer puts its bytes, in order. */
export interface Sink {
  write(bytes: Uint8Array): void | Promise<void>;
}

/** Where a whole output file goes: in memory, or on disk. */
export interface FileSink extends Sink {
  /** Bytes written so far. */
  readonly size: number;
  /** Ends the file and gives it back, read from where it was written. */
  close(type: string): Promise<Blob>;
  /** Throws the file away, after a failed or cancelled conversion. */
  discard?(): Promise<void>;
}

/** Keeps the output in memory, for files that fit. */
export class MemorySink implements FileSink {
  readonly parts: Uint8Array<ArrayBuffer>[] = [];
  size = 0;
  write(bytes: Uint8Array) {
    this.parts.push(bytes as Uint8Array<ArrayBuffer>);
    this.size += bytes.length;
  }
  bytes(): Uint8Array<ArrayBuffer> {
    return concat(this.parts);
  }
  async close(type: string) {
    return new Blob(this.parts, { type });
  }
}

function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((n, part) => n + part.length, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

/** Rows per Parquet row group, and so per chunk of the conversion. */
export const ROW_GROUP = 65_536;
/** Excel's last row, counting the header. */
export const EXCEL_ROW_LIMIT = 1_048_576;
/** Text compressed with the maximum effort before its level is chosen for the rest. */
const LEVEL_SAMPLE = 8 * 1024 * 1024;

export type Encodings = Partial<Record<string, Set<string>>>;

export interface WriteSummary {
  codec: string;
  encodings: Encodings;
  isGzipFile: boolean;
}

export interface OutputWriter {
  /** Adds rows after those already added. */
  add(rows: readonly Row[]): Promise<void>;
  finish(): Promise<WriteSummary>;
}

/**
 * Gzip's level 9 searches harder than 6 but can come out larger on very repetitive data, so the
 * maximum effort tries both and keeps the smaller; Zstandard's tries 3 and 19 the same way.
 * Remembers which won, to name it.
 */
function levelChooser(effort: ConvertOptions["effort"], codec: "gzip" | "zstd" = "gzip") {
  const table = codec === "zstd" ? ZSTD_LEVELS : GZIP_LEVELS;
  const level = table[effort];
  const levels: number[] = effort === "maximum" ? [table.standard, level] : [level];
  const used = new Set<number>();
  /** The level with the smallest of these sizes, one per level. */
  const pick = (sizes: number[]) => {
    const best = Math.max(0, sizes.indexOf(Math.min(...sizes)));
    used.add(levels[best] ?? level);
    return levels[best] ?? level;
  };
  const smallest = <T extends Uint8Array>(outputs: T[]): T =>
    outputs[levels.indexOf(pick(outputs.map((o) => o.length)))] ?? outputs[0]!;
  // Named after writing: the level that won, or both where pages differ.
  const label = () =>
    used.size > 1
      ? `levels ${levels.join(" and ")}, whichever was smaller`
      : `level ${[...used][0] ?? level}`;
  /** Notes levels a worker chose. */
  const mark = (levels: readonly number[]) => levels.forEach((l) => used.add(l));
  return { levels, pick, smallest, label, mark, used };
}

/** Where text writers put their text. */
interface TextSink {
  push(text: string): void | Promise<void>;
}

/**
 * Encodes text to UTF-8 and, when asked, gzips it as one stream. With more than one level to try,
 * each compresses the first 8 MB and the smallest is used for the whole file; a file shorter than
 * that is compressed in full at each level.
 */
class TextOutput {
  private head: Uint8Array[] = [];
  private headSize = 0;
  private deflate: InstanceType<Pako["Deflate"]> | null = null;
  private readonly encoder = new TextEncoder();

  constructor(
    private readonly sink: Sink,
    private readonly gzip: { pako: Pako; chooser: ReturnType<typeof levelChooser> } | null,
  ) {}

  async push(text: string) {
    if (!text) return;
    const bytes = this.encoder.encode(text);
    if (!this.gzip) return this.sink.write(bytes);
    if (this.deflate) return this.compress(bytes, false);
    this.head.push(bytes);
    this.headSize += bytes.length;
    if (this.headSize >= LEVEL_SAMPLE) await this.start();
  }

  private async start() {
    const { pako, chooser } = this.gzip!;
    const head = concat(this.head);
    this.head = [];
    const { levels } = chooser;
    const level = chooser.pick(
      levels.length > 1 ? levels.map((l) => pako.gzip(head, { level: l as 6 }).length) : [0],
    );
    this.deflate = new pako.Deflate({ level: level as 6, gzip: true });
    await this.compress(head, false);
  }

  private async compress(bytes: Uint8Array, last: boolean) {
    const out: Uint8Array[] = [];
    const deflate = this.deflate!;
    deflate.onData = (chunk) => out.push(chunk as Uint8Array);
    deflate.push(bytes, last);
    if (deflate.err) throw new Error(`Compression failed: ${deflate.msg}`);
    for (const chunk of out) await this.sink.write(chunk);
  }

  async end() {
    if (!this.gzip) return;
    if (this.deflate) return this.compress(new Uint8Array(0), true);
    const { pako, chooser } = this.gzip;
    const all = concat(this.head);
    this.head = [];
    await this.sink.write(
      chooser.smallest(chooser.levels.map((level) => pako.gzip(all, { level: level as 6 }))),
    );
  }
}

/** A time cell as nanoseconds, from its ISO text. */
export const timeNs = (value: Cell) =>
  typeof value === "string" ? (parseTime(value)?.ns ?? null) : null;

/** A column's values as its planned type, which is also what the fidelity report promises. */
export function typedValues(rows: readonly Row[], plan: Fidelity): unknown[] {
  const { column, target, unit = "ms", scale = 0 } = plan;
  return rows.map((row) => {
    const value = row[column] ?? null;
    if (value === null) return null;
    switch (target) {
      case "int64":
        return BigInt(value);
      case "float32":
        return Math.fround(Number(value));
      case "decimal":
        return unscaled(typeof value === "boolean" ? String(value) : value, scale);
      case "date": {
        const ns = timeNs(value);
        return ns === null ? null : Number(floorDiv(ns, NS_PER.date));
      }
      case "timestamp": {
        const ns = timeNs(value);
        return ns === null ? null : floorDiv(ns, NS_PER[unit]);
      }
      case "string":
      case "uuid":
        return String(value);
      default:
        return value;
    }
  });
}

// ---------------------------------------------------------------------------------------------
// Text formats

/** CSV or TSV, spelling special values for the audience and keeping the source's form. */
function delimitedWriter(
  data: Dataset,
  plan: Fidelity[],
  options: ConvertOptions,
  out: TextSink,
  delimiter: string,
  /** Whether the header was written already, by the writer of rows before these. */
  continued = false,
): { add: OutputWriter["add"]; end: () => Promise<void> } {
  const { audience } = options;
  const decimalComma = !!data.decimalComma && (audience === "any" || audience === "excel");
  const writers = plan.map(({ column, source }) => {
    const style = styleFor(data, column, audience);
    const isFloat = source === "float64";
    const time = own(data.times, column);
    const restyle = time && (style.time.separator !== "T" || !style.time.zone);
    const unit = restyle ? (columnStats(data, column).time?.textUnit ?? "date") : "s";
    return (value: Cell) => {
      if (options.escapeFormulas && isFormulaLike(value)) value = `'${value}`;
      else if (restyle && typeof value === "string") {
        const ns = timeNs(value);
        if (ns !== null) return formatTime(ns, unit, time.utc, style.time);
      }
      return cellText(value, style, isFloat, decimalComma);
    };
  });
  const columns = plan.map((f) => f.column);
  // A blank line would disappear on reading, so empty values in a lone column are quoted.
  const isSingle = columns.length === 1;
  const settings = {
    delimiter,
    newline: "\n",
    quotes: (value: unknown) => isSingle && value === "",
  };
  let started = continued;
  const write = async (rows: readonly Row[]) => {
    const body = rows.map((row) => columns.map((c, i) => writers[i]?.(row[c] ?? null) ?? ""));
    if (!started) {
      started = true;
      // Without rows, this is the header and a line break, as it has always been.
      const text = Papa.unparse({ fields: columns, data: body }, settings);
      await out.push(AUDIENCES[audience].text.bom ? `\uFEFF${text}` : text);
    } else {
      const text = Papa.unparse({ fields: columns, data: body }, { ...settings, header: false });
      await out.push(`\n${text}`);
    }
  };
  return {
    add: async (rows) => {
      if (rows.length) await write(rows);
    },
    end: async () => {
      if (!started) await write([]);
    },
  };
}

// Written by hand because objects reorder number-like keys such as "2024".
export function writeJsonRow(row: Row, plan: Fidelity[], isCompact: boolean): string {
  const space = isCompact ? "" : " ";
  const fields = plan.map(({ column, source }) => {
    const value = row[column] ?? null;
    let json = JSON.stringify(value);
    if (typeof value === "number" && Number.isFinite(value)) {
      // String(-0) drops the sign, and 1.0 keeps a decimal column a decimal column.
      if (Object.is(value, -0)) json = source === "float64" ? "-0.0" : "-0";
      else if (source === "float64" && Number.isInteger(value) && !/e/.test(json)) json += ".0";
    } else if (source === "float64" && typeof value === "string" && isDecimalText(value)) {
      json = value; // An exact decimal longer than a number holds; JSON numbers have no limit.
    }
    return `${JSON.stringify(column)}:${space}${json}`;
  });
  return isCompact ? `{${fields.join(",")}}` : `  {\n    ${fields.join(",\n    ")}\n  }`;
}

/** A JSON array, or JSON Lines: one object per line. */
function jsonWriter(
  plan: Fidelity[],
  format: "json" | "jsonl",
  isCompact: boolean,
  out: TextSink,
  /** Rows written already, by the writer of rows before these. */
  before = 0,
) {
  let count = before;
  const lines = format === "jsonl";
  const separator = lines ? "\n" : isCompact ? "," : ",\n";
  return {
    async add(rows: readonly Row[]) {
      if (!rows.length) return;
      const items = rows.map((row) => writeJsonRow(row, plan, lines || isCompact));
      const opening = count ? separator : lines ? "" : isCompact ? "[" : "[\n";
      count += rows.length;
      await out.push(opening + items.join(separator));
    },
    async end() {
      await out.push(jsonEnding(format, isCompact, count));
    },
  };
}

const jsonEnding = (format: "json" | "jsonl", isCompact: boolean, count: number) =>
  format === "jsonl" ? "" : !count ? "[]" : isCompact ? "]" : "\n]";

// ---------------------------------------------------------------------------------------------
// Excel

async function writeXlsx(rows: readonly Row[], plan: Fidelity[], level: number) {
  const { Workbook } = await import("exceljs");
  const book = new Workbook();
  book.created = new Date(0);
  book.modified = new Date(0);
  const sheet = book.addWorksheet("Data");
  sheet.addRow(plan.map((f) => f.column));
  plan.forEach((f, i) => {
    if (f.target === "date") sheet.getColumn(i + 1).numFmt = "yyyy-mm-dd";
    if (f.target === "timestamp")
      sheet.getColumn(i + 1).numFmt =
        f.unit === "ms" ? "yyyy-mm-dd hh:mm:ss.000" : "yyyy-mm-dd hh:mm:ss";
  });
  for (const row of rows)
    sheet.addRow(
      plan.map(({ column, target }) => {
        const value = row[column] ?? null;
        if (value === null || isNonFinite(value)) return null;
        if (target === "timestamp" || target === "date") {
          const ns = timeNs(value);
          return ns === null ? value : new Date(Number(floorDiv(ns, NS_PER.ms)));
        }
        // Text is stored as text, which Excel never runs as a formula, so it needs no escaping.
        return typeof value === "string" ? value.slice(0, EXCEL_CELL_LIMIT) : value;
      }),
    );
  sheet.getRow(1).font = { bold: true };
  const zip = { compression: "DEFLATE", compressionOptions: { level } } as const;
  return new Uint8Array(await book.xlsx.writeBuffer({ zip }));
}

// ---------------------------------------------------------------------------------------------
// Parquet

const TIMESTAMP_UNITS = { ms: "MILLIS", us: "MICROS", ns: "NANOS" } as const;

/** Bytes a signed whole number of this many digits needs. */
export function decimalBytes(precision: number): number {
  let bytes = 1;
  while (1n << BigInt(bytes * 8 - 1) <= 10n ** BigInt(precision)) bytes++;
  return bytes;
}

/** The Parquet schema element for a planned column. */
function parquetElement({ column: name, target, unit, utc, precision = 18, scale = 0 }: Fidelity) {
  const base = { name, repetition_type: "OPTIONAL" as const };
  switch (target) {
    case "int8":
      return { ...base, type: "INT32", converted_type: "INT_8" } as const;
    case "int16":
      return { ...base, type: "INT32", converted_type: "INT_16" } as const;
    case "int32":
      return { ...base, type: "INT32" } as const;
    case "int64":
      return { ...base, type: "INT64" } as const;
    case "float32":
      return { ...base, type: "FLOAT" } as const;
    case "float64":
      return { ...base, type: "DOUBLE" } as const;
    case "boolean":
      return { ...base, type: "BOOLEAN" } as const;
    case "date":
      return {
        ...base,
        type: "INT32",
        converted_type: "DATE",
        logical_type: { type: "DATE" },
      } as const;
    case "timestamp": {
      const parquetUnit = TIMESTAMP_UNITS[unit === "us" || unit === "ns" ? unit : "ms"];
      // The older converted types only exist for UTC moments in milliseconds or microseconds.
      const converted =
        utc && parquetUnit !== "NANOS"
          ? { converted_type: `TIMESTAMP_${parquetUnit}` as const }
          : {};
      return {
        ...base,
        type: "INT64",
        ...converted,
        logical_type: { type: "TIMESTAMP", isAdjustedToUTC: !!utc, unit: parquetUnit },
      } as const;
    }
    case "decimal":
      return {
        ...base,
        // Up to 18 digits fit a whole number; more take the fewest bytes that hold them.
        ...(precision <= 9
          ? { type: "INT32" }
          : precision <= 18
            ? { type: "INT64" }
            : { type: "FIXED_LEN_BYTE_ARRAY", type_length: decimalBytes(precision) }),
        converted_type: "DECIMAL",
        precision,
        scale,
        logical_type: { type: "DECIMAL", precision, scale },
      } as const;
    case "uuid":
      return {
        ...base,
        type: "FIXED_LEN_BYTE_ARRAY",
        type_length: 16,
        logical_type: { type: "UUID" },
      } as const;
    default:
      return { ...base, type: "BYTE_ARRAY", converted_type: "UTF8" } as const;
  }
}

type ParquetLibrary = typeof import("hyparquet-writer");
type ParquetOptions = Parameters<ParquetLibrary["parquetWriteBuffer"]>[0];
type ParquetColumn = ParquetOptions["columnData"][number];
type ParquetFile = InstanceType<ParquetLibrary["ParquetWriter"]>;
type RowGroup = ParquetFile["row_groups"][number];
type PageIndexes = ParquetFile["pendingIndexes"][number];

/** A row group encoded on its own, with offsets counted from its first byte. */
export interface EncodedGroup {
  bytes: Uint8Array;
  group: RowGroup;
  /** Page indexes, written at the end of the file. Their chunks are the group's columns. */
  indexes: PageIndexes[];
  levels: number[];
  /** What each column chose, for the row groups that follow. */
  choices: Choices;
}

/**
 * Encodings are tried on a sample before any is written in full: runs of rows spread evenly
 * through a row group, as BtrBlocks samples (Kuschewski et al., SIGMOD 2023). Row groups too
 * small to gain from a sample are tried in full.
 */
const SAMPLE_RUNS = 16;
const SAMPLE_RUN = 64;
/** Candidates this much larger than the best on the sample aren't written in full. */
const SHORTLIST_MARGIN = 0.1;
/**
 * Every eighth row group tries each encoding in full; the seven after it start from its choices
 * and are written in full only where their own sample disagrees. Which row group a choice comes
 * from depends only on its place in the file, so the file is the same however it is written.
 */
export const CHOICE_EVERY = 8;

/** The encoding a column chose for a row group, and whether it was left uncompressed. */
export type Choices = ({ encoding: ParquetColumn["encoding"]; plain: boolean } | null)[];

function sampleOf<T extends ArrayLike<unknown>>(data: T): T {
  const length = data.length;
  if (length < SAMPLE_RUNS * SAMPLE_RUN * 8) return data;
  const stride = Math.floor(length / SAMPLE_RUNS);
  const picked: unknown[] = [];
  for (let run = 0; run < SAMPLE_RUNS; run++)
    for (let i = run * stride; i < run * stride + SAMPLE_RUN; i++) picked.push(data[i]);
  return picked as unknown as T;
}

/**
 * Compresses Parquet pages with Gzip or Zstandard at a given level. Zstandard's encoder is
 * WebAssembly, loaded once per thread and only when a file asks for it.
 */
async function compressorAt(
  codec: string,
): Promise<(bytes: Uint8Array, level: number) => Uint8Array> {
  if (codec === "ZSTD") {
    const { Zstd } = await import("@hpcc-js/wasm-zstd");
    const zstd = await Zstd.load();
    return (bytes, level) => zstd.compress(bytes, level);
  }
  const pako = await import("pako");
  return (bytes, level) => pako.gzip(bytes, { level: level as 6 });
}

/** What writing Parquet needs, for a whole file or a row group alone. */
async function parquetSetup(plan: Fidelity[], options: ConvertOptions) {
  const library = await import("hyparquet-writer");
  const packed = !options.compression
    ? "UNCOMPRESSED"
    : options.codec === "gzip"
      ? "GZIP"
      : options.codec === "zstd"
        ? "ZSTD"
        : "SNAPPY";
  const chooser = levelChooser(options.effort, packed === "ZSTD" ? "zstd" : "gzip");
  const compress = await compressorAt(packed);
  const packer = (bytes: Uint8Array) =>
    chooser.smallest(chooser.levels.map((level) => compress(bytes, level)));
  const schemaOf = (elements: Fidelity[]) =>
    [
      { name: "root", num_children: elements.length },
      ...elements.map(parquetElement),
    ] as NonNullable<ParquetOptions["schema"]>;
  const common = {
    codec: packed,
    compressors: { GZIP: packer, ZSTD: packer },
    createdBy: "ComePress 1.0",
  } as const;
  // Trials only rank candidates, so they compress at one level, not every level the file tries.
  const trialLevel = chooser.levels[0] ?? 1;
  const trialPacker = (bytes: Uint8Array) => compress(bytes, trialLevel);
  const trial = (column: ParquetColumn, f: Fidelity) =>
    library.parquetWriteBuffer({
      ...common,
      compressors: { GZIP: trialPacker, ZSTD: trialPacker },
      columnData: [column],
      schema: schemaOf([f]),
      rowGroupSize: ROW_GROUP,
      columnIndex: false,
      statistics: false,
    }).byteLength;

  /**
   * Each column's data and encoding for one row group. Each candidate encoding is first written
   * for a sample of the rows, and only those close to the best go on to be written in full; the
   * smallest wins. A column too small or too random to gain from compression is stored
   * uncompressed, which also reads faster. Given the choices of an earlier row group, a column
   * whose sample agrees with its earlier choice keeps it without being written in full again.
   */
  const columnsFor = (rows: readonly Row[], earlier?: Choices) => {
    const choices: Choices = [];
    const columns = plan.map((f, position): ParquetColumn => {
      const data = typedValues(rows, f) as ParquetColumn["data"];
      const codec = f.compress === false ? { codec: "UNCOMPRESSED" as const } : {};
      const candidates = (f.encodings ?? ["AUTO"]).map(
        (encoding: ParquetEncoding): ParquetColumn =>
          encoding === "AUTO"
            ? { name: f.column, data, ...codec }
            : { name: f.column, data, encoding, ...codec },
      );
      const [first] = candidates;
      choices.push(null);
      if (!first) return { name: f.column, data };
      if (candidates.length === 1) return first;
      const sample = sampleOf(data);
      const sampled = sample !== data;
      const onSample = sampled
        ? candidates.map((candidate) => trial({ ...candidate, data: sample }, f))
        : [];
      const keep = (best: ParquetColumn, plain: boolean) => {
        choices[position] = { encoding: best.encoding, plain };
        return plain ? { ...best, codec: "UNCOMPRESSED" as const } : best;
      };
      const compressible = packed !== "UNCOMPRESSED" && f.compress !== false;

      const before = earlier?.[position];
      const again =
        before && sampled && candidates.findIndex((c) => c.encoding === before.encoding);
      if (before && typeof again === "number" && again >= 0) {
        const best = Math.min(...onSample);
        if (onSample[again]! <= best * (1 + SHORTLIST_MARGIN)) {
          const chosen = candidates[again]!;
          if (!compressible) return keep(chosen, false);
          // Stored as before unless the sample clearly says otherwise.
          const ratio =
            trial({ ...chosen, codec: "UNCOMPRESSED", data: sample }, f) / onSample[again]!;
          if (ratio > 1 + SHORTLIST_MARGIN) return keep(chosen, false);
          if (ratio >= 1 - SHORTLIST_MARGIN) return keep(chosen, before.plain);
          return keep(chosen, trial({ ...chosen, codec: "UNCOMPRESSED" }, f) < trial(chosen, f));
        }
      }

      const finalists = sampled ? shortlist(candidates, onSample, data) : candidates;
      const sizes = finalists.map((candidate) => trial(candidate, f));
      const smallest = Math.min(...sizes);
      const best = finalists[sizes.indexOf(smallest)] ?? first;
      if (!compressible) return keep(best, false);
      const plain = { ...best, codec: "UNCOMPRESSED" as const };
      // Compression rarely loses; it is only checked in full where the sample says it might.
      const sampleBest = onSample[candidates.indexOf(best)];
      if (sampled && trial({ ...plain, data: sample }, f) > sampleBest!) return keep(best, false);
      return keep(best, trial(plain, f) < smallest);
    });
    return { columns, choices };
  };

  /** The candidates within SHORTLIST_MARGIN of the best on the sample, as BtrBlocks chooses. */
  const shortlist = (candidates: ParquetColumn[], sizes: number[], data: ParquetColumn["data"]) => {
    const best = Math.min(...sizes);
    // A sample hides how often values repeat, so dictionaries are tried in full whenever
    // values do repeat.
    const repeats = new Set(data as unknown[]).size * 2 <= data.length;
    return candidates.filter(
      (candidate, i) =>
        sizes[i]! <= best * (1 + SHORTLIST_MARGIN) || (repeats && candidate.encoding === undefined),
    );
  };

  const open = (writer: InstanceType<ParquetLibrary["ByteWriter"]>) =>
    new library.ParquetWriter({
      ...common,
      writer,
      schema: schemaOf(plan),
      columnIndex: options.pageIndex,
    });
  return { library, chooser, columnsFor, open, packed };
}

/** Moves a row group's offsets by `by` bytes. */
function shiftGroup({ group, indexes }: Pick<EncodedGroup, "group" | "indexes">, by: number) {
  const shift = BigInt(by);
  for (const chunk of group.columns) {
    chunk.file_offset += shift;
    const meta = chunk.meta_data;
    if (!meta) continue;
    meta.data_page_offset += shift;
    if (meta.dictionary_page_offset !== undefined) meta.dictionary_page_offset += shift;
  }
  for (const { offsetIndex } of indexes)
    for (const page of offsetIndex?.page_locations ?? []) page.offset += shift;
}

/** One row group, encoded apart from the rest of its file, as a worker does. */
export async function encodeParquetGroup(
  plan: Fidelity[],
  options: ConvertOptions,
  rows: readonly Row[],
  earlier?: Choices,
): Promise<EncodedGroup> {
  const { library, chooser, columnsFor, open } = await parquetSetup(plan, options);
  const bytes = new library.ByteWriter();
  const writer = open(bytes);
  const { columns, choices } = columnsFor(rows, earlier);
  // Synchronous: the writer has nowhere to flush to.
  void writer.write({ columnData: columns, rowGroupSize: ROW_GROUP });
  const [group] = writer.row_groups;
  if (!group) throw new Error("A row group had no rows.");
  // The file's opening "PAR1" isn't part of the group.
  const encoded = { group, indexes: writer.pendingIndexes };
  shiftGroup(encoded, -4);
  return { ...encoded, bytes: bytes.getBytes().slice(4), levels: [...chooser.used], choices };
}

/**
 * Parquet, one row group at a time. Each column of each row group tries the encodings its plan
 * lists and keeps the smallest, so every row group gets the encoding that suits its own values.
 * Row groups encoded by workers are added whole, in order.
 */
async function parquetWriter(plan: Fidelity[], options: ConvertOptions, sink: Sink) {
  const { library, chooser, columnsFor, open, packed } = await parquetSetup(plan, options);
  const bytes = new library.ByteWriter() as InstanceType<ParquetLibrary["ByteWriter"]> & {
    flush?: () => Promise<void>;
  };
  bytes.flush = async () => {
    if (!bytes.index) return;
    const chunk = new Uint8Array(bytes.buffer.slice(0, bytes.index));
    bytes.index = 0;
    await sink.write(chunk);
  };
  const writer = open(bytes);

  // Rows are gathered into whole row groups, however the source hands them over.
  let pending: Row[] = [];
  // Which row group is next, and the choices of the last one that tried every encoding.
  let groups = 0;
  let choices: Choices | undefined;
  const writeGroup = async (rows: readonly Row[]) => {
    if (!rows.length) return;
    const leads = groups++ % CHOICE_EVERY === 0;
    const chosen = columnsFor(rows, leads ? undefined : choices);
    if (leads) choices = chosen.choices;
    await writer.write({ columnData: chosen.columns, rowGroupSize: ROW_GROUP });
  };
  return {
    async add(rows: readonly Row[]) {
      pending = pending.concat(rows);
      while (pending.length >= ROW_GROUP) {
        await writeGroup(pending.slice(0, ROW_GROUP));
        pending = pending.slice(ROW_GROUP);
      }
    },
    /** Adds a row group a worker encoded, after the rows already added. */
    async append(encoded: EncodedGroup) {
      await bytes.flush?.();
      shiftGroup(encoded, bytes.offset);
      await sink.write(encoded.bytes);
      bytes.offset += encoded.bytes.length;
      writer.row_groups.push(encoded.group);
      writer.num_rows += encoded.group.num_rows;
      writer.pendingIndexes.push(...encoded.indexes);
      chooser.mark(encoded.levels);
      if (groups++ % CHOICE_EVERY === 0) choices = encoded.choices;
    },
    async finish(): Promise<WriteSummary> {
      await writeGroup(pending);
      pending = [];
      await writer.finish();
      await bytes.flush?.();
      const encodings: Encodings = {};
      for (const group of writer.row_groups)
        for (const { meta_data } of group.columns)
          for (const encoding of meta_data?.encodings ?? [])
            (encodings[encoding] ??= new Set()).add(meta_data?.path_in_schema.join(".") ?? "");
      const codec =
        packed === "UNCOMPRESSED"
          ? "None"
          : packed === "SNAPPY"
            ? "Snappy"
            : `${packed === "ZSTD" ? "Zstandard" : "Gzip"}, ${chooser.label()}`;
      return { codec, encodings, isGzipFile: false };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Arrow

/**
 * Arrow IPC, one record batch per chunk. A text column uses a dictionary when its distinct
 * texts are known and take at most half its values; the file format allows one dictionary per
 * column, so it is built from the whole file's texts before the first batch.
 */
async function arrowWriter(data: Dataset, plan: Fidelity[], dictionary: boolean, sink: Sink) {
  const arrow = await import("apache-arrow");
  /**
   * Arrow's own vectorFromArray compiles its null check with `new Function`, which the page's
   * Content-Security-Policy forbids, so this builds the vector the same way with a plain check.
   */
  const vectorOf = (values: readonly unknown[], type: ArrowType): Vector => {
    const builder = arrow.makeBuilder({ type });
    builder.isValid = (value: unknown) => value !== null;
    for (const value of values) builder.append(value as never);
    return builder.finish().toVector();
  };
  const dictionaries = new Set<string>();
  const rows = data.stats?.rows ?? data.rows.length;
  const known = new Map<string, { type: ArrowType; values: Vector; index: Map<string, number> }>();
  for (const [position, f] of plan.entries()) {
    if (f.target !== "string" || !dictionary || f.encodings?.[0] === "PLAIN") continue;
    const stats = columnStats(data, f.column);
    if (!stats.distinct) continue;
    // Missing values count as one more distinct value, as they always have here.
    const distinct = stats.distinct.size + (stats.nulls ? 1 : 0);
    if (distinct * 2 > rows) continue;
    const indexType =
      distinct <= 2 ** 7
        ? new arrow.Int8()
        : distinct <= 2 ** 15
          ? new arrow.Int16()
          : new arrow.Int32();
    const texts = [...stats.distinct];
    known.set(f.column, {
      // Numbered by column, so the same data always makes the same file.
      type: new arrow.Dictionary(new arrow.Utf8(), indexType, position),
      values: vectorOf(texts, new arrow.Utf8()),
      index: new Map(texts.map((text, i) => [text, i])),
    });
    dictionaries.add(f.column);
  }

  /** Fixed-width data built directly, so times and decimals keep every digit. */
  const fixed = <T extends Int8Array | Int16Array | Int32Array | BigInt64Array | Uint32Array>(
    type: ArrowType,
    values: unknown[],
    array: T,
    put: (array: T, value: unknown, at: number) => void,
    stride = 1,
    extra: Record<string, unknown> = {},
  ) => {
    const bitmap = new Uint8Array(Math.ceil(values.length / 8));
    let nullCount = 0;
    values.forEach((value, i) => {
      if (value === null) {
        nullCount++;
        return;
      }
      bitmap[i >> 3] = (bitmap[i >> 3] ?? 0) | (1 << (i & 7));
      put(array, value, i * stride);
    });
    return arrow.makeVector(
      arrow.makeData({
        type,
        length: values.length,
        nullCount,
        data: array,
        nullBitmap: bitmap,
        ...extra,
      } as never),
    );
  };
  const vectorFor = (f: Fidelity, values: unknown[]): Vector => {
    const { target, unit = "ms", utc, zone, precision = 18, scale = 0 } = f;
    switch (target) {
      case "int8":
        return vectorOf(values, new arrow.Int8());
      case "int16":
        return vectorOf(values, new arrow.Int16());
      case "int32":
        return vectorOf(values, new arrow.Int32());
      case "int64":
        return vectorOf(values, new arrow.Int64());
      case "float32":
        return vectorOf(values, new arrow.Float32());
      case "float64":
        return vectorOf(values, new arrow.Float64());
      case "boolean":
        return vectorOf(values, new arrow.Bool());
      case "date":
        return fixed(new arrow.DateDay(), values, new Int32Array(values.length), (d, v, at) => {
          d[at] = v as number;
        });
      case "timestamp": {
        const tz = utc ? (zone ?? "UTC") : null;
        const types = {
          s: arrow.TimestampSecond,
          ms: arrow.TimestampMillisecond,
          us: arrow.TimestampMicrosecond,
          ns: arrow.TimestampNanosecond,
        } as const;
        const Type = types[unit === "date" ? "s" : unit];
        return fixed(new Type(tz), values, new BigInt64Array(values.length), (d, v, at) => {
          d[at] = v as bigint;
        });
      }
      case "decimal":
        return fixed(
          new arrow.Decimal(scale, precision, 128),
          values,
          new Uint32Array(values.length * 4),
          (d, v, at) => d.set(toWords(v as bigint, 4), at),
          4,
        );
      case "string": {
        const shared = known.get(f.column);
        if (!shared) return vectorOf(values, new arrow.Utf8());
        const { type, values: texts, index } = shared;
        const keys = (type as InstanceType<typeof arrow.Dictionary>).indices;
        const Keys =
          keys.bitWidth === 8 ? Int8Array : keys.bitWidth === 16 ? Int16Array : Int32Array;
        return fixed(
          type,
          values,
          new Keys(values.length),
          (d, v, at) => {
            d[at] = index.get(v as string) ?? 0;
          },
          1,
          { dictionary: texts },
        );
      }
      default:
        return vectorOf(values, new arrow.Null());
    }
  };

  let schema: InstanceType<typeof arrow.Schema> | null = null;
  const writer = new arrow.RecordBatchFileWriter();
  // The writer queues its bytes until the file is closed; they are taken as each batch is
  // written, so that only one batch is ever held.
  const queue = (writer as unknown as { _sink?: { _values?: unknown } })._sink;
  const drain = async () => {
    const values = queue?._values;
    if (!Array.isArray(values)) return;
    for (const chunk of values.splice(0)) await sink.write(chunk as Uint8Array);
  };
  const addBatch = async (rows: readonly Row[]) => {
    // Objects reorder number-like keys such as "2024", so columns get placeholder names first.
    const vectors = plan.map((f, i): [string, Vector] => [
      `column${i}`,
      vectorFor(f, typedValues(rows, f)),
    ]);
    const table = new arrow.Table(Object.fromEntries(vectors));
    schema ??= new arrow.Schema(
      table.schema.fields.map(
        (field, i) => new arrow.Field(plan[i]?.column ?? field.name, field.type, true),
      ),
    );
    for (const batch of table.batches) writer.write(new arrow.RecordBatch(schema, batch.data));
    await drain();
  };
  // Batches have the same size however the source hands rows over, so the file is too.
  let pending: Row[] = [];
  let batches = 0;
  const flush = async (rows: readonly Row[]) => {
    batches++;
    await addBatch(rows);
  };
  return {
    async add(rows: readonly Row[]) {
      pending = pending.concat(rows);
      while (pending.length >= ROW_GROUP) {
        await flush(pending.slice(0, ROW_GROUP));
        pending = pending.slice(ROW_GROUP);
      }
    },
    async finish(): Promise<WriteSummary> {
      if (pending.length || !batches) await flush(pending);
      pending = [];
      writer.finish();
      if (Array.isArray(queue?._values)) await drain();
      else await sink.write(await writer.toUint8Array());
      return { codec: "None", encodings: { RLE_DICTIONARY: dictionaries }, isGzipFile: false };
    },
  };
}

// ---------------------------------------------------------------------------------------------

/** A writer for one output format, following the plan. `data` describes the rows to come. */
export async function openWriter(
  format: Format,
  data: Dataset,
  plan: Fidelity[],
  options: ConvertOptions,
  sink: Sink,
): Promise<OutputWriter> {
  if (format === "parquet") return parquetWriter(plan, options, sink);
  if (format === "feather") return arrowWriter(data, plan, options.dictionary, sink);
  if (format === "xlsx") {
    const chooser = levelChooser(options.effort);
    let rows: Row[] = [];
    return {
      async add(more) {
        if (rows.length + more.length >= EXCEL_ROW_LIMIT)
          throw new Error(
            `Excel holds at most ${(EXCEL_ROW_LIMIT - 1).toLocaleString("en-US")} rows below its header. Choose another format.`,
          );
        rows = rows.concat(more);
      },
      async finish() {
        const outputs = await Promise.all(
          chooser.levels.map((level) => writeXlsx(rows, plan, level)),
        );
        await sink.write(chooser.smallest(outputs));
        return {
          codec: `Excel’s built-in Deflate, ${chooser.label()}`,
          encodings: {},
          isGzipFile: false,
        };
      },
    };
  }
  const chooser = levelChooser(options.effort);
  const gzip = options.compression ? { pako: await import("pako"), chooser } : null;
  const out = new TextOutput(sink, gzip);
  const summary = (): WriteSummary => ({
    codec: gzip ? `Gzip, ${chooser.label()}` : "None",
    encodings: {},
    isGzipFile: !!gzip,
  });
  if (format === "json" || format === "jsonl") {
    const json = jsonWriter(plan, format, options.compactJson, out);
    return {
      add: (rows) => json.add(rows),
      async finish() {
        await json.end();
        await out.end();
        return summary();
      },
    };
  }
  const text = delimitedWriter(data, plan, options, out, delimiterFor(format, data));
  return {
    add: text.add,
    async finish() {
      await text.end();
      await out.end();
      return summary();
    },
  };
}

const delimiterFor = (format: Format, data: Dataset) =>
  format === "tsv" ? "\t" : (data.format === "csv" && data.delimiter) || ",";

// ---------------------------------------------------------------------------------------------
// Output encoded by workers

type TextFormat = "csv" | "tsv" | "json" | "jsonl";
const Z_SYNC_FLUSH = 2;

/**
 * Text for a run of rows, encoded apart from the rest of the file. Gzipped, it is raw Deflate that
 * ends on a byte, so runs join into one stream; its checksum and length complete the gzip file.
 */
export interface TextPiece {
  bytes: Uint8Array;
  crc: number;
  length: number;
  levels: number[];
}

export type EncodedUnit =
  { kind: "parquet"; group: EncodedGroup } | { kind: "text"; piece: TextPiece };

/** Whether workers can encode this format a run of rows at a time. */
export const encodesInParts = (format: Format): format is "parquet" | TextFormat =>
  format !== "xlsx" && format !== "feather";

/**
 * Encodes a run of rows, as a worker does. `first` says whether the run opens the file, which
 * holds the header or the opening bracket.
 */
export async function encodeUnit(
  format: "parquet" | TextFormat,
  data: Dataset,
  plan: Fidelity[],
  options: ConvertOptions,
  rows: readonly Row[],
  first: boolean,
  earlier?: Choices,
): Promise<EncodedUnit> {
  if (format === "parquet")
    return { kind: "parquet", group: await encodeParquetGroup(plan, options, rows, earlier) };
  const texts: string[] = [];
  const out = { push: (text: string) => void texts.push(text) };
  const writer =
    format === "json" || format === "jsonl"
      ? jsonWriter(plan, format, options.compactJson, out, first ? 0 : 1)
      : delimitedWriter(data, plan, options, out, delimiterFor(format, data), !first);
  await writer.add(rows);
  const bytes = new TextEncoder().encode(texts.join(""));
  if (!options.compression)
    return { kind: "text", piece: { bytes, crc: 0, length: 0, levels: [] } };
  const pako = await import("pako");
  const chooser = levelChooser(options.effort);
  const sample = bytes.subarray(0, LEVEL_SAMPLE);
  const level = chooser.pick(
    chooser.levels.length > 1
      ? chooser.levels.map((l) => pako.deflateRaw(sample, { level: l as 6 }).length)
      : [0],
  );
  const deflate = new pako.Deflate({ level: level as 6, raw: true });
  const chunks: Uint8Array[] = [];
  deflate.onData = (chunk) => chunks.push(chunk as Uint8Array);
  deflate.push(bytes, Z_SYNC_FLUSH);
  if (deflate.err) throw new Error(`Compression failed: ${deflate.msg}`);
  const piece = { bytes: concat(chunks), crc: crc32(bytes), length: bytes.length, levels: [level] };
  return { kind: "text", piece };
}

/** Writes runs of rows that workers encoded, in order, into one file. */
export interface Assembler {
  add(unit: EncodedUnit): Promise<void>;
  finish(): Promise<WriteSummary>;
}

/** Joins encoded runs into a file, or null for a format workers don't encode. */
export async function openAssembler(
  format: Format,
  plan: Fidelity[],
  options: ConvertOptions,
  sink: Sink,
): Promise<Assembler | null> {
  if (!encodesInParts(format)) return null;
  if (format === "parquet") {
    const writer = await parquetWriter(plan, options, sink);
    return {
      async add(unit) {
        if (unit.kind === "parquet") await writer.append(unit.group);
      },
      finish: () => writer.finish(),
    };
  }
  const chooser = levelChooser(options.effort);
  const pako = options.compression ? await import("pako") : null;
  let crc = 0;
  let length = 0;
  let started = false;
  let units = 0;
  // A gzip header as pako writes it: no name or time, and the level in the extra flags.
  const start = async (level: number) => {
    if (!pako || started) return;
    started = true;
    await sink.write(
      new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, level === 9 ? 2 : level < 2 ? 4 : 0, 3]),
    );
  };
  return {
    async add(unit) {
      if (unit.kind !== "text") return;
      const { piece } = unit;
      units++;
      if (!pako) return sink.write(piece.bytes);
      await start(piece.levels[0] ?? GZIP_LEVELS[options.effort]);
      chooser.mark(piece.levels);
      await sink.write(piece.bytes);
      crc = crc32Combine(crc, piece.crc, piece.length);
      length += piece.length;
    },
    async finish() {
      const ending = new TextEncoder().encode(
        format === "json" || format === "jsonl"
          ? jsonEnding(format, options.compactJson, units)
          : "",
      );
      if (!pako) {
        if (ending.length) await sink.write(ending);
      } else {
        const level = [...chooser.used].at(-1) ?? GZIP_LEVELS[options.effort];
        await start(level);
        // The last block closes the stream.
        await sink.write(pako.deflateRaw(ending, { level: level as 6 }));
        crc = crc32Combine(crc, crc32(ending), ending.length);
        length += ending.length;
        const trailer = new DataView(new ArrayBuffer(8));
        trailer.setUint32(0, crc, true);
        trailer.setUint32(4, length % 2 ** 32, true);
        await sink.write(new Uint8Array(trailer.buffer));
      }
      return {
        codec: pako ? `Gzip, ${chooser.label()}` : "None",
        encodings: {},
        isGzipFile: !!pako,
      };
    },
  };
}
