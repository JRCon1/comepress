/**
 * Reads files of any size a chunk at a time. A first pass learns each column's type and totals and
 * keeps the first rows to show; a conversion then reads the file again, chunk by chunk, so no more
 * than one chunk is ever held in memory.
 *
 * Given a pool of workers, a plain text file is read in parts at once, one part per worker, and
 * their totals are merged in order. A part starts just after a line break, which is only the end
 * of a row when it isn't inside quotes; each part checks that it ends outside quotes, so the part
 * after it is known to start at a row. If one doesn't, the file is read again in order.
 */
import Papa from "papaparse";
import { Gunzip } from "fflate";
import {
  checkColumns,
  detectDelimiter,
  detectFormat,
  type Dataset,
  type Format,
  type NumberType,
  type Row,
} from "./conversion";
import type { Pool } from "./pool";
import {
  addCell,
  addTime,
  emptyStats,
  emptyTimeStats,
  mergeStats,
  mergeTime,
  type ColumnStats,
  type DatasetStats,
  type TimeStats,
} from "./stats";
import {
  NULL_WORDS,
  TextInference,
  mergeInference,
  ruleFrom,
  type ColumnRule,
  type InferenceState,
  type RuleSpec,
  type Spelling,
} from "./text";
import { finer, parseTime, type TimeColumn, type TimeUnit } from "./time";
import { linkedSignal, put } from "./utils";

/** Bytes read from the file at a time. */
export const CHUNK_BYTES = 8 * 1024 * 1024;
/** Bytes a worker reads at a time: less than one chunk, as many workers read at once. */
export const WORKER_CHUNK = 2 * 1024 * 1024;
/** Rows kept to show before converting. */
export const PREVIEW_ROWS = 1_000;
/** Rows between the rows whose place in the file is noted, so a read can start there. */
export const MARK_ROWS = 4_096;
const GZIP_SLICE = 64 * 1024;
/** The longest row a text file may have; a longer one is most likely an unclosed quote. */
const MAX_ROW_CHARS = 64 * 1024 * 1024;
/** Papa guesses line breaks from this much text, as it does for a whole file. */
const GUESS_CHARS = 1024 * 1024;
const PART_MIN = 4 * 1024 * 1024;
const PART_MAX = 64 * 1024 * 1024;

export interface Progress {
  /** Bytes of the file read so far, and in all. */
  done: number;
  total: number;
  rows: number;
}

export interface ReadOptions {
  chunkBytes?: number;
  /** Rows to keep to show. Infinity keeps all of them. */
  previewRows?: number;
  onProgress?: (progress: Progress) => void;
  signal?: AbortSignal;
  /** Text read before the first rows are parsed; line breaks are guessed from it. */
  sampleChars?: number;
  /** Workers to read parts of the file at once. */
  pool?: Pool;
  /** Bytes of each part read by a worker; by default, enough parts to keep every worker busy. */
  partBytes?: number;
}

/** Where a row starts in the file, counting rows of data from 0. */
export interface Mark {
  row: number;
  byte: number;
}

/** What a worker needs to read any run of a text file's rows on its own. */
export interface Layout {
  delimiter: string;
  newline: string;
  columns: string[];
  rules: RuleSpec[];
  decimalComma: boolean;
  /** Where every MARK_ROWS-th row of each part starts, in order. */
  marks: Mark[];
}

/** A file read once in full: its first rows, its totals, and a way to read every row again. */
export interface ScannedFile {
  data: Dataset;
  file: Blob;
  /** Every row, in order, a chunk at a time. */
  rows(options?: ReadOptions): AsyncGenerator<Row[]>;
  /** Set when the file was read in parts, so its rows can be read in parts too. */
  layout?: Layout;
}

// ---------------------------------------------------------------------------------------------
// Bytes and text

async function* fileBytes(file: Blob, options: ReadOptions): AsyncGenerator<Uint8Array> {
  const size = options.chunkBytes ?? CHUNK_BYTES;
  for (let at = 0; at < file.size; at += size) {
    options.signal?.throwIfAborted();
    yield new Uint8Array(await file.slice(at, at + size).arrayBuffer());
  }
}

/** Gunzips as the bytes arrive. Archives made of several gzip members are read in full. */
async function* gunzipped(file: Blob, source: AsyncIterable<Uint8Array>) {
  const out: Uint8Array[] = [];
  let total = 0;
  let memberStart = 0;
  const stream = new Gunzip((chunk) => {
    total += chunk.length;
    out.push(chunk);
  });
  stream.onmember = () => {
    memberStart = total;
  };
  try {
    for await (const bytes of source) {
      for (let i = 0; i < bytes.length; i += GZIP_SLICE)
        stream.push(bytes.subarray(i, i + GZIP_SLICE));
      if (out.length) yield out.splice(0);
    }
  } catch (error) {
    if (error instanceof Error && "code" in error)
      throw new Error("This file ends in .gz but is not a valid gzip file. It may be damaged.");
    throw error;
  }
  if (out.length) yield out.splice(0);
  // The last four bytes hold the expanded length of the last member, less whole 4 GB.
  const tail = new Uint8Array(await file.slice(Math.max(0, file.size - 4)).arrayBuffer());
  const expected = file.size < 18 ? -1 : new DataView(tail.buffer).getUint32(0, true);
  if ((total - memberStart) % 2 ** 32 !== expected)
    throw new Error("This gzip file is incomplete or damaged.");
}

