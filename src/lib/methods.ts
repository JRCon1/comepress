import type { Format, Result } from "./conversion";
import type { TimeStyle, TimeUnit } from "./time";
import { own } from "./utils";

/** What a size-reducing method does, in words for the person using it. Shown wherever it appears. */
export interface Method {
  title: string;
  what: string;
  example: string;
  tradeoff: string;
  lossless: boolean;
  /** What a method that isn't lossless does to the data. */
  effect?: string;
  formats: Format[];
}

const ALL: Format[] = ["parquet", "csv", "xlsx", "json", "jsonl", "feather", "tsv"];
const TYPED: Format[] = ["parquet", "feather"];

export const METHODS = {
  integers: {
    title: "Integer bit size",
    what: "Every whole number takes a fixed number of bits. At 64-bit, even the number 5 uses 8 bytes. A smaller size stores the same number in fewer bytes.",
    example:
      "8-bit holds −128 to 127, 16-bit about ±32 thousand, 32-bit about ±2.1 billion. An age column moved from 64-bit to 8-bit goes from 8 bytes per value to 1.",
    tradeoff:
      "No value changes: a column that doesn’t fit your choice uses the next size up. Numbers added later must fit too, and some tools overflow when they multiply 8- or 16-bit columns.",
    lossless: true,
    formats: TYPED,
  },
  timePrecision: {
    title: "Time precision",
    what: "Stores each date and time column in the coarsest unit that still holds every value exactly: seconds, milliseconds, microseconds or nanoseconds. Times that are all midnight, with no time zone, become dates.",
    example:
      "A nanosecond column whose readings all fall on whole seconds is stored in seconds. Steps between readings shrink from 1,000,000,000 to 1, which takes far fewer bits.",
    tradeoff:
      "No time changes. The column’s unit does, and some tools show it. Parquet has no seconds unit, so milliseconds is its coarsest.",
    lossless: true,
    formats: TYPED,
  },
  codec: {
    title: "Compression method",
    what: "Finds patterns that repeat in the file and writes each one once, with short references to it. Snappy is quick. Gzip searches harder, so files are smaller but slower to write. Zstandard usually makes the smallest files and opens fastest of the three.",
    example:
      "A status column that says “shipped” thousands of times becomes one copy plus references.",
    tradeoff:
      "Nothing is lost. pandas, Polars, DuckDB, R, Spark 3 and Power BI open all three. Very old tools, such as Spark 2, can’t open Zstandard.",
    lossless: true,
    formats: ["parquet"],
  },
  effort: {
    title: "Compression effort",
    what: "Sets how long Gzip or Zstandard searches for repeated patterns. More effort finds more of them, which makes a smaller file.",
    example:
      "For Gzip, Fast and Standard are levels 1 and 6, and Maximum tries levels 6 and 9 and keeps the smaller, since on very repetitive data level 9 can come out larger. For Zstandard they are levels 1 and 3, and Maximum tries 3 and 19.",
    tradeoff: "Nothing is lost. Higher effort only takes longer to write, not to open.",
    lossless: true,
    formats: ["csv", "tsv", "json", "jsonl", "xlsx", "parquet"],
  },
  dictionary: {
    title: "Store repeated values once",
    what: "Keeps a list of the distinct values in a column and replaces each cell with a small number that points to the list. Also called dictionary encoding.",
    example: "50,000 rows with 4 region names store 4 names and 50,000 tiny numbers.",
    tradeoff:
      "Nothing is lost. Columns where most values are different are skipped. pandas and Polars open Arrow columns stored this way as categories, and R as factors.",
    lossless: true,
    formats: TYPED,
  },
  delta: {
    title: "Store steps between values",
    what: "Writes the difference from one whole number, date or time to the next instead of the full value. Also called delta encoding.",
    example:
      "Readings taken every second become “start at 09:00:00, then +1 s, +1 s”. A regular time axis costs almost nothing.",
    tradeoff:
      "Nothing is lost. Each column is tested, and this is used only where it saves space. Sorting by the time column first makes it work best.",
    lossless: true,
    formats: ["parquet"],
  },
  runs: {
    title: "Store runs of true and false",
    what: "Writes a stretch of identical true or false values as one value and a count, instead of one bit each. Also called run-length encoding.",
    example: "A “returned” flag that is false for 990 rows in a row takes a few bytes.",
    tradeoff: "Nothing is lost. Each column is tested, and this is used only where it saves space.",
    lossless: true,
    formats: ["parquet"],
  },
  split: {
    title: "Regroup decimal bytes",
    what: "Similar decimals start with the same bytes. Placing all first bytes together, then all second bytes, gives the compressor longer repeats. Also called byte-stream split.",
    example: "Helps with prices, temperatures or coordinates that stay within a narrow range.",
    tradeoff:
      "Nothing is lost. Each column is tested, and this is used only where it saves space. Very old Parquet tools, and Spark before 3.2, can’t read it.",
    lossless: true,
    formats: ["parquet"],
  },
  prefix: {
    title: "Share text prefixes",
    what: "Writes how many characters each text shares with the one before it, then only the rest. Also called delta byte-array encoding.",
    example:
      "https://shop.example/item/1041 followed by …/item/1042 stores the shared 27 characters once.",
    tradeoff:
      "Nothing is lost. Each column is tested, and this is used only where it saves space. Works best on sorted IDs, paths and links.",
    lossless: true,
    formats: ["parquet"],
  },
  exactDecimals: {
    title: "Exact decimals",
    what: "Stores decimals as whole numbers with a fixed number of decimal places, the way databases store money. Also called the DECIMAL type.",
    example:
      "19.99, 5.25 and 120.5 become 1999, 525 and 12050 with 2 places. With steps between values, a price series that moves by cents packs very tightly.",
    tradeoff:
      "No value changes, and sums stay exact. Spark, DuckDB, Polars and R read it natively. pandas reads it as slow Python decimal objects, so Smallest size turns it on for every audience except Python. Columns that need more than 18 digits are left as they are. In Arrow files each exact decimal takes 16 bytes, twice a float, so there it buys exactness, not space, and Smallest size leaves it off.",
    lossless: true,
    formats: TYPED,
  },
  uuid: {
    title: "Compact IDs",
    what: "IDs such as 123e4567-e89b-12d3-a456-426614174000 take 36 characters as text. Stored as the UUID type, they take 16 bytes.",
    example: "A million order IDs go from 36 MB of text to 16 MB before compression.",
    tradeoff:
      "No ID changes, but capital letters are written in lowercase. Older tools show the 16 raw bytes instead of the text.",
    lossless: true,
    formats: ["parquet"],
  },
  alp: {
    title: "Adaptive decimal packing",
    what: "Turns decimals into whole numbers by finding the power of ten that fits them, then packs those whole numbers tightly. Also called ALP.",
    example: "Sensor readings like 21.37 and 21.41 are packed as 2137 and 2141 with very few bits.",
    tradeoff:
      "Nothing is lost, and it is often the smallest choice for decimals. It joined the Parquet standard in 2026, but most tools can’t read it yet: current releases of PyArrow, and so pandas, refuse the file. Check yours first.",
    lossless: true,
    formats: ["parquet"],
  },
  pageIndex: {
    title: "Page index",
    what: "Records the smallest and largest value of each page of a column, so tools can skip pages when they filter.",
    example: "A query for one day of a year-long time series reads only the pages for that day.",
    tradeoff:
      "Nothing is lost. It adds a few bytes per page. Columns that fit one page (about 1 MB) are skipped as a whole already, so they get none.",
    lossless: true,
    formats: ["parquet"],
  },
  compactJson: {
    title: "Remove JSON spacing",
    what: "Leaves out the line breaks and indentation that make JSON easy to read. Programs ignore them.",
    example:
      "Each value normally sits on its own indented line. Compact JSON puts them side by side.",
    tradeoff: "Nothing is lost, but the file is harder to read by eye.",
    lossless: true,
    formats: ["json"],
  },
  sort: {
    title: "Sort rows",
    what: "Puts similar rows next to each other, which gives the compressor longer repeats.",
    example: "Sorting by time puts a time series in order, so steps between values stay small.",
    tradeoff:
      "Every value is kept, but the original row order is not. Files over 20 MB are converted a chunk at a time, so they can’t be sorted.",
    lossless: false,
    effect: "Changes order",
    formats: ALL,
  },
  decimals: {
    title: "Decimal precision",
    what: "Decimals normally use 64 bits, which keeps about 15 digits. 32-bit uses half the space and keeps about 7 digits.",
    example: "364.69 is stored as 364.69000244. Sensor readings rarely need more than that.",
    tradeoff:
      "Values change slightly. Avoid it for money and exact totals. Many machine-learning models use 32-bit anyway.",
    lossless: false,
    effect: "Changes values",
    formats: TYPED,
  },
  places: {
    title: "Round decimals",
    what: "Cuts digits after the decimal point. Fewer digits take less text and repeat more often, so they compress better.",
    example: "With 2 places, 3.14159 becomes 3.14.",
    tradeoff: "The removed digits can’t be recovered from the new file. Keep your original.",
    lossless: false,
    effect: "Changes values",
    formats: ALL,
  },
  dropEmpty: {
    title: "Remove empty columns",
    what: "Leaves out columns that have no value in any row.",
    example: "An unused “notes” column still costs a separator or a field name in every row.",
    tradeoff: "The column’s name disappears too. Keep it if another system expects that column.",
    lossless: false,
    effect: "Removes columns",
    formats: ALL,
  },
} satisfies Record<string, Method>;

