/**
 * Reading and writing the values text formats have no standard spelling for: missing values,
 * true and false, NaN and infinity. pandas, R, Spark and Excel each write them differently.
 */
import type { Cell } from "./conversion";
import type { TextStyle } from "./methods";
import { isExact } from "./numbers";

/** How a source file spelled special values, so they can be written back the same way. */
export type Spelling = Partial<Pick<TextStyle, "null" | "true" | "false" | "nan" | "infinity">>;

// Words that tools write for a missing value. "NA" alone could be a country or region code.
export const NULL_WORDS = ["NA", "N/A", "n/a", "NULL", "null", "None", "#N/A", "<NA>"];
const AMBIGUOUS_NULLS = new Set(["NA"]);
const BOOLEANS = [
  ["true", "false"],
  ["True", "False"],
  ["TRUE", "FALSE"],
] as const;
const NAN_WORDS = new Set(["NaN", "nan", "NAN"]);
const INFINITY_WORDS = new Set(["Inf", "inf", "INF", "Infinity", "infinity", "INFINITY"]);
const COMMA_NUMBER = /^-?(0|[1-9]\d*)(,\d+)?$/;

const isDigit = (c: number) => c >= 48 && c <= 57;

/**
 * Whether text is a number as NUMBER spells it: -?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?. Checked
 * a character at a time, since every cell of a large file is tested.
 */
function isNumberText(text: string): boolean {
  const length = text.length;
  let i = text.charCodeAt(0) === 45 ? 1 : 0;
  if (i >= length) return false;
  if (text.charCodeAt(i) === 48) i++;
  else if (isDigit(text.charCodeAt(i))) while (i < length && isDigit(text.charCodeAt(i))) i++;
  else return false;
  if (i < length && text.charCodeAt(i) === 46) {
    if (++i >= length || !isDigit(text.charCodeAt(i))) return false;
    while (i < length && isDigit(text.charCodeAt(i))) i++;
  }
  if (i < length && (text.charCodeAt(i) | 32) === 101) {
    i++;
    if (i < length && (text.charCodeAt(i) === 43 || text.charCodeAt(i) === 45)) i++;
    if (i >= length || !isDigit(text.charCodeAt(i))) return false;
    while (i < length && isDigit(text.charCodeAt(i))) i++;
  }
  return i === length;
}

/** Whether number text has a decimal point or comma or an exponent, so it writes a decimal. */
function hasDecimalMark(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 46 || c === 44 || c === 101 || c === 69) return true;
  }
  return false;
}

/** A number written in text, or undefined when the text isn't one or has more digits than fit. */
export function parseNumber(text: string, decimalComma = false): number | undefined {
  // With decimal commas, a dot may group thousands, so only comma decimals are numbers.
  if (decimalComma && !COMMA_NUMBER.test(text)) return undefined;
  const plain = decimalComma ? text.replace(",", ".") : text;
  if (!isNumberText(plain)) return undefined;
  const n = Number(plain);
  if (!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n))) return undefined;
  return isExact(plain, n) ? n : undefined;
}

export interface InferredColumn {
  cells: Cell[];
  spelling: Spelling;
  /** Whether the text writes decimals, so whole values such as 1.0 still mean a decimal column. */
  isFloat: boolean;
}

/** What a text column turned out to hold, and how each of its texts is read. */
export interface ColumnRule {
  kind: "text" | "null" | "boolean" | "number";
  spelling: Spelling;
  isFloat: boolean;
  cell: (value: string) => Cell;
}

const NULL_WORD_SET = new Set(NULL_WORDS);

type NumberListener = (n: number, decimalComma: boolean, text?: string) => void;

/** How the numbers of a column read under one decimal mark. */
interface NumberReading {
  numeric: boolean;
  isFloat: boolean;
  nan?: string;
  infinity?: string;
}

/** What a column's values so far allow it to be. Plain data, so it can pass between workers. */
export interface InferenceState {
  hasBlank: boolean;
  nullWords: Set<string>;
  other: boolean;
  pairs: boolean[];
  readings: [NumberReading, NumberReading];
}