/** The file's bytes, expanded if it is gzipped. */
async function* bytesOf(file: Blob, gzipped: boolean, options: ReadOptions) {
  let done = 0;
  const counted = async function* () {
    for await (const bytes of fileBytes(file, options)) {
      done += bytes.length;
      yield bytes;
    }
  };
  if (!gzipped) {
    for await (const bytes of counted()) yield { bytes, done };
    return;
  }
  for await (const parts of gunzipped(file, counted()))
    for (const bytes of parts) yield { bytes, done };
}

const invalidText = () =>
  new Error("This file is not valid UTF-8 text. Save it again with UTF-8 encoding.");

const isUtf16 = (bytes: Uint8Array) =>
  (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);

/** Decoded text, a chunk at a time, in UTF-8 or the UTF-16 its byte order mark names. */
async function* textOf(source: AsyncIterable<{ bytes: Uint8Array; done: number }>) {
  let decoder: TextDecoder | null = null;
  let first = true;
  let done = 0;
  for await (const chunk of source) {
    done = chunk.done;
    const { bytes } = chunk;
    if (!decoder) {
      const label = !isUtf16(bytes) ? "utf-8" : bytes[0] === 0xff ? "utf-16le" : "utf-16be";
      decoder = new TextDecoder(label, { fatal: label === "utf-8" });
    }
    let text: string;
    try {
      text = decoder.decode(bytes, { stream: true });
    } catch {
      throw invalidText();
    }
    if (first && text) {
      text = text.replace(/^\uFEFF/, "");
      first = false;
    }
    yield { text, done };
  }
  try {
    const rest = decoder?.decode() ?? "";
    if (rest) yield { text: rest, done };
  } catch {
    throw invalidText();
  }
}

/** Bytes of a text in UTF-8, from character `from` up to `to`. */
function utf8Length(text: string, from: number, to: number): number {
  let bytes = to - from;
  for (let i = from; i < to; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) continue;
    if (code < 0x800) bytes += 1;
    else if (code >= 0xd800 && code <= 0xdbff) {
      // A surrogate pair is two characters and four bytes.
      bytes += 2;
      i++;
    } else bytes += 2;
  }
  return bytes;
}

/** How many of these bytes end at a whole character, so the rest can wait for the next read. */
function charBoundary(bytes: Uint8Array): number {
  const end = bytes.length;
  let start = end - 1;
  while (start > 0 && end - start < 4 && (bytes[start]! & 0xc0) === 0x80) start--;
  const lead = bytes[start] ?? 0;
  const width = lead < 0xc0 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
  return start + width > end ? start : end;
}

/** Leading byte order marks, which aren't part of the text: up to two, as textOf removes. */
function markBytes(bytes: Uint8Array): number {
  const at = (i: number) => bytes[i] === 0xef && bytes[i + 1] === 0xbb && bytes[i + 2] === 0xbf;
  return at(0) ? (at(3) ? 6 : 3) : 0;
}

// ---------------------------------------------------------------------------------------------
// CSV and TSV records

interface PapaResult {
  data: string[][];
  errors: Papa.ParseError[];
  meta: { cursor: number };
}
interface PapaHandle {
  parse(input: string, baseIndex: number, ignoreLastRow: boolean): PapaResult;
  guessLineEndings(input: string, quoteChar: string): string;
}
const PapaInternals = Papa as unknown as {
  ParserHandle: new (config: object) => PapaHandle;
  Parser: new (config: object) => { parse: PapaHandle["parse"] };
};
const { ParserHandle, Parser } = PapaInternals;

const isBlank = (fields: string[]) => fields.length === 1 && !fields[0];

/**
 * The records of delimited text, a chunk at a time, with Papa's own streaming parser: a row cut
 * off by the end of a chunk, even inside quotes, waits for the next one.
 */