export type MethodId = keyof typeof METHODS;
export const METHOD_IDS = Object.keys(METHODS) as MethodId[];

export const GZIP_LEVELS = { fast: 1, standard: 6, maximum: 9 } as const;
export const ZSTD_LEVELS = { fast: 1, standard: 3, maximum: 19 } as const;

/** Per-column treatment. Shrinking includes the methods that change values; the others don't. */
export type ColumnMode = "shrink" | "lossless" | "keep";
export const COLUMN_MODES: Record<ColumnMode, { label: string; what: string }> = {
  shrink: { label: "Shrink", what: "Every method you chose, including rounding." },
  lossless: { label: "Lossless only", what: "Only methods that keep every value exactly." },
  keep: {
    label: "Leave as is",
    what: "Stored at its original type with no encoding or compression, so it reads fastest.",
  },
};

/** A Parquet encoding chosen for one column instead of the one the methods pick. */
export type EncodingChoice =
  "auto" | "plain" | "dictionary" | "delta" | "runs" | "split" | "prefix" | "alp";
export const ENCODING_LABELS: Record<EncodingChoice, string> = {
  auto: "Automatic",
  plain: "Plain",
  dictionary: "Repeated values once",
  delta: "Steps between values",
  runs: "Runs of true and false",
  split: "Regrouped bytes",
  prefix: "Shared prefixes",
  alp: "Adaptive decimal packing",
};