const sameWord = (a: string | undefined, b: string | undefined) =>
  a === undefined || b === undefined || a === b;

function mergeReading(a: NumberReading, b: NumberReading): NumberReading {
  const reading: NumberReading = {
    // A second spelling of NaN or infinity makes the column text, as it does read in order.
    numeric: a.numeric && b.numeric && sameWord(a.nan, b.nan) && sameWord(a.infinity, b.infinity),
    isFloat: a.isFloat || b.isFloat,
  };
  const nan = a.nan ?? b.nan;
  const infinity = a.infinity ?? b.infinity;
  if (nan !== undefined) reading.nan = nan;
  if (infinity !== undefined) reading.infinity = infinity;
  return reading;
}

/** What two consecutive chunks of a column allow it to be, `a` first. */
export function mergeInference(a: InferenceState, b: InferenceState): InferenceState {
  return {
    hasBlank: a.hasBlank || b.hasBlank,
    nullWords: new Set([...a.nullWords, ...b.nullWords]),
    other: a.other || b.other,
    pairs: a.pairs.map((pair, i) => pair && (b.pairs[i] ?? false)),
    readings: [
      mergeReading(a.readings[0], b.readings[0]),
      mergeReading(a.readings[1], b.readings[1]),
    ],
  };
}

/** What a column turned out to hold, without the function that reads it, to pass to a worker. */
export type RuleSpec = Omit<ColumnRule, "cell">;

/** The rule that reads a column's texts, from what it turned out to hold. */
export function ruleFrom(spec: RuleSpec, decimalComma = false): ColumnRule {
  const { kind, spelling, isFloat } = spec;
  if (kind === "text") return { ...spec, cell: (v) => (v === "" ? null : v) };
  if (kind === "null") return { ...spec, cell: () => null };
  if (kind === "boolean") {
    const { true: t, false: f } = spelling;
    return { ...spec, cell: (v) => (v === t ? true : v === f ? false : null) };
  }
  const { null: nullWord, nan, infinity } = spelling;
  return {
    kind,
    spelling,
    isFloat,
    cell: (v) => {
      if (v === "" || v === nullWord) return null;
      const n = parseNumber(v, decimalComma);
      if (n !== undefined) return n;
      if (v === nan) return NaN;
      if (infinity !== undefined && v.replace(/^[+-]/, "") === infinity)
        return v.startsWith("-") ? -Infinity : Infinity;
      return null;
    },
  };
}

/**
 * Infers a text column's type one value at a time, so a column of any length can be read in
 * chunks. Types are inferred per column: converting only the numeric-looking cells of a text
 * column would rewrite values such as "1.10" next to "1.2a". Each special word must be spelled
 * one way, so the column can be written back unchanged. Both decimal marks are followed, since
 * whether a file uses decimal commas is known only once all of it is read.
 */
export class TextInference {
  readonly state: InferenceState;
  private anyPair: boolean;

  constructor(
    private readonly commaPossible = true,
    state?: InferenceState,
  ) {
    this.state = state ?? {
      hasBlank: false,
      nullWords: new Set(),
      other: false,
      pairs: BOOLEANS.map(() => true),
      readings: [
        { numeric: true, isFloat: false },
        { numeric: true, isFloat: false },
      ],
    };
    this.anyPair = this.state.pairs.some(Boolean);
  }

  /**
   * Adds a value. `onNumber` receives each number it reads, with the decimal mark it read it by
   * and, for a finite number, its text with a decimal point.
   */
  add(value: string, onNumber?: NumberListener) {
    const state = this.state;
    if (value === "") {
      state.hasBlank = true;
      return;
    }
    if (NULL_WORD_SET.has(value)) {
      state.nullWords.add(value);
      return;
    }
    state.other = true;
    if (this.anyPair) {
      const { pairs } = state;
      let any = false;
      for (let i = 0; i < BOOLEANS.length; i++) {
        const [t, f] = BOOLEANS[i]!;
        if (pairs[i] && value !== t && value !== f) pairs[i] = false;
        any ||= pairs[i]!;
      }
      this.anyPair = any;
    }
    this.read(state.readings[0], value, false, onNumber);
    if (this.commaPossible) this.read(state.readings[1], value, true, onNumber);
  }