async function* records(
  texts: AsyncIterable<{ text: string; done: number }>,
  delimiter: string,
  sampleChars = GUESS_CHARS,
) {
  const handle = new ParserHandle({ delimiter });
  let carry = "";
  let base = 0;
  let line = 0;
  let started = false;
  const parse = (input: string, last: boolean) => {
    const result = handle.parse(input, base, !last);
    const problem = result.errors[0];
    if (problem) throw new Error(`Row ${line + (problem.row ?? 0) + 1}: ${problem.message}.`);
    const consumed = result.meta.cursor - base;
    carry = last ? "" : input.slice(consumed);
    base = result.meta.cursor;
    const first = line;
    line += result.data.length;
    return { rows: result.data, line: first };
  };
  // Papa guesses line breaks from the first megabyte, as it does for a whole file.
  const GUESS = sampleChars;
  let done = 0;
  for await (const chunk of texts) {
    done = chunk.done;
    carry += chunk.text;
    if (!started) {
      // The guess needs a line break with something after it: "\r" alone could start "\r\n".
      const breakAt = carry.search(/[\r\n]/);
      if (carry.length < GUESS || breakAt < 0 || breakAt === carry.length - 1) continue;
      started = true;
    }
    const { rows, line: at } = parse(carry, false);
    if (carry.length > MAX_ROW_CHARS)
      throw new Error(`Row ${line + 1} is longer than 64 MB. A quote may be left open.`);
    yield { rows, line: at, done };
  }
  // A file that ends in a line break leaves nothing after its last row.
  if (started && !carry) return;
  const endsInBreak = /[\r\n]$/.test(carry);
  const { rows, line: at } = parse(carry, true);
  // The line break that ends the file is not a row.
  if (rows.length && isBlank(rows.at(-1)!) && endsInBreak) rows.pop();
  yield { rows, line: at, done };
}

/** A problem with a record of a part: `cut` when the part ended inside quotes. */
class PartProblem extends Error {
  constructor(
    readonly record: number,
    message: string,
    readonly cut = false,
  ) {
    super(message);
  }
}

interface Settings {
  delimiter: string;
  newline: string;
}

interface Batch {
  rows: string[][];
  /** Records before this batch, and bytes of the file read so far. */
  line: number;
  done: number;
  /** Where a record of this batch starts in the file; asked in order, it reads the text once. */
  startOf(index: number): number;
}

/** Finds where records of one parse start, in bytes, by counting from the last one found. */
function positions(input: string, at: number, ascii: boolean, { delimiter, newline }: Settings) {
  const quoted = input.includes('"');
  let index = 0;
  let char = 0;
  let byte = at;
  return (target: number) => {
    if (target < index) [index, char, byte] = [0, 0, at];
    let next = char;
    if (target > index) {
      if (!quoted) {
        // Without quotes, Papa splits records at each line break.
        for (let i = index; i < target; i++) next = input.indexOf(newline, next) + newline.length;
      } else {
        const parser = new Parser({ delimiter, newline, preview: target - index, fastMode: false });
        next = char + parser.parse(input.slice(char), 0, true).meta.cursor;
      }
    }
    byte += ascii ? next - char : utf8Length(input, char, next);
    [index, char] = [target, next];
    return byte;
  };
}

/**
 * The records of UTF-8 text from `start`, the start of a record, to `end`, the end of one or of
 * the file. Line breaks are given, as guessed from the start of the file.
 */
async function* rangeRecords(
  file: Blob,
  start: number,
  end: number,
  settings: Settings,
  options: Pick<ReadOptions, "chunkBytes" | "signal">,
): AsyncGenerator<Batch> {
  const handle = new ParserHandle(settings);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const size = Math.max(64, options.chunkBytes ?? WORKER_CHUNK);
  let carry = "";
  let carryBytes = 0;
  let carryAt = start;
  let base = 0;
  let line = 0;
  for (let at = start; at < end;) {
    options.signal?.throwIfAborted();
    let bytes = new Uint8Array(await file.slice(at, Math.min(end, at + size)).arrayBuffer());
    if (!bytes.length) break;
    // Reads end at whole characters, so every byte read so far is in the text.
    if (at + bytes.length < end) bytes = bytes.subarray(0, charBoundary(bytes));
    at += bytes.length;
    const last = at >= end;
    let text: string;
    try {
      text = decoder.decode(bytes, { stream: !last });
    } catch {
      throw invalidText();
    }
    const input = carry + text;
    const inputAt = carryAt;
    const inputBytes = carryBytes + bytes.length;
    const result = handle.parse(input, base, !last);
    const problem = result.errors[0];
    if (problem)
      throw new PartProblem(
        line + (problem.row ?? 0),
        problem.message,
        problem.code === "MissingQuotes",
      );
    const consumed = result.meta.cursor - base;
    base = result.meta.cursor;
    const rows = result.data;
    // The line break that ends the file is not a row.
    if (last && rows.length && isBlank(rows.at(-1)!) && /[\r\n]$/.test(input)) rows.pop();
    carry = last ? "" : input.slice(consumed);
    if (carry.length > MAX_ROW_CHARS)
      throw new PartProblem(line + rows.length, "longer than 64 MB. A quote may be left open");
    carryBytes = utf8Length(carry, 0, carry.length);
    carryAt = inputAt + inputBytes - carryBytes;
    const startOf = positions(input, inputAt, inputBytes === input.length, settings);
    yield { rows, line, done: at, startOf };
    line += rows.length;
  }
}

// ---------------------------------------------------------------------------------------------
// Column totals

interface TimeState {
  zoned?: boolean;
  unit: TimeUnit;
  filled: number;
  stats: TimeStats;
}

