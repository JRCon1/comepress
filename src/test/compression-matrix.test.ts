// @vitest-environment node
// Compression across the board: every dataset × format × goal must keep every value (or report
// the change), compress where compression is on, and rank the goals as their names promise.
import { readFileSync, readdirSync } from "node:fs";
import { parquetMetadata } from "hyparquet";
import { parquetWriteBuffer } from "hyparquet-writer";
import { describe, expect, it } from "vitest";

import {
  convert,
  formats,
  readFile,
  type Cell,
  type Dataset,
  type Format,
  type Result,
  type Row,
} from "@/lib/conversion";
import { fidelityFor } from "@/lib/fidelity";
import {
  DEFAULT_OPTIONS,
  METHODS,
  goalOptions,
  growthReason,
  type ConvertOptions,
  type Goal,
  type MethodId,
} from "@/lib/methods";
import { sample } from "@/lib/sample";
import { parseTime } from "@/lib/time";

import { DATASETS, fromCsv } from "./datasets";

const tiny = fromCsv("tiny", "a,b\n1,x\n2,y\n3,z\n");
const GOAL_NAMES: Goal[] = ["speed", "balanced", "size", "archive"];
const options = (extra: Partial<ConvertOptions>): ConvertOptions => ({
  ...DEFAULT_OPTIONS,
  ...extra,
});
const bytesOf = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());
const fileOf = (bytes: Uint8Array | string, name: string) =>
  new File([typeof bytes === "string" ? bytes : new Uint8Array(bytes)], name);
const reopen = async (result: Result) => readFile(fileOf(await bytesOf(result.blob), result.name));

// Times are compared as moments: a typed file stores the moment, not how its text was written.
function same(a: Cell | undefined, b: Cell | undefined) {
  if (Object.is(a ?? null, b ?? null)) return true;
  if (typeof a !== "string" || typeof b !== "string") return false;
  const [x, y] = [parseTime(a), parseTime(b)];
  return !!x && !!y && x.ns === y.ns && x.zoned === y.zoned;
}

/** Cells that changed without the fidelity report saying so. */
function silentChanges(before: Row[], after: Row[], columns: string[], result?: Result) {
  const reported = new Set(
    (result?.fidelity ?? [])
      .filter((f) => f.affected > 0 || f.target === "removed")
      .map((f) => f.column),
  );
  const found: string[] = [];
  // Excel can't keep empty rows at the end; the report announces exactly how many.
  const announced = (result?.fidelity ?? []).find((f) =>
    /empty rows? at the end/.test(f.note ?? ""),
  );
  const dropped = before.length - after.length;
  if (dropped && !(announced && announced.affected === dropped))
    found.push(`${before.length} rows became ${after.length}`);
  for (const column of columns) {
    if (reported.has(column)) continue;
    const i = before.findIndex((row, n) => !same(row[column], after[n]?.[column]));
    if (i >= 0)
      found.push(
        `${column}[${i}]: ${JSON.stringify(before[i]?.[column])} → ${JSON.stringify(after[i]?.[column])}`,
      );
  }
  return found;
}

describe.each(DATASETS.map((d) => [d.name, d] as const))("%s", (_, data) => {
  it("reads back the same values from every format it is saved in", async () => {
    const sources = await Promise.all(
      formats.map(async (format) => convert(data, format, options({ compression: false }))),
    );
    const generic = parquetWriteBuffer({
      columnData: data.columns.map((name) => ({
        name,
        data: data.rows.map((r) => r[name] ?? null),
      })),
    });
    for (const [bytes, name] of [
      ...(await Promise.all(sources.map(async (s) => [await bytesOf(s.blob), s.name] as const))),
      [new Uint8Array(generic), "generic.parquet"] as const,
    ]) {
      const result = sources.find((s) => s.name === name);
      const back = await readFile(fileOf(bytes, name));
      expect(silentChanges(data.rows, back.rows, data.columns, result), name).toEqual([]);
    }
  });

  it.each(formats)("compresses %s under every goal, losing nothing unreported", async (format) => {
    const sizes = {} as Record<Goal, number>;
    for (const goal of GOAL_NAMES) {
      const result = await convert(data, format, options(goalOptions(goal, "any", format)));
      sizes[goal] = result.blob.size;
      expect(
        silentChanges(data.rows, (await reopen(result)).rows, data.columns, result),
        goal,
      ).toEqual([]);
    }
    // Small differences come from page indexes and headers; the order must still hold.
    const atMost = (a: number, b: number) => a <= b * 1.01 + 16;
    expect(
      atMost(sizes.size, sizes.balanced),
      `smallest ${sizes.size} vs balanced ${sizes.balanced}`,
    ).toBe(true);
    expect(
      atMost(sizes.size, sizes.archive),
      `smallest ${sizes.size} vs archive ${sizes.archive}`,
    ).toBe(true);
    expect(
      atMost(sizes.archive, sizes.balanced),
      `archive ${sizes.archive} vs balanced ${sizes.balanced}`,
    ).toBe(true);
    if (format !== "feather" && format !== "xlsx") {
      const plain = (await convert(data, format, options({ compression: false }))).blob.size;
      expect(sizes.balanced).toBeLessThan(plain);
    }
    // Every compressing format beats the plain CSV it came from, except Arrow, which isn't
    // compressed, and Excel, whose cell markup outweighs what Deflate saves on some data.
    if (format !== "feather" && format !== "xlsx")
      expect(sizes.size).toBeLessThan(data.bytes * 0.7);
  });

  it("never grows with a method that promises to apply only where it saves space", async () => {
    const promised = (Object.keys(METHODS) as MethodId[]).filter((id) =>
      /only where it saves space/.test(METHODS[id].tradeoff),
    );
    expect(promised.length).toBeGreaterThan(2);
    for (const id of promised) {
      const on = await convert(data, "parquet", options({ [id]: true }));
      const off = await convert(data, "parquet", options({ [id]: false }));
      expect(on.blob.size, id).toBeLessThanOrEqual(off.blob.size + 32);
    }
  });
});

