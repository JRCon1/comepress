// @vitest-environment node
// Reading in chunks must give exactly what reading a whole file gives: the same columns, types,
// values, spellings and totals, and the same errors, wherever the chunks happen to break.
import { gzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { convertChunked } from "@/lib/chunked";
import {
  convert,
  formats,
  readFile,
  type Dataset,
  type Format,
  type Result,
} from "@/lib/conversion";
import { AUDIENCES, DEFAULT_OPTIONS, goalOptions, type ConvertOptions } from "@/lib/methods";
import { fixedPoint, fixedPointOfText, isExact } from "@/lib/numbers";
import { scanFile } from "@/lib/scan";
import { collectStats, type DatasetStats } from "@/lib/stats";
import { MemorySink } from "@/lib/writers";
import { datasetTexts } from "./datasets";

const CSV: Record<string, string> = {
  basic: "a,b,c\n1,x,true\n2,y,false\n",
  quotedNewlines: 'id,note\n1,"line one\nline two"\n2,"say ""hi"""\n3,plain\n',
  crlf: "a,b\r\n1,2\r\n3,4\r\n",
  noFinalBreak: "a,b\n1,2\n3,4",
  decimalComma: "name;price\nx;1,5\ny;2,25\n",
  semicolon: "name;price\nx;1.5\ny;2\n",
  pipe: "a|b\n1|2\n3|4\n",
  tabs: "a\tb\n1\t2\n",
  nullWords: "a,b,c\nNA,1,x\n2,NA,y\n3,4,NA\n",
  nullOnly: "a,b\nNULL,1\nNULL,2\n",
  ambiguousNa: "code,n\nNA,1\nNA,2\n",
  twoNullWords: "a\nNULL\nNone\n1\n",
  booleans: "f,g\nTRUE,True\nFALSE,False\n,True\n",
  specials: "x\n1.5\nNaN\nInf\n-Inf\n2\n",
  twoNans: "x\nNaN\nnan\n",
  singleColumnBlanks: "a\n1\n\n2\n\n",
  blankLines: "a,b\n\n1,2\n\n3,4\n",
  leadingBlankLines: "\n\na,b\n1,2\n",
  trailingEmpty: "a,b\n1,2\n,\n,\n",
  trailingNullWords: "a,b\n1,x\nNA,\nNA,\n",
  times:
    "t,d,z\n2026-01-01T09:30:00,2026-01-01,2026-01-01T09:30:00.123Z\n2026-01-02T10:00:00,2026-01-02,2026-01-01T09:30:00+02:00\n",
  mixedZones: "t\n2026-01-01T09:30:00Z\n2026-01-01T09:30:00\n",
  timeAfterNumber: "t\n5\n2026-01-01\n",
  bigIntegers: "id\n12345678901234567890\n1\n",
  inexact: "p\n0.1\n0.30000000000000004\n12.50\n1e400\n",
  uuids: "id\n123e4567-e89b-12d3-a456-426614174000\n123E4567-E89B-12D3-A456-426614174001\n",
  formulas: "f\n=SUM(A1)\n-5\n+x\n@me\n",
  lateText: `code\n${Array.from({ length: 300 }, (_, i) => i).join("\n")}\nA12\n`,
  lateFloat: `n\n${Array.from({ length: 300 }, (_, i) => i).join("\n")}\n1.5\n`,
  byteOrderMark: "\uFEFFa,b\n1,2\n",
  unicode: "name,city\nZoë,Zürich\n李,北京\n😀,🎉\n",
  header: "a,b\n",
  wrongWidth: "a,b\n1,2\n3\n",
  unclosedQuote: 'a,b\n1,"open\n2,3\n',
  noColumns: "\n\n",
  repeatedName: "a,a\n1,2\n",
  unnamed: "a,\n1,2\n",
};

/** Totals with sets as lists, so that their order is compared too. */
const comparable = (stats: DatasetStats | undefined) =>
  stats && {
    ...stats,
    columns: [...stats.columns].map(([column, s]) => ({
      column,
      ...s,
      distinct: s.distinct && [...s.distinct],
    })),
  };

async function attempt<T>(run: () => Promise<T>): Promise<T | string> {
  try {
    return await run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function expectSameAsWhole(bytes: Uint8Array | string, name: string, chunkBytes: number) {
  const file = new File([bytes as BlobPart], name);
  const whole = await attempt(() => readFile(file));
  const options = { chunkBytes, sampleChars: chunkBytes, previewRows: Infinity };
  const scanned = await attempt(() => scanFile(file, options));
  if (typeof whole === "string" || typeof scanned === "string") {
    expect(scanned, "error").toBe(whole);
    return;
  }
  const keys = ["columns", "rows", "delimiter", "decimalComma", "times", "format"] as const;
  for (const key of keys) expect(scanned.data[key], key).toEqual(whole[key]);
  expect(scanned.data.numbers ?? {}, "numbers").toEqual(whole.numbers ?? {});
  expect(scanned.data.spellings ?? {}, "spellings").toEqual(whole.spellings ?? {});

  const again: Dataset["rows"] = [];
  for await (const rows of scanned.rows({ chunkBytes })) again.push(...rows);
  expect(again, "rows read again").toEqual(whole.rows);

  // With only the first row kept, the totals stand for all of them.
  if (whole.rows.length > 1) {
    const partial = await scanFile(file, { ...options, previewRows: 1 });
    expect(partial.data.rows).toEqual(whole.rows.slice(0, 1));
    expect(comparable(partial.data.stats), "totals").toEqual(
      comparable(collectStats(whole.rows, whole.columns, whole)),
    );
  }
}

describe("reading CSV in chunks", () => {
  for (const [label, text] of Object.entries(CSV))
    it.each([3, 17, 4096])(`${label} in chunks of %i bytes`, async (chunkBytes) => {
      await expectSameAsWhole(text, `${label}.csv`, chunkBytes);
    });

  it("reads gzipped text as it expands", async () => {
    const bytes = gzipSync(new TextEncoder().encode(CSV["times"]!));
    await expectSameAsWhole(bytes, "times.csv.gz", 5);
  });

  it("reads UTF-16 text by its byte order mark", async () => {
    const text = CSV["unicode"]!;
    const bytes = new Uint8Array(2 + text.length * 2);
    bytes.set([0xff, 0xfe]);
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      bytes[2 + i * 2] = code & 0xff;
      bytes[3 + i * 2] = code >> 8;
    }
    await expectSameAsWhole(bytes, "utf16.csv", 7);
  });

  it("rejects text that isn't UTF-8 as a whole read does", async () => {
    await expectSameAsWhole(new Uint8Array([0x61, 0x0a, 0xff, 0xfe, 0x0a]), "bad.csv", 2);
  });

  it("tries another separator when a later row disagrees with the first megabyte", async () => {
    const text = `a;b\n${"1;2\n".repeat(30_000)}1;2;3\n`;
    await expectSameAsWhole(text, "late.csv", 4096);
  });
});

describe("converting in chunks", () => {
  const GOAL_NAMES = ["speed", "balanced", "size", "archive"] as const;
  const base = (extra: Partial<ConvertOptions> = {}): ConvertOptions => ({
    ...DEFAULT_OPTIONS,
    ...extra,
  });

  async function expectSameOutput(
    text: string,
    name: string,
    format: Format,
    options: ConvertOptions,
  ) {
    const file = new File([text], name);
    const whole = await attempt(async () => convert(await readFile(file), format, options));
    const chunked = await attempt(async () => {
      const scanned = await scanFile(file, { chunkBytes: 4096, previewRows: 10 });
      return convertChunked(scanned, format, options, new MemorySink(), { chunkBytes: 4096 });
    });
    if (typeof whole === "string" || typeof chunked === "string") {
      expect(chunked, "error").toBe(whole);
      return;
    }
    for (const key of [
      "name",
      "rows",
      "columns",
      "codec",
      "fidelity",
      "applied",
      "schema",
    ] as const)
      expect(chunked[key], key).toEqual(whole[key]);
    const bytes = async (r: Result) => new Uint8Array(await r.blob.arrayBuffer());
    // Excel files hold the time they were zipped, so only their values can match.
    if (format === "xlsx") {
      const values = async (r: Result) => (await readFile(new File([await bytes(r)], r.name))).rows;
      expect(await values(chunked)).toEqual(await values(whole));
    } else expect(await bytes(chunked)).toEqual(await bytes(whole));
  }

  for (const [label, text] of datasetTexts())
    it.each(formats)(
      `${label} as %s under every goal`,
      async (format) => {
        for (const goal of GOAL_NAMES)
          await expectSameOutput(
            text,
            `${label}.csv`,
            format,
            base(goalOptions(goal, "any", format)),
          );
      },
      60_000,
    );

  const [, sensor] = datasetTexts()[0]!;
  const variants: [string, Partial<ConvertOptions>][] = [
    ["rounded", { places: 1, decimals: 32 }],
    ["Unix times", { columns: { humidity: { unixTime: "s" } } }],
    ["for R", { ...AUDIENCES.r.preset, audience: "r" }],
    ["for Excel", { ...AUDIENCES.excel.preset, audience: "excel" }],
    ["for Python", { audience: "python" }],
    ["strict", { strict: true, places: 0 }],
    ["kept as is", { columns: { temp_c: { mode: "keep" } } }],
    ["sorted", { sortBy: "temp_c" }],
  ];
  for (const [label, extra] of variants)
    it.each(["parquet", "csv", "feather", "json"] as const)(
      `sensor ${label} as %s`,
      async (format) => {
        if (label === "sorted") {
          const file = new File([sensor], "sensor.csv");
          const scanned = await scanFile(file, { previewRows: 10 });
          await expect(
            convertChunked(scanned, format, base(extra), new MemorySink()),
          ).rejects.toThrow(/Sorting needs the whole file/);
          return;
        }
        await expectSameOutput(
          sensor,
          "sensor.csv",
          format,
          base({ ...goalOptions("size", "any", format), ...extra }),
        );
      },
    );

  it("drops empty columns as a whole read does", async () => {
    const text = `a,b,c\n${"1,,x\n".repeat(50)}`;
    await expectSameOutput(text, "e.csv", "parquet", base({ dropEmpty: true }));
  });

  it.each(["parquet", "feather", "csv"] as const)(
    "writes the same row groups for a file longer than one, as %s",
    async (format) => {
      const lines = Array.from(
        { length: 70_000 },
        (_, i) => `${i},${i % 7 === 0 ? "a" : "b"},${(i % 1000) / 10}`,
      );
      await expectSameOutput(
        `id,k,v\n${lines.join("\n")}\n`,
        "long.csv",
        format,
        base(goalOptions("size", "any", format)),
      );
    },
    120_000,
  );
});

describe("fast number paths", () => {
  // The slow forms these shortcuts must always agree with.
  const significand = (text: string) => {
    const [mantissa = "", exponent = "0"] = text.replace(/^[-+]/, "").toLowerCase().split("e");
    const [whole = "", fraction = ""] = mantissa.split(".");
    const trimmed = (whole + fraction).replace(/0+$/, "");
    const digits = trimmed.replace(/^0+/, "");
    return digits
      ? `${digits}e${Number(exponent) + whole.length - (trimmed.length - digits.length)}`
      : "0";
  };
  const texts = [
    "0",
    "-0",
    "0.0",
    "-0.50",
    "100",
    "100.0",
    "0.05",
    "12.50",
    "999999999999999",
    "0.1",
    "0.30000000000000004",
    "9007199254740993",
    "123456789012345.6",
    "1234567890.12345",
    "-98765.4321000",
    "0.000000000000001",
    "0.0000000000000001234",
  ];
  let seed = 11;
  const r = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let i = 0; i < 20_000; i++) {
    const digits = 1 + Math.floor(r() * 19);
    const all = Array.from({ length: digits }, () => Math.floor(r() * 10)).join("");
    const point = Math.floor(r() * (digits + 1));
    const whole = all.slice(0, point).replace(/^0+(?=\d)/, "") || "0";
    const fraction = all.slice(point);
    texts.push(`${r() < 0.3 ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`);
  }

  it("tells exact text from text a double rounds, as the full comparison does", () => {
    for (const text of texts) {
      const n = Number(text);
      expect(isExact(text, n), text).toBe(significand(text) === significand(String(n)));
    }
  });

  it("reads fixed-point digits from text as from the number", () => {
    for (const text of texts) {
      const n = Number(text);
      if (!isExact(text, n)) continue;
      expect(fixedPointOfText(text), text).toEqual(fixedPoint(n));
    }
  });
});