/** One text column's state as it is read: plain data, to pass between workers. */
export interface ColumnScanState {
  inference: InferenceState;
  blanks: number;
  nullWords: Map<string, number>;
  text: ColumnStats;
  /** Number totals as read with a decimal point, and with a decimal comma. */
  numbers: [ColumnStats, ColumnStats];
  /** Null once a value isn't a time. */
  time: TimeState | null;
}

function mergeTimeState(a: TimeState | null, b: TimeState | null): TimeState | null {
  if (!a || !b) return null;
  // Times with and without an offset can't share a column.
  if (a.zoned !== undefined && b.zoned !== undefined && a.zoned !== b.zoned) return null;
  const zoned = a.zoned ?? b.zoned;
  return {
    ...(zoned !== undefined && { zoned }),
    unit: finer(a.unit, b.unit),
    filled: a.filled + b.filled,
    stats: mergeTime(a.stats, b.stats) ?? emptyTimeStats(),
  };
}

/** The state of two consecutive chunks of a column, `a` first. Reuses a's distinct texts. */
function mergeColumnScans(a: ColumnScanState, b: ColumnScanState): ColumnScanState {
  const nullWords = new Map(a.nullWords);
  for (const [word, n] of b.nullWords) nullWords.set(word, (nullWords.get(word) ?? 0) + n);
  return {
    inference: mergeInference(a.inference, b.inference),
    blanks: a.blanks + b.blanks,
    nullWords,
    text: mergeStats(a.text, b.text, true),
    numbers: [
      mergeStats(a.numbers[0], b.numbers[0], true),
      mergeStats(a.numbers[1], b.numbers[1], true),
    ],
    time: mergeTimeState(a.time, b.time),
  };
}

const NULL_WORD_SET = new Set<string>(NULL_WORDS);

/** One text column, a value at a time: its type, and totals for each type it may turn out to be. */
class TextColumnScan {
  readonly state: ColumnScanState;
  private readonly inference: TextInference;
  private readonly onNumber = (n: number, decimalComma: boolean, text?: string) =>
    addCell(this.state.numbers[decimalComma ? 1 : 0], n, false, text);

  constructor(commaPossible: boolean, state?: ColumnScanState) {
    this.inference = new TextInference(commaPossible, state?.inference);
    this.state = state ?? {
      inference: this.inference.state,
      blanks: 0,
      nullWords: new Map(),
      text: emptyStats(),
      numbers: [emptyStats(), emptyStats()],
      time: { unit: "date", filled: 0, stats: emptyTimeStats() },
    };
  }

  add(value: string) {
    this.inference.add(value, this.onNumber);
    const state = this.state;
    if (value === "") {
      state.blanks++;
      return;
    }
    if (NULL_WORD_SET.has(value)) state.nullWords.set(value, (state.nullWords.get(value) ?? 0) + 1);
    addCell(state.text, value);
    const time = state.time;
    if (!time) return;
    // A text column is a time column when every one of its values is a time.
    const parsed = parseTime(value);
    if (
      !parsed ||
      (parsed.unit !== "date" && time.zoned !== undefined && time.zoned !== parsed.zoned)
    ) {
      state.time = null;
      return;
    }
    if (parsed.unit !== "date") time.zoned = parsed.zoned;
    time.unit = finer(time.unit, parsed.unit);
    time.filled++;
    addTime(time.stats, parsed.ns, parsed.unit, parsed.offset !== 0);
  }

  finish(decimalComma: boolean) {
    const rule = this.inference.finish(decimalComma);
    const { blanks, nullWords, text, numbers, time: times } = this.state;
    const nullWord = rule.spelling.null;
    const missing = blanks + (nullWord === undefined ? 0 : (nullWords.get(nullWord) ?? 0));
    let stats: ColumnStats;
    let time: TimeColumn | undefined;
    if (rule.kind === "text") {
      stats = { ...text, nulls: blanks };
      if (times?.filled) {
        time = { unit: times.unit, utc: times.zoned ?? false };
        stats.time = times.stats;
      }
    } else if (rule.kind === "number") {
      stats = { ...numbers[decimalComma ? 1 : 0], nulls: missing };
    } else {
      stats = emptyStats();
      stats.nulls = missing;
      if (rule.kind === "boolean") {
        const filled = text.strings - (nullWord === undefined ? 0 : (nullWords.get(nullWord) ?? 0));
        stats.booleans = filled;
        stats.nonUuid = filled;
      }
    }
    return { rule, stats, time };
  }
}

/** Whether a row of texts is empty once read with these rules. */
const isEmptyRow = (values: string[], rules: ColumnRule[]) =>
  values.every((v, i) => rules[i]!.cell(v) === null);

/** A row of data with the wrong number of fields: `row` counts rows of data before it. */
class RowWidth extends Error {
  constructor(
    readonly row: number,
    readonly fields: number,
  ) {
    super("Row width");
  }
}