describe("effort and codecs", () => {
  const flags = DATASETS.find((d) => d.name === "flags.csv") as Dataset;

  it.each(["xlsx", "csv", "parquet"] as Format[])(
    "maximum effort is never larger than standard for %s",
    async (format) => {
      for (const data of DATASETS) {
        const standard = await convert(
          data,
          format,
          options({ codec: "gzip", effort: "standard" }),
        );
        const maximum = await convert(data, format, options({ codec: "gzip", effort: "maximum" }));
        expect(maximum.blob.size, data.name).toBeLessThanOrEqual(standard.blob.size);
      }
    },
  );

  it("maximum Zstandard effort is never larger than standard for parquet", async () => {
    for (const data of DATASETS) {
      const standard = await convert(
        data,
        "parquet",
        options({ codec: "zstd", effort: "standard" }),
      );
      const maximum = await convert(data, "parquet", options({ codec: "zstd", effort: "maximum" }));
      expect(maximum.blob.size, data.name).toBeLessThanOrEqual(standard.blob.size);
    }
  });

  it.each(["fast", "standard", "maximum"] as const)(
    "Zstandard at %s effort keeps every value and names its level",
    async (effort) => {
      for (const data of DATASETS) {
        const zstd = await convert(data, "parquet", options({ codec: "zstd", effort }));
        const snappy = await convert(data, "parquet", options({ codec: "snappy", effort }));
        expect(zstd.codec, data.name).toMatch(/^Zstandard, levels? (1|3|19|3 and 19)\b/);
        const meta = parquetMetadata((await bytesOf(zstd.blob)).buffer);
        const codecs = new Set(
          meta.row_groups.flatMap((g) => g.columns.map((c) => c.meta_data?.codec)),
        );
        expect(
          [...codecs].every((c) => c === "ZSTD" || c === "UNCOMPRESSED"),
          data.name,
        ).toBe(true);
        expect((await reopen(zstd)).rows, data.name).toEqual((await reopen(snappy)).rows);
      }
    },
  );

  it("names the Deflate level that won", async () => {
    // On very repetitive data, level 9 comes out larger than 6.
    const result = await convert(flags, "xlsx", options({ effort: "maximum" }));
    expect(result.codec).toBe("Excel’s built-in Deflate, level 6");
    expect((await convert(sample, "xlsx", options({ effort: "maximum" }))).codec).toBe(
      "Excel’s built-in Deflate, level 9",
    );
  });

  it("stores a column uncompressed when compression would only add bytes", async () => {
    const balanced = await convert(
      tiny,
      "parquet",
      options(goalOptions("balanced", "any", "parquet")),
    );
    const smallest = await convert(tiny, "parquet", options(goalOptions("size", "any", "parquet")));
    expect(smallest.blob.size).toBeLessThanOrEqual(balanced.blob.size);
    expect((await reopen(smallest)).rows).toEqual(tiny.rows);
  });
});

