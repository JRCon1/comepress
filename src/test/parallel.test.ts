// @vitest-environment node
// Reading and converting a file in parts, as a pool of workers does, must give exactly what one
// read in order gives: the same columns, totals, rows and errors, and the same output file.
import { crc32 as zlibCrc32, gunzipSync } from "node:zlib";
import { parquetMetadata, parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";
import { describe, expect, it } from "vitest";
import { convertChunked } from "@/lib/chunked";
import { readFile, type Format, type Result } from "@/lib/conversion";
import { crc32, crc32Combine } from "@/lib/crc32";
import { DEFAULT_OPTIONS, goalOptions, type ConvertOptions } from "@/lib/methods";
import { localPool } from "@/lib/pool";
import { scanFile, unitRows, unitsOf, type ReadOptions, type ScannedFile } from "@/lib/scan";
import type { DatasetStats } from "@/lib/stats";
import { CHOICE_EVERY, MemorySink, ROW_GROUP } from "@/lib/writers";
import { rng } from "./datasets";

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

const lines = (count: number, row: (i: number) => string) =>
  Array.from({ length: count }, (_, i) => row(i)).join("\n");

const TEXTS: Record<string, string> = {
  plain: `id,name,price,when\n${lines(400, (i) => `${i},n${i % 13},${(i % 97) / 4},2026-01-${String((i % 28) + 1).padStart(2, "0")}`)}\n`,
  crlf: `a,b\r\n${lines(300, (i) => `${i},x${i % 5}`).replace(/\n/g, "\r\n")}\r\n`,
  noFinalBreak: `a,b\n${lines(300, (i) => `${i},${i * 2}`)}`,
  byteOrderMark: `\uFEFFa,b\n${lines(300, (i) => `${i},y`)}\n`,
  unicode: `name,city\n${lines(300, (i) => `ZoÃ« ${i},${["ZÃ¼rich", "åŒ—äº¬", "ðŸŽ‰ party"][i % 3]}`)}\n`,
  // Quoted line breaks: many parts start inside quotes, so the file is read again in order.
  quotedNewlines: `id,note\n${lines(200, (i) => `${i},"line one\nline ${i}\n"`)}\n`,
  // Quotes on one line only, so parts start at rows and positions come from Papa's own parse.
  quotedFields: `id,note\n${lines(300, (i) => `${i},"say ""hi"", ${i}"`)}\n`,
  blankLines: `a,b\n\n${lines(300, (i) => (i % 10 === 0 ? `\n${i},z` : `${i},z`))}\n\n`,
  singleColumn: `a\n${lines(300, (i) => (i % 7 === 0 ? "" : String(i)))}\n`,
  decimalComma: `name;price\n${lines(300, (i) => `x${i};${i},${i % 10}`)}\n`,
  lateDecimalComma: `name;price\n${lines(300, (i) => `x${i};${i}`)}\ny;1,5\n`,
  nullWords: `a,b\n${lines(300, (i) => (i % 9 ? `${i},NA` : `NA,${i}`))}\n`,
  trailingEmpty: `a,b\n${lines(300, (i) => `${i},q`)}\n${",\n".repeat(40)}`,
  lateText: `code\n${lines(400, (i) => String(i))}\nA12\n`,
  zones: `t\n${lines(300, (i) => `2026-01-01T09:${String(i % 60).padStart(2, "0")}:00${i === 250 ? "" : "Z"}`)}\n`,
  wrongWidth: `a,b\n${lines(300, (i) => `${i},q`)}\n1,2,3\n${lines(50, (i) => `${i},q`)}\n`,
  badQuote: `a,b\n${lines(300, (i) => `${i},q`)}\n1,"a"b\n${lines(50, (i) => `${i},q`)}\n`,
  unclosedQuote: `a,b\n${lines(300, (i) => `${i},q`)}\n1,"open\n${lines(50, (i) => `${i},q`)}\n`,
  lateSeparator: `a;b\n${lines(300, () => "1;2")}\n1;2;3\n`,
};

const parallel = (extra: ReadOptions = {}): ReadOptions => ({
  pool: localPool(4),
  partBytes: 256,
  ...extra,
});

async function allRows(scanned: ScannedFile) {
  const rows = [];
  for await (const batch of scanned.rows()) rows.push(...batch);
  return rows;
}

describe("reading in parts", () => {
  for (const [label, text] of Object.entries(TEXTS))
    it(`${label} reads as it does in order`, async () => {
      const file = new File([text], `${label}.csv`);
      const serial = await attempt(() => scanFile(file, { previewRows: 5 }));
      const parts = await attempt(() => scanFile(file, parallel({ previewRows: 5 })));
      if (typeof serial === "string" || typeof parts === "string") {
        expect(parts, "error").toBe(serial);
        return;
      }
      const { stats, ...data } = parts.data;
      const { stats: serialStats, ...serialData } = serial.data;
      expect(data).toEqual(serialData);
      expect(comparable(stats)).toEqual(comparable(serialStats));
      expect(await allRows(parts)).toEqual(await allRows(serial));
      // Quoted line breaks make parts start inside quotes; the file is then read in order.
      expect(!!parts.layout, "read in parts").toBe(label !== "quotedNewlines");
    });

  for (const label of ["plain", "crlf", "unicode", "blankLines", "singleColumn", "quotedFields"])
    it.each([1, 7, 100, 4096])(`${label} runs of %i rows start where they should`, async (size) => {
      const file = new File([TEXTS[label]!], `${label}.csv`);
      const scanned = await scanFile(file, parallel({ previewRows: 5 }));
      const layout = scanned.layout!;
      const rows = [];
      for (const unit of unitsOf(layout, scanned.data.stats!.rows, size, file.size)) {
        const run = [];
        for await (const batch of unitRows(file, layout, unit, { chunkBytes: 64 }))
          run.push(...batch);
        expect(run.length).toBe(unit.count);
        rows.push(...run);
      }
      expect(rows).toEqual(await allRows(scanned));
    });

  it("splits a file only where every part starts a row", async () => {
    const file = new File([TEXTS["plain"]!], "plain.csv");
    const scanned = await scanFile(file, parallel());
    const marks = scanned.layout!.marks;
    expect(marks.length).toBeGreaterThan(10);
    const text = TEXTS["plain"]!;
    for (const { row, byte } of marks) {
      expect(text[byte - 1], `row ${row}`).toBe("\n");
      expect(text.slice(byte).split("\n")[0]).toBe(text.split("\n")[row + 1]);
    }
  });
});

/** Compares large outputs by their first difference, so a failure shows where they part. */
function expectSameBytes(actual: Uint8Array, expected: Uint8Array) {
  let at = 0;
  while (at < actual.length && at < expected.length && actual[at] === expected[at]) at++;
  const around = (bytes: Uint8Array) =>
    new TextDecoder().decode(bytes.subarray(Math.max(0, at - 80), at + 80));
  if (at < actual.length || at < expected.length)
    expect({ at, actual: around(actual), length: actual.length }).toEqual({
      at,
      actual: around(expected),
      length: expected.length,
    });
}

describe("converting in parts", () => {
  const random = rng(7);
  const ROWS = 140_000;
  const long = `id,when,group,price,flag,note\n${lines(ROWS, (i) => {
    const price = (Math.round(random() * 100_000) / 100).toFixed(2);
    const note = i % 11 === 0 ? `"quoted, ${i}"` : i % 5 === 0 ? "" : `n${i % 300}`;
    return `${i},${1_767_000_000 + i * 7},${["a", "b", "c"][i % 3]},${price},${i % 4 === 0},${note}`;
  })}\n`;
  const file = new File([long], "long.csv");
  let serial: ScannedFile;
  let parts: ScannedFile;
  const scans = async () => {
    serial ??= await scanFile(file, { previewRows: 10 });
    parts ??= await scanFile(file, { pool: localPool(4), previewRows: 10, partBytes: 1 << 20 });
    expect(parts.layout).toBeDefined();
    return { serial, parts };
  };
  const bytes = async (r: Result) => new Uint8Array(await r.blob.arrayBuffer());

  async function expectSame(format: Format, options: ConvertOptions) {
    const { serial, parts } = await scans();
    const one = await convertChunked(serial, format, options, new MemorySink());
    const many = await convertChunked(parts, format, options, new MemorySink(), {
      pool: localPool(4),
    });
    for (const key of [
      "name",
      "rows",
      "columns",
      "codec",
      "fidelity",
      "applied",
      "schema",
    ] as const)
      expect(many[key], key).toEqual(one[key]);
    const [a, b] = [await bytes(one), await bytes(many)];
    if (one.name.endsWith(".gz")) {
      // Runs are compressed apart, so the bytes differ, but the text and the file's form don't.
      expect(gunzipSync(b)).toEqual(gunzipSync(a));
      expect([...b.subarray(0, 4)]).toEqual([0x1f, 0x8b, 8, 0]);
      const text = gunzipSync(b);
      // A single gzip member, whose length is that of the whole text.
      expect(new DataView(b.buffer, b.byteOffset).getUint32(b.length - 4, true)).toBe(text.length);
    } else if (format === "xlsx") {
      const values = async (r: Result) => (await readFile(new File([await bytes(r)], r.name))).rows;
      expect(await values(many)).toEqual(await values(one));
    } else expectSameBytes(b, a);
  }

  const options = (format: Format, goal: "speed" | "balanced" | "size", extra = {}) => ({
    ...DEFAULT_OPTIONS,
    ...goalOptions(goal, "any", format),
    ...extra,
  });

  for (const format of ["parquet", "csv", "tsv", "json", "jsonl", "feather"] as const)
    it.each(["speed", "balanced", "size"] as const)(
      `writes ${format} as one read in order does, for %s`,
      async (goal) => expectSame(format, options(format, goal)),
      300_000,
    );

  it.each(["parquet", "csv"] as const)(
    "rounds and writes Unix times as one read in order does, as %s",
    async (format) =>
      expectSame(
        format,
        options(format, "balanced", { places: 0, columns: { when: { unixTime: "s" } } }),
      ),
    300_000,
  );

  it("writes JSON uncompressed and pretty as one read in order does", async () => {
    await expectSame("json", options("json", "speed", { compression: false, compactJson: false }));
  }, 300_000);
});

describe("encodings chosen once for a block of row groups", () => {
  // Past the eighth row group, so later groups start from an earlier one's choices. The last
  // column is the same in every row until partway through a block, then random.
  const ROWS = (CHOICE_EVERY + 2) * ROW_GROUP + 1000;
  const turn = (CHOICE_EVERY + 2) * ROW_GROUP - 5000;
  const random = rng(11);
  const values = Array.from({ length: ROWS }, (_, i) => ({
    id: i,
    price: Math.round(random() * 10_000) / 100,
    group: ["a", "b", "c", "d"][i % 4]!,
    shift: i < turn ? 7 : Math.floor(random() * 1e9),
  }));
  const text = `id,price,group,shift\n${values
    .map((v) => `${v.id},${v.price.toFixed(2)},${v.group},${v.shift}`)
    .join("\n")}\n`;
  const file = new File([text], "blocks.csv");

  it.each(["balanced", "size"] as const)(
    "gives the same file in parts as in order, with every value, for %s",
    async (goal) => {
      const options = { ...DEFAULT_OPTIONS, ...goalOptions(goal, "any", "parquet") };
      const serial = await scanFile(file, { previewRows: 10 });
      const parts = await scanFile(file, { pool: localPool(4), partBytes: 1 << 20 });
      expect(parts.layout).toBeDefined();
      const one = await convertChunked(serial, "parquet", options, new MemorySink());
      const many = await convertChunked(parts, "parquet", options, new MemorySink(), {
        pool: localPool(4),
      });
      const bytes = new Uint8Array(await one.blob.arrayBuffer());
      expectSameBytes(new Uint8Array(await many.blob.arrayBuffer()), bytes);
      expect(parquetMetadata(bytes.buffer).row_groups.length).toBe(CHOICE_EVERY + 3);
      const rows = await parquetReadObjects({ file: bytes.buffer, compressors });
      expect(rows.length).toBe(ROWS);
      for (const [i, row] of rows.entries()) {
        const v = values[i]!;
        if (
          Number(row["id"]) !== v.id ||
          Number(row["shift"]) !== v.shift ||
          row["group"] !== v.group ||
          Math.abs(Number(row["price"]) - v.price) > 1e-9
        )
          expect({ i, row }).toEqual({ i, row: v });
      }
    },
    300_000,
  );
});

describe("checksums of pieces", () => {
  it("match zlib's, whole and combined", () => {
    const random = rng(3);
    for (const size of [0, 1, 7, 8, 9, 1000, 65_537]) {
      const bytes = Uint8Array.from({ length: size }, () => Math.floor(random() * 256));
      expect(crc32(bytes)).toBe(zlibCrc32(bytes));
      for (const cut of [0, Math.floor(size / 3), size]) {
        const [a, b] = [bytes.subarray(0, cut), bytes.subarray(cut)];
        expect(crc32Combine(crc32(a), crc32(b), b.length)).toBe(zlibCrc32(bytes));
        expect(crc32(b, crc32(a))).toBe(zlibCrc32(bytes));
      }
    }
  });
});