/** The rows of a file or a part of one, read so far: plain data, to pass between workers. */
export interface BodyState {
  rows: number;
  scans: ColumnScanState[];
  decimalComma: boolean;
  preview: string[][];
  /** The rows at the end so far whose every value is empty or a null word. */
  trailing: string[][];
}

/** The state of two consecutive parts of a file, `a` first. */
function mergeBodies(a: BodyState, b: BodyState, previewRows: number): BodyState {
  return {
    rows: a.rows + b.rows,
    scans: a.scans.map((scan, i) => mergeColumnScans(scan, b.scans[i]!)),
    decimalComma: a.decimalComma || b.decimalComma,
    preview:
      a.preview.length < previewRows
        ? a.preview.concat(b.preview.slice(0, previewRows - a.preview.length))
        : a.preview,
    trailing: b.trailing.length === b.rows ? a.trailing.concat(b.trailing) : b.trailing,
  };
}

const looksDecimalComma = (fields: string[]) => fields.some((v) => /^-?\d+,\d+$/.test(v));

/** Reads records into rows of data, after the header if there is one. */
class BodyScan {
  rows = 0;
  decimalComma = false;
  preview: string[][] = [];
  trailing: string[][] = [];
  scans: TextColumnScan[] = [];
  columns: string[] | null;
  private awaitingHeader: boolean;

  /** `columns`, when known, are those of the header; `header` says whether to read past it. */
  constructor(
    private readonly settings: {
      columns: string[] | null;
      header: boolean;
      commaPossible: boolean;
      previewRows: number;
    },
  ) {
    this.columns = settings.columns;
    this.awaitingHeader = settings.header;
    if (this.columns) this.start(this.columns);
  }

  private start(columns: string[]) {
    this.scans = columns.map(() => new TextColumnScan(this.settings.commaPossible));
  }

  /** Adds a record. Whether it was a row of data. */
  add(fields: string[]): boolean {
    if (this.awaitingHeader) {
      if (isBlank(fields)) return false;
      this.awaitingHeader = false;
      if (!this.columns) {
        checkColumns(fields);
        this.columns = fields;
        this.start(fields);
      }
      return false;
    }
    const expected = this.scans.length;
    // In a file with one column, a blank line is a row with an empty value.
    if (expected !== 1 && isBlank(fields)) return false;
    if (fields.length !== expected) throw new RowWidth(this.rows, fields.length);
    for (let i = 0; i < expected; i++) this.scans[i]!.add(fields[i]!);
    if (this.settings.commaPossible && !this.decimalComma)
      this.decimalComma = looksDecimalComma(fields);
    if (this.rows < this.settings.previewRows) this.preview.push(fields);
    if (fields.every((v) => v === "" || NULL_WORD_SET.has(v))) this.trailing.push(fields);
    else if (this.trailing.length) this.trailing = [];
    this.rows++;
    return true;
  }

  state(): BodyState {
    const { rows, decimalComma, preview, trailing } = this;
    return { rows, scans: this.scans.map((s) => s.state), decimalComma, preview, trailing };
  }
}

/**
 * The separators to try, in order. A header without commas may come from a spreadsheet that
 * separates fields differently; another separator is only used when every row agrees with it,
 * so each that agrees with the first megabyte is tried in turn, then the comma.
 */
async function separators(file: Blob, gzipped: boolean, size = 1024 * 1024): Promise<string[]> {
  let sample = "";
  for await (const { text } of textOf(bytesOf(file, gzipped, { chunkBytes: size }))) {
    sample += text;
    // The sample holds at least the header line.
    if (sample.length >= size && sample.includes("\n")) break;
  }
  // A row cut off by the end of the sample would disagree with every separator.
  const end = sample.length >= size ? sample.lastIndexOf("\n") : -1;
  if (end > 0) sample = sample.slice(0, end);
  const width = (delimiter: string) =>
    Papa.parse<string[]>(sample, { delimiter, preview: 1 }).data[0]?.length ?? 0;
  if (width(",") > 1 || detectDelimiter(sample) === ",") return [","];
  const agreeing = [";", "\t", "|"].filter((delimiter) => {
    const expected = width(delimiter);
    if (expected < 2) return false;
    const { data } = Papa.parse<string[]>(sample, { delimiter });
    return data.every((fields) => fields.length === expected || isBlank(fields));
  });
  return [...agreeing, ","];
}

class DelimiterMismatch extends Error {}

const widthError = (row: number, n: number, expected: number) =>
  new Error(`Row ${row + 2} has ${n} field${n === 1 ? "" : "s"}; expected ${expected}.`);

// ---------------------------------------------------------------------------------------------
// Reading a part of a file

export interface PartTask {
  file: Blob;
  start: number;
  end: number;
  /** Whether the part holds the header, which is skipped. */
  first: boolean;
  delimiter: string;
  newline: string;
  columns: string[];
  commaPossible: boolean;
  previewRows: number;
  chunkBytes: number;
}