export interface ColumnChoice {
  mode: ColumnMode;
  encoding: EncodingChoice;
  /** Reads a whole-number column as Unix time in this unit. */
  unixTime: "" | Exclude<TimeUnit, "date">;
}
export const DEFAULT_COLUMN: ColumnChoice = { mode: "shrink", encoding: "auto", unixTime: "" };

/** Who will open the file. Each changes only what keeps every value: spellings, types and units. */
export type Audience = "any" | "python" | "r" | "spark" | "duckdb" | "excel";

/** How text formats spell values that have no single standard form. */
export interface TextStyle {
  null: string;
  true: string;
  false: string;
  nan: string;
  infinity: string;
  time: TimeStyle;
  /** A byte order mark, which Excel needs to read UTF-8 text correctly. */
  bom: boolean;
}

const PLAIN_TEXT: TextStyle = {
  null: "",
  true: "true",
  false: "false",
  nan: "NaN",
  infinity: "Inf",
  time: { separator: "T", zone: true },
  bom: false,
};

export interface AudienceInfo {
  label: string;
  what: string;
  text: TextStyle;
  /** Their finest timestamp unit. Finer times are noted, never rounded. */
  finestTime: TimeUnit;
  /** Lossless choices that suit them, applied when they are picked. */
  preset: Partial<ShrinkOptions>;
}