  private read(
    reading: NumberReading,
    value: string,
    decimalComma: boolean,
    onNumber?: NumberListener,
  ) {
    if (!reading.numeric) return;
    const n = parseNumber(value, decimalComma);
    if (n !== undefined) {
      if (!reading.isFloat && hasDecimalMark(value)) reading.isFloat = true;
      onNumber?.(n, decimalComma, decimalComma ? value.replace(",", ".") : value);
      return;
    }
    const word = value.replace(/^[+-]/, "");
    if (NAN_WORDS.has(value) && (reading.nan ?? value) === value) {
      reading.nan = value;
      onNumber?.(NaN, decimalComma);
    } else if (INFINITY_WORDS.has(word) && (reading.infinity ?? word) === word) {
      reading.infinity = word;
      onNumber?.(value.startsWith("-") ? -Infinity : Infinity, decimalComma);
    } else {
      reading.numeric = false;
      return;
    }
    reading.isFloat = true;
  }

  finish(decimalComma = false): ColumnRule {
    const { nullWords, hasBlank, other, pairs, readings } = this.state;
    const text = ruleFrom({ kind: "text", spelling: {}, isFloat: false });
    const [only] = nullWords;
    const nullWord = nullWords.size === 1 && !hasBlank ? only : undefined;
    // Null words that don't stand for missing values are text, which no other type reads.
    if (nullWord === undefined && nullWords.size) return text;
    const nullSpelling: Spelling = nullWord === undefined ? {} : { null: nullWord };
    if (!other) {
      if (nullWord === undefined || AMBIGUOUS_NULLS.has(nullWord)) return text;
      return ruleFrom({ kind: "null", spelling: nullSpelling, isFloat: false });
    }
    const pair = BOOLEANS.find((_, i) => pairs[i]);
    if (pair) {
      const [t, f] = pair;
      const spelling = { ...nullSpelling, true: t, false: f };
      return ruleFrom({ kind: "boolean", spelling, isFloat: false });
    }
    const reading = readings[decimalComma && this.commaPossible ? 1 : 0];
    if (!reading.numeric) return text;
    const { nan, infinity } = reading;
    const spelling: Spelling = { ...nullSpelling };
    if (nan !== undefined) spelling.nan = nan;
    if (infinity !== undefined) spelling.infinity = infinity;
    return ruleFrom({ kind: "number", spelling, isFloat: reading.isFloat }, decimalComma);
  }
}

/** The values of one text column, read with the type all of them share. */
export function inferColumn(values: string[], decimalComma = false): InferredColumn {
  const inference = new TextInference(decimalComma);
  for (const value of values) inference.add(value);
  const { cell, spelling, isFloat } = inference.finish(decimalComma);
  return { cells: values.map(cell), spelling, isFloat };
}

/** Semicolon files from European spreadsheets write decimals with a comma, such as 1,5. */
export function usesDecimalComma(delimiter: string, rows: string[][]): boolean {
  return delimiter === ";" && rows.some((fields) => fields.some((v) => /^-?\d+,\d+$/.test(v)));
}

/** A cell as text in a CSV or TSV file. */
export function cellText(
  value: Cell,
  style: TextStyle,
  isFloat: boolean,
  decimalComma: boolean,
): string {
  if (value === null) return style.null;
  if (typeof value === "boolean") return value ? style.true : style.false;
  if (typeof value === "string") return value;
  if (Number.isNaN(value)) return style.nan;
  if (!Number.isFinite(value)) return value > 0 ? style.infinity : `-${style.infinity}`;
  if (Object.is(value, -0)) return isFloat ? "-0.0" : "-0";
  let text = String(value);
  // 1.0 rather than 1 keeps a decimal column a decimal column in pandas, Polars and readr.
  if (isFloat && Number.isInteger(value) && !/e/.test(text)) text += ".0";
  return decimalComma ? text.replace(".", ",") : text;
}