export interface PartScan {
  /** Records read, blank lines and the header included, to number rows in messages. */
  records: number;
  /** The part's state, without its distinct texts and rows to show, which come packed. */
  body: BodyState;
  /**
   * Each column's distinct texts, or null past the limit, and the rows to show, as JSON. One
   * string passes between workers far faster than thousands, and is only read while needed.
   */
  packed: { distinct: (string | null)[]; preview: string };
  /** Where every MARK_ROWS-th row of the part starts. */
  marks: number[];
  problem?: { record: number; message: string; cut: boolean };
  width?: { row: number; fields: number };
}

/** Reads one part of a file, in a worker. */
export async function scanPart(task: PartTask, signal?: AbortSignal): Promise<PartScan> {
  const body = new BodyScan({
    columns: task.columns,
    header: task.first,
    commaPossible: task.commaPossible,
    previewRows: task.previewRows,
  });
  const marks: number[] = [];
  let records = 0;
  const settings = { delimiter: task.delimiter, newline: task.newline };
  const read = { chunkBytes: task.chunkBytes, ...(signal && { signal }) };
  const result = () => {
    const state = body.state();
    const distinct = state.scans.map((scan) =>
      scan.text.distinct ? JSON.stringify([...scan.text.distinct]) : null,
    );
    const scans = state.scans.map((scan) => ({ ...scan, text: { ...scan.text, distinct: null } }));
    const packed = { distinct, preview: JSON.stringify(state.preview) };
    return { records, body: { ...state, scans, preview: [] }, packed, marks };
  };
  try {
    for await (const batch of rangeRecords(task.file, task.start, task.end, settings, read)) {
      const { rows } = batch;
      for (let i = 0; i < rows.length; i++) {
        const row = body.rows;
        if (body.add(rows[i]!) && row % MARK_ROWS === 0) marks.push(batch.startOf(i));
      }
      records = batch.line + rows.length;
    }
  } catch (error) {
    if (error instanceof PartProblem) {
      const { record, message, cut } = error;
      return { ...result(), problem: { record, message, cut } };
    }
    if (error instanceof RowWidth)
      return { ...result(), width: { row: error.row, fields: error.fields } };
    throw error;
  }
  return result();
}

/** A part's state with what it packed, read only where the parts before it still need it. */
function unpack(part: PartScan, before: BodyState | null, previewRows: number): BodyState {
  const scans = part.body.scans.map((scan, i) => {
    const packed = part.packed.distinct[i] ?? null;
    // Once the parts before are past the limit, so is the whole file.
    const needed = !before || before.scans[i]?.text.distinct !== null;
    const distinct = packed !== null && needed ? new Set<string>(JSON.parse(packed)) : null;
    return { ...scan, text: { ...scan.text, distinct } };
  });
  const needed = !before || before.preview.length < previewRows;
  const preview = needed ? (JSON.parse(part.packed.preview) as string[][]) : [];
  return { ...part.body, scans, preview };
}

/** Where the record after `from` starts: just after the next line break, or -1. */
async function nextLineStart(file: Blob, from: number, newline: string): Promise<number> {
  const needle = new TextEncoder().encode(newline);
  for (let size = 64 * 1024, at = from; at < file.size && size <= PART_MIN; size *= 2) {
    // Overlap by a byte, so a "\r\n" cut by the end of a read is still found.
    const bytes = new Uint8Array(await file.slice(at, at + size).arrayBuffer());
    for (let i = 0; i + needle.length <= bytes.length; i++) {
      if (bytes[i] !== needle[0] || (needle.length > 1 && bytes[i + 1] !== needle[1])) continue;
      return at + i + needle.length;
    }
    at += Math.max(1, bytes.length - (needle.length - 1));
  }
  return -1;
}

/**
 * Reads a plain text file in parts at once. Null when it should be read in order instead: when
 * it is too short to split, or a part starts inside quotes.
 */