describe("Excel rows", () => {
  const rows = (cells: (number | null)[]) => cells.map((a) => ({ a, b: a === null ? null : "x" }));
  const dataset = (cells: (number | null)[]): Dataset => ({
    name: "rows.csv",
    bytes: 1,
    format: "csv",
    columns: ["a", "b"],
    rows: rows(cells),
  });

  it("keeps empty rows in place, so later rows never shift", async () => {
    const data = dataset([1, null, null, 4, null, 6]);
    const result = await convert(data, "xlsx", DEFAULT_OPTIONS);
    expect((await reopen(result)).rows).toEqual(data.rows);
    expect(result.fidelity.every((f) => f.affected === 0)).toBe(true);
  });

  it("reports empty rows at the end, which Excel can't keep, and strict mode stops", async () => {
    const data = dataset([1, 2, null, null]);
    const plan = fidelityFor(data, "xlsx");
    expect(plan[0]).toMatchObject({ affected: 2 });
    expect(plan[0]?.note).toMatch(/2 empty rows at the end/);
    expect((await reopen(await convert(data, "xlsx", DEFAULT_OPTIONS))).rows).toHaveLength(2);
    await expect(convert(data, "xlsx", options({ strict: true }))).rejects.toThrow();
  });

  it("ignores formatted but empty rows below the data in other workbooks", async () => {
    const { Workbook } = await import("exceljs");
    const book = new Workbook();
    const sheet = book.addWorksheet("S");
    sheet.addRow(["a"]);
    sheet.addRow([1]);
    sheet.addRow([null]);
    sheet.addRow([3]);
    for (let n = 5; n < 40; n++) sheet.getRow(n).height = 20;
    const data = await readFile(fileOf(new Uint8Array(await book.xlsx.writeBuffer()), "s.xlsx"));
    expect(data.rows).toEqual([{ a: 1 }, { a: null }, { a: 3 }]);
  });
});

describe("files from other tools", () => {
  // Written by PyArrow with its own compression inside.
  it.each(readdirSync("src/test/fixtures").filter((f) => f.endsWith(".parquet")))(
    "%s gets smaller with the Balanced and Smallest goals",
    async (name) => {
      const bytes = new Uint8Array(readFileSync(`src/test/fixtures/${name}`));
      const data = await readFile(fileOf(bytes, name));
      for (const goal of ["balanced", "size"] as const) {
        const result = await convert(data, "parquet", options(goalOptions(goal, "any", "parquet")));
        expect(result.blob.size, goal).toBeLessThan(bytes.length);
        expect((await reopen(result)).rows).toEqual(data.rows);
      }
    },
  );

  it("explains a Parquet file that came out larger without suggesting Parquet", () => {
    const larger = {
      blob: new Blob([new Uint8Array(20_000)]),
      name: "a.parquet",
      sourceBytes: 15_000,
      sourceName: "a.parquet",
    };
    expect(growthReason(larger as Result)).toMatch(/packs its data more tightly/);
  });
});

describe("exact decimals in Arrow", () => {
  it("says they take more space there", () => {
    const prices = DATASETS.find((d) => d.name === "prices.csv") as Dataset;
    const plan = fidelityFor(prices, "feather", options({ exactDecimals: true }));
    expect(plan.find((f) => f.column === "price")?.note).toMatch(/16 bytes each/);
    expect(METHODS.exactDecimals.tradeoff).toMatch(/16 bytes, twice a float/);
  });
});

describe("Smallest size and exact decimals", () => {
  it("uses them except for Python and Arrow, and leaves other goals to the audience", () => {
    expect(goalOptions("size", "any", "parquet").exactDecimals).toBe(true);
    expect(goalOptions("size", "r", "parquet").exactDecimals).toBe(true);
    expect(goalOptions("size", "excel", "parquet").exactDecimals).toBe(true);
    expect(goalOptions("size", "python", "parquet").exactDecimals).toBe(false);
    expect(goalOptions("size", "any", "feather").exactDecimals).toBe(false);
    expect(goalOptions("balanced", "any", "parquet").exactDecimals).toBe(false);
    expect(goalOptions("balanced", "r", "parquet").exactDecimals).toBe(true);
  });

  it("makes decimal-heavy Parquet smaller without changing a value", async () => {
    const prices = DATASETS.find((d) => d.name === "prices.csv") as Dataset;
    const exact = await convert(prices, "parquet", options(goalOptions("size", "any", "parquet")));
    const floats = await convert(
      prices,
      "parquet",
      options(goalOptions("size", "python", "parquet")),
    );
    expect(exact.blob.size).toBeLessThan(floats.blob.size);
    expect(exact.fidelity?.find((f) => f.column === "price")?.target).toBe("decimal");
    expect(floats.fidelity?.find((f) => f.column === "price")?.target).toBe("float64");
    expect(silentChanges(prices.rows, (await reopen(exact)).rows, prices.columns, exact)).toEqual(
      [],
    );
  });
});