export const AUDIENCES: Record<Audience, AudienceInfo> = {
  any: {
    label: "Any tool",
    what: "Standard spellings that most tools read. Source spellings such as NA or TRUE are kept.",
    text: PLAIN_TEXT,
    finestTime: "ns",
    preset: { exactDecimals: false, uuid: false },
  },
  python: {
    label: "Python: pandas, NumPy, scikit-learn",
    what: "True and False in text, decimals as floats rather than slow decimal objects, and notes where pandas changes a type.",
    text: { ...PLAIN_TEXT, true: "True", false: "False", infinity: "inf" },
    finestTime: "ns",
    preset: { exactDecimals: false, uuid: false },
  },
  r: {
    label: "R: arrow, readr, data.table",
    what: "NA and TRUE/FALSE in text, so R tells empty text from missing values, exact decimals, and notes where R changes a type.",
    text: { ...PLAIN_TEXT, null: "NA", true: "TRUE", false: "FALSE" },
    finestTime: "ns",
    preset: { exactDecimals: true, uuid: false },
  },
  spark: {
    label: "Spark, Databricks, Trino",
    what: "Timestamps in microseconds, exact decimals, and warnings for column names Spark can’t tell apart.",
    text: PLAIN_TEXT,
    finestTime: "us",
    preset: { exactDecimals: true, uuid: false, alp: false },
  },
  duckdb: {
    label: "DuckDB, Polars, Rust",
    what: "Every type these tools read natively: nanosecond times, exact decimals and compact IDs.",
    text: PLAIN_TEXT,
    finestTime: "ns",
    preset: { exactDecimals: true, uuid: true },
  },
  excel: {
    label: "Excel, Power BI, Tableau",
    what: "Text Excel opens correctly: a UTF-8 marker, TRUE/FALSE, and dates as 2026-12-01 09:30:00.",
    text: {
      ...PLAIN_TEXT,
      true: "TRUE",
      false: "FALSE",
      time: { separator: " ", zone: false },
      bom: true,
    },
    finestTime: "ms",
    preset: { exactDecimals: false, uuid: false },
  },
};

/** Every choice that affects the size of the output. */
export interface ShrinkOptions {
  codec: "snappy" | "gzip" | "zstd";
  effort: keyof typeof GZIP_LEVELS;
  /** The smallest width allowed. Columns with larger values use the next width that fits. */
  integers: 64 | 32 | 16 | 8;
  timePrecision: boolean;
  decimals: 64 | 32;
  places: number | null;
  dictionary: boolean;
  delta: boolean;
  runs: boolean;
  split: boolean;
  prefix: boolean;
  exactDecimals: boolean;
  uuid: boolean;
  alp: boolean;
  pageIndex: boolean;
  compactJson: boolean;
  dropEmpty: boolean;
  sortBy: string;
  /** Choices for single columns, by name. Columns not listed use DEFAULT_COLUMN. */
  columns: Record<string, Partial<ColumnChoice>>;
}

export interface ConvertOptions extends ShrinkOptions {
  compression: boolean;
  strict: boolean;
  escapeFormulas: boolean;
  audience: Audience;
}

export const columnChoice = (options: Pick<ShrinkOptions, "columns">, column: string) => ({
  ...DEFAULT_COLUMN,
  ...own(options.columns, column),
});

type Preset = Pick<
  ShrinkOptions,
  | "codec"
  | "effort"
  | "integers"
  | "timePrecision"
  | "dictionary"
  | "delta"
  | "runs"
  | "split"
  | "prefix"
  | "pageIndex"
>;
export type Goal = "speed" | "balanced" | "size" | "archive";