async function scanParts(
  file: Blob,
  chosen: string,
  strict: boolean,
  options: ReadOptions,
  pool: Pool,
): Promise<{ columns: string[]; body: BodyState; layout: Omit<Layout, "rules"> } | null> {
  const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  if (isUtf16(head)) return null;
  const marksAt = markBytes(head);

  // Line breaks are guessed from the start of the text, as when reading in order.
  let sample = "";
  for await (const { text } of textOf(bytesOf(file, false, { chunkBytes: GUESS_CHARS }))) {
    sample += text;
    if (sample.length >= GUESS_CHARS && /[\r\n][^]/.test(sample)) break;
  }
  const newline = new ParserHandle({ delimiter: chosen }).guessLineEndings(sample, '"');
  const parsed = new ParserHandle({ delimiter: chosen, newline }).parse(sample, 0, true).data;
  const headerAt = parsed.findIndex((fields) => !isBlank(fields));
  if (headerAt < 0) return null;
  const columns = parsed[headerAt]!;
  checkColumns(columns);
  const headerChars = new Parser({
    delimiter: chosen,
    newline,
    preview: headerAt + 1,
    fastMode: false,
  }).parse(sample, 0, true).meta.cursor;
  const headerEnd = marksAt + utf8Length(sample, 0, headerChars);

  const partBytes =
    options.partBytes ??
    Math.min(PART_MAX, Math.max(PART_MIN, Math.ceil(file.size / (pool.size * 4))));
  if (file.size < partBytes * 2) return null;
  const starts = [marksAt];
  for (let at = Math.max(partBytes, headerEnd); at < file.size; at += partBytes) {
    const start = await nextLineStart(file, at, newline);
    if (start < 0 || start >= file.size) break;
    if (start > starts.at(-1)!) starts.push(start);
    at = Math.max(at, start - 1);
  }
  if (starts.length < 2) return null;

  const { signal, abort } = linkedSignal(options.signal);
  const previewRows = options.previewRows ?? PREVIEW_ROWS;
  const commaPossible = chosen === ";";
  let done = 0;
  let read = 0;
  const parts = starts.map((start, i) => {
    const end = starts[i + 1] ?? file.size;
    const task: PartTask = {
      file,
      start,
      end,
      first: i === 0,
      delimiter: chosen,
      newline,
      columns,
      commaPossible,
      previewRows,
      chunkBytes: WORKER_CHUNK,
    };
    const scan = pool.run<PartScan>({ kind: "scan", task }, signal).then((part) => {
      done += end - start;
      read += part.body.rows;
      options.onProgress?.({ done, total: file.size, rows: read });
      return part;
    });
    scan.catch(() => {});
    return scan;
  });

  try {
    let body: BodyState | null = null;
    let records = 0;
    const marks: Mark[] = [];
    for (const scan of parts) {
      const part = await scan;
      const before = body?.rows ?? 0;
      if (part.problem?.cut) return null;
      if (part.problem)
        throw new Error(`Row ${records + part.problem.record + 1}: ${part.problem.message}.`);
      if (part.width) {
        if (strict) throw new DelimiterMismatch();
        throw widthError(before + part.width.row, part.width.fields, columns.length);
      }
      part.marks.forEach((byte, k) => marks.push({ row: before + k * MARK_ROWS, byte }));
      const unpacked = unpack(part, body, previewRows);
      body = body ? mergeBodies(body, unpacked, previewRows) : unpacked;
      records += part.records;
    }
    return {
      columns,
      body: body!,
      layout: { delimiter: chosen, newline, columns, decimalComma: false, marks },
    };
  } finally {
    abort();
  }
}

// ---------------------------------------------------------------------------------------------

async function scanDelimited(
  file: Blob,
  name: string,
  format: "csv" | "tsv",
  gzipped: boolean,
  options: ReadOptions,
): Promise<ScannedFile> {
  const list = format === "tsv" ? ["\t"] : await separators(file, gzipped, options.sampleChars);
  for (let i = 0; ; i++) {
    try {
      return await scanWith(list[i]!, i < list.length - 1);
    } catch (error) {
      if (!(error instanceof DelimiterMismatch)) throw error;
    }
  }

  /** `strict`: a row that disagrees with the separator means another should be tried. */
  async function scanWith(chosen: string, strict: boolean): Promise<ScannedFile> {
    const { pool } = options;
    if (pool && !gzipped) {
      const parts = await scanParts(file, chosen, strict, options, pool);
      if (parts) return finish(chosen, parts.columns, parts.body, parts.layout);
    }
    const body = new BodyScan({
      columns: null,
      header: true,
      commaPossible: chosen === ";",
      previewRows: options.previewRows ?? PREVIEW_ROWS,
    });
    const parsed = records(textOf(bytesOf(file, gzipped, options)), chosen, options.sampleChars);
    for await (const { rows, done } of parsed) {
      for (const fields of rows) {
        try {
          body.add(fields);
        } catch (error) {
          if (!(error instanceof RowWidth)) throw error;
          if (strict) throw new DelimiterMismatch();
          throw widthError(error.row, error.fields, body.scans.length);
        }
      }
      options.onProgress?.({ done, total: file.size, rows: body.rows });
    }
    return finish(chosen, body.columns ?? [], body.state());
  }

  function finish(
    chosen: string,
    columns: string[],
    body: BodyState,
    layout?: Omit<Layout, "rules">,
  ): ScannedFile {
    checkColumns(columns);
    const { decimalComma, preview, trailing } = body;
    const commaPossible = chosen === ";";
    const finished = body.scans.map((state) =>
      new TextColumnScan(commaPossible, state).finish(decimalComma),
    );
    const rules = finished.map((f) => f.rule);
    const numbers: Record<string, NumberType> = {};
    const spellings: Record<string, Spelling> = {};
    const times: Record<string, TimeColumn> = {};
    const stats = new Map<string, ColumnStats>();
    columns.forEach((column, i) => {
      const { rule, stats: totals, time } = finished[i]!;
      if (rule.isFloat) put(numbers, column, "float64");
      if (Object.keys(rule.spelling).length) put(spellings, column, rule.spelling);
      if (time) put(times, column, time);
      stats.set(column, totals);
    });
    let trailingEmpty = 0;
    for (let i = trailing.length - 1; i >= 0 && isEmptyRow(trailing[i]!, rules); i--)
      trailingEmpty++;
    const toRow = rowMaker(columns, rules);
    const totals: DatasetStats = { rows: body.rows, trailingEmpty, columns: stats };
    const data: Dataset = {
      name,
      rows: preview.map(toRow),
      columns,
      bytes: file.size,
      format,
      delimiter: chosen,
      numbers,
      spellings,
      times,
      ...(decimalComma && { decimalComma }),
      ...(body.rows > preview.length && { stats: totals }),
    };
    const header = columns;
    return {
      data,
      file,
      ...(layout && {
        layout: {
          ...layout,
          decimalComma,
          rules: rules.map(({ kind, spelling, isFloat }) => ({ kind, spelling, isFloat })),
        },
      }),
      async *rows(again: ReadOptions = {}) {
        let seenHeader = false;
        let read = 0;
        const texts = textOf(bytesOf(file, gzipped, { ...options, ...again }));
        for await (const { rows, done } of records(texts, chosen, options.sampleChars)) {
          const out: Row[] = [];
          for (const fields of rows) {
            if (!seenHeader) {
              if (isBlank(fields)) continue;
              seenHeader = true;
              continue;
            }
            if (header.length !== 1 && isBlank(fields)) continue;
            out.push(toRow(fields));
          }
          read += out.length;
          again.onProgress?.({ done, total: file.size, rows: read });
          if (out.length) yield out;
        }
      },
    };
  }
}