const SMALLEST: Preset = {
  codec: "zstd",
  effort: "maximum",
  integers: 8,
  timePrecision: true,
  dictionary: true,
  delta: true,
  runs: true,
  split: true,
  prefix: true,
  pageIndex: false,
};
const BALANCED: Preset = {
  codec: "zstd",
  effort: "standard",
  integers: 64,
  timePrecision: false,
  dictionary: true,
  delta: true,
  runs: true,
  split: false,
  prefix: false,
  pageIndex: true,
};

/** Goals only set lossless methods. Rounding and removing columns are always a separate choice. */
export const GOALS: Record<Goal, { label: string; what: string; preset: Preset }> = {
  speed: {
    label: "Speed",
    what: "Finishes fastest, with light compression and no per-column tests.",
    preset: { ...BALANCED, effort: "fast", delta: false, runs: false, pageIndex: false },
  },
  balanced: {
    label: "Balanced",
    what: "A good size without a long wait. Whole numbers and times keep their full width.",
    preset: BALANCED,
  },
  size: {
    label: "Smallest size",
    what: "Turns on every widely readable lossless method, including exact decimals except for Python, and gives numbers and times the smallest type that fits.",
    preset: SMALLEST,
  },
  archive: {
    label: "Archive",
    what: "Strongest compression, but numbers and times keep full width to leave room for larger values.",
    preset: { ...SMALLEST, integers: 64, timePrecision: false, pageIndex: true },
  },
};

export const DEFAULT_OPTIONS: ConvertOptions = {
  ...BALANCED,
  decimals: 64,
  places: null,
  exactDecimals: false,
  uuid: false,
  alp: false,
  compactJson: true,
  dropEmpty: false,
  sortBy: "",
  columns: {},
  compression: true,
  strict: false,
  escapeFormulas: true,
  audience: "any",
};

/**
 * The options a goal sets for this audience and format. Smallest size stores decimals exactly,
 * which packs them far tighter in Parquet, except for pandas (slow decimal objects) and Arrow
 * (16 bytes a value). Other goals keep the audience's own choice.
 */
export function goalOptions(
  goal: Goal,
  audience: Audience,
  format: Format,
): Preset & Pick<ShrinkOptions, "exactDecimals"> {
  const exactDecimals =
    goal === "size"
      ? audience !== "python" && format !== "feather"
      : (AUDIENCES[audience].preset.exactDecimals ?? false);
  return { ...GOALS[goal].preset, exactDecimals };
}

/** The goal whose preset matches the current options, or undefined once they are customised. */
export function goalOf(options: ShrinkOptions): Goal | undefined {
  return (Object.keys(GOALS) as Goal[]).find((goal) =>
    Object.entries(GOALS[goal].preset).every(
      ([key, value]) => options[key as keyof Preset] === value,
    ),
  );
}

/** Whether a method has any effect for this format and these settings. */
export function isAvailable(id: MethodId, format: Format, options: ConvertOptions): boolean {
  const method: Method = METHODS[id];
  if (!method.formats.includes(format)) return false;
  if (id === "codec") return options.compression;
  if (id !== "effort" || format === "xlsx") return true;
  return options.compression && (format !== "parquet" || options.codec !== "snappy");
}

/** Why a result is larger than its source, or undefined when it is not. */
export function growthReason(result: Result): string | undefined {
  if (result.blob.size < result.sourceBytes) return undefined;
  if (result.name.endsWith(".feather"))
    return "Arrow files are built to load fast and aren’t compressed here. Choose Parquet for a smaller file.";
  if (result.sourceBytes < 10 * 1024)
    return "Every format adds some information of its own, so very small files can grow. Larger files shrink.";
  if (result.sourceName.toLowerCase().endsWith(".gz"))
    return "Your original was already compressed. Try the Smallest size goal, or save as Parquet.";
  if (result.name.endsWith(".parquet"))
    return "Your original packs its data more tightly than these settings. Try the Balanced or Smallest size goal.";
  return "This format stores the data less tightly than your original. Try the Smallest size goal, or save as Parquet.";
}