const rowMaker =
  (columns: string[], rules: ColumnRule[]) =>
  (fields: string[]): Row =>
    Object.fromEntries(columns.map((c, i) => [c, rules[i]!.cell(fields[i] ?? "")]));

// ---------------------------------------------------------------------------------------------
// Reading runs of rows in parts

/** A run of rows read on its own: from a noted row, skipping some, then taking `count`. */
export interface Unit {
  /** Where the noted row starts, and rows of data to skip from it. */
  start: number;
  skip: number;
  count: number;
  /** Roughly where the run ends, to tell progress. */
  until: number;
}

/** The file's rows in runs of `size`, each starting from the nearest noted row. */
export function unitsOf(layout: Layout, rows: number, size: number, bytes: number): Unit[] {
  const { marks } = layout;
  const units: Unit[] = [];
  let m = 0;
  for (let first = 0; first < rows; first += size) {
    while (m + 1 < marks.length && marks[m + 1]!.row <= first) m++;
    const mark = marks[m]!;
    units.push({
      start: mark.byte,
      skip: first - mark.row,
      count: Math.min(size, rows - first),
      until: bytes,
    });
  }
  units.forEach((unit, i) => (unit.until = units[i + 1]?.start ?? bytes));
  return units;
}

/** The rows of one run, a chunk at a time. */
export async function* unitRows(
  file: Blob,
  layout: Layout,
  unit: Unit,
  options: Pick<ReadOptions, "chunkBytes" | "signal"> = {},
): AsyncGenerator<Row[]> {
  const { columns, delimiter, newline } = layout;
  const toRow = rowMaker(
    columns,
    layout.rules.map((rule) => ruleFrom(rule, layout.decimalComma)),
  );
  const single = columns.length === 1;
  let skip = unit.skip;
  let left = unit.count;
  const batches = rangeRecords(file, unit.start, file.size, { delimiter, newline }, options);
  for await (const { rows } of batches) {
    const out: Row[] = [];
    for (const fields of rows) {
      if (!single && isBlank(fields)) continue;
      if (skip > 0) {
        skip--;
        continue;
      }
      out.push(toRow(fields));
      if (--left === 0) break;
    }
    if (out.length) yield out;
    if (left === 0) return;
  }
}

// ---------------------------------------------------------------------------------------------

/** Reads a file in chunks: its format, first rows and totals. */
export async function scanFile(file: File, options: ReadOptions = {}): Promise<ScannedFile> {
  if (!file.size) throw new Error("This file is empty.");
  let name = file.name;
  const gzipped = /\.gz$/i.test(name);
  if (gzipped) name = name.slice(0, -3);
  let head: Uint8Array = new Uint8Array(await file.slice(0, 64 * 1024).arrayBuffer());
  if (gzipped) {
    // The format is told by the first bytes of what the archive holds.
    const out: Uint8Array[] = [];
    try {
      new Gunzip((chunk) => out.push(chunk)).push(head);
    } catch {
      // A damaged archive is reported when it is read.
    }
    head = out[0] ?? new Uint8Array();
  }
  const format: Format = detectFormat(head, name);
  if (format === "csv" || format === "tsv")
    return scanDelimited(file, file.name, format, gzipped, options);
  throw new Error(`Reading ${format} files in chunks is not available yet.`);
}
