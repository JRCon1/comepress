// @vitest-environment node
import { readFileSync } from "node:fs";
import {
  DateDay,
  Table,
  TimestampMillisecond,
  tableFromIPC,
  tableToIPC,
  vectorFromArray,
} from "apache-arrow";
import { Workbook } from "exceljs";
import { gzipSync } from "fflate";
import { parquetMetadata } from "hyparquet";
import { describe, expect, it } from "vitest";

import {
  MAX_BYTES,
  MAX_ROWS,
  convert,
  formats,
  parseText,
  readFile,
  type Cell,
  type Dataset,
  type Format,
  type Row,
} from "@/lib/conversion";
import { fidelityFor } from "@/lib/fidelity";
import { sample } from "@/lib/sample";
import {
  DEFAULT_OPTIONS,
  GOALS,
  METHODS,
  goalOf,
  growthReason,
  type ConvertOptions,
  type Goal,
} from "@/lib/methods";

function dataset(rows: Row[], name = "data.csv"): Dataset {
  return { name, rows, columns: Object.keys(rows[0] ?? {}), bytes: 1, format: "csv" };
}

function run(data: Dataset, format: Format, options: Partial<ConvertOptions> = {}) {
  return convert(data, format, { ...DEFAULT_OPTIONS, ...options });
}

async function bytesOf(blob: Blob) {
  return new Uint8Array(await blob.arrayBuffer());
}

function fileOf(content: Uint8Array, name: string): File {
  return new File([new Uint8Array(content)], name);
}

async function reopen(result: { blob: Blob; name: string }) {
  return readFile(fileOf(await bytesOf(result.blob), result.name));
}

describe("round trips", () => {
  it.each(formats)("preserves the sample data through %s", async (format) => {
    const reopened = await reopen(await run(sample, format));

    expect(reopened.columns).toEqual(sample.columns);
    expect(reopened.rows).toEqual(sample.rows);
    expect(reopened.format).toBe(format);
  });

  it.each(["parquet", "feather", "json", "jsonl", "xlsx"] as const)(
    "preserves nulls, booleans and negative decimals through %s",
    async (format) => {
      const rows: Row[] = [
        { a: 1, b: true, c: "x", d: -1.5 },
        { a: null, b: null, c: null, d: null },
        { a: -3, b: false, c: "y, z", d: 0.25 },
      ];
      const reopened = await reopen(await run(dataset(rows), format));

      // An empty row between filled ones keeps its place, even in Excel;
      // only empty rows at the very end are lost there (see compression-matrix).
      expect(reopened.rows).toEqual(rows);
    },
  );

  it("converts 100,000 rows to Arrow in a reasonable time", async () => {
    const rows = Array.from({ length: MAX_ROWS }, (_, i): Row => ({ id: i, label: `row ${i}` }));
    const result = await run(dataset(rows), "feather");

    expect(result.rows).toBe(MAX_ROWS);
  }, 20_000);
});

describe("reported types match the written file", () => {
  const data = dataset([
    { id: 1, price: 1.5 },
    { id: null, price: 2 },
  ]);

  it("writes integers to Parquet as INT64", async () => {
    expect(fidelityFor(data, "parquet").map((f) => f.target)).toEqual(["int64", "float64"]);
    const bytes = await bytesOf((await run(data, "parquet")).blob);
    const types = parquetMetadata(bytes.buffer).schema.slice(1);
    expect(types.map((s) => s.type)).toEqual(["INT64", "DOUBLE"]);
  });

  it("writes integers to Arrow as Int64", async () => {
    const table = tableFromIPC(await bytesOf((await run(data, "feather")).blob));
    expect(table.schema.fields.map((f) => String(f.type))).toEqual(["Int64", "Float64"]);
  });

  it("does not treat huge floats as int64", async () => {
    const huge = dataset([{ n: 1e300 }]);
    expect((await reopen(await run(huge, "parquet"))).rows).toEqual([{ n: 1e300 }]);
  });
});

describe("delimited text", () => {
  it("keeps original text when a column is not consistently numeric", () => {
    const { rows } = parseText("version,n\n1.10,1\n1.2a,2\n", "csv");
    expect(rows).toEqual([
      { version: "1.10", n: 1 },
      { version: "1.2a", n: 2 },
    ]);
  });

  it("keeps rows whose fields are all empty", () => {
    expect(parseText("a,b\n1,2\n,\n3,4\n", "csv").rows).toHaveLength(3);
  });

  it("rejects text that is not valid UTF-8 instead of garbling it", async () => {
    const latin1 = new Uint8Array([0x61, 0x0a, 0x63, 0x61, 0x66, 0xe9]);
    await expect(readFile(fileOf(latin1, "latin1.csv"))).rejects.toThrow(/UTF-8/);
  });

  it("reads UTF-16 files that declare their encoding", async () => {
    const text = "\uFEFFa\tb\ncafé\t1\n";
    const bytes = new Uint8Array(new Uint16Array([...text].map((c) => c.charCodeAt(0))).buffer);
    expect((await readFile(fileOf(bytes, "excel.tsv"))).rows).toEqual([{ a: "café", b: 1 }]);
  });
});

describe("JSON", () => {
  it("keeps integers beyond the safe range exact", () => {
    const { rows } = parseText('[{"id":12345678901234567890,"x":1e300}]', "json");
    expect(rows).toEqual([{ id: "12345678901234567890", x: 1e300 }]);
  });

  it("fills missing fields, including names inherited from Object", () => {
    const { rows } = parseText('{"a":1,"constructor":"x"}\n{"a":2}\n', "jsonl");
    expect(rows[1]).toEqual({ a: 2, constructor: null });
  });

  it("reports non-finite numbers, which JSON cannot store", async () => {
    const data = dataset([{ n: NaN }, { n: 1.5 }]);
    expect(fidelityFor(data, "json")[0]?.affected).toBe(1);
    await expect(run(data, "json", { strict: true })).rejects.toThrow(/Strict mode/);
  });
});

describe("dates", () => {
  const iso = "2026-12-01T00:00:00.000Z";

  it("reads Excel dates as dates with no time zone, which is how Excel stores them", async () => {
    const book = new Workbook();
    const sheet = book.addWorksheet("Data");
    sheet.addRow(["when", "calc"]);
    sheet.addRow([new Date(iso), { formula: "A2", result: new Date(iso) }]);
    const bytes = new Uint8Array(await book.xlsx.writeBuffer());

    const data = await readFile(fileOf(bytes, "dates.xlsx"));
    expect(data.rows).toEqual([{ when: "2026-12-01", calc: "2026-12-01" }]);
    expect(data.times?.["when"]).toEqual({ unit: "date", utc: false });
  });

  it("reads Arrow dates as dates and zoneless timestamps as clock times", async () => {
    const table = new Table({
      day: vectorFromArray([new Date(iso), null], new DateDay()),
      at: vectorFromArray([new Date(iso), null], new TimestampMillisecond()),
    });
    const data = await readFile(fileOf(tableToIPC(table, "file"), "dates.arrow"));

    expect(data.rows).toEqual([
      { day: "2026-12-01", at: "2026-12-01T00:00:00" },
      { day: null, at: null },
    ]);
    expect(data.format).toBe("feather");
  });
});

describe("Excel layout", () => {
  async function workbook(rows: Cell[][]) {
    const book = new Workbook();
    const sheet = book.addWorksheet("Data");
    rows.forEach((row) => sheet.addRow(row));
    return fileOf(new Uint8Array(await book.xlsx.writeBuffer()), "layout.xlsx");
  }

  it("ignores trailing blank header cells", async () => {
    const data = await readFile(await workbook([["a", ""], [1]]));
    expect(data.columns).toEqual(["a"]);
  });

  it("refuses to drop values that have no header", async () => {
    await expect(readFile(await workbook([["a"], [1, 2]]))).rejects.toThrow(/header/);
  });
});

describe("sorting", () => {
  it.each([
    [
      [3, -5, 1.5, 1.25, null],
      [-5, 1.25, 1.5, 3, null],
    ],
    [
      ["item 10", null, "item 2"],
      ["item 2", "item 10", null],
    ],
  ])("orders %j", async (input, expected) => {
    const result = await run(dataset(input.map((v) => ({ v }))), "jsonl", { sortBy: "v" });
    expect((await reopen(result)).rows.map((r) => r["v"])).toEqual(expected);
  });
});

describe("file names and archives", () => {
  it.each([
    ["sales.csv", "sales.parquet"],
    ["report.2024.csv", "report.2024.parquet"],
    ["report.2024.csv.gz", "report.2024.parquet"],
    ["my.archive.JSON.GZ", "my.archive.parquet"],
    ["noextension", "noextension.parquet"],
  ])("names the output of %s %s", async (input, output) => {
    expect((await run(dataset([{ a: 1 }], input), "parquet")).name).toBe(output);
  });

  it("reads gzip files whatever the case of the extension", async () => {
    const bytes = gzipSync(new TextEncoder().encode("a\n1\n"));
    expect((await readFile(fileOf(bytes, "DATA.CSV.GZ"))).rows).toEqual([{ a: 1 }]);
  });

  const gz = (text: string) => gzipSync(new TextEncoder().encode(text));

  it("rejects archives that expand beyond the limit", async () => {
    const bytes = gzipSync(new Uint8Array(MAX_BYTES + 1));
    await expect(readFile(fileOf(bytes, "bomb.csv.gz"))).rejects.toThrow(/20 MB/);
  });

  it("reads every member of a multi-part gzip file", async () => {
    const bytes = new Uint8Array([...gz("a\n1\n"), ...gz("2\n"), ...gz("")]);
    expect((await readFile(fileOf(bytes, "parts.csv.gz"))).rows).toEqual([{ a: 1 }, { a: 2 }]);
  });

  it("rejects a truncated gzip file", async () => {
    const bytes = gz("a\n" + Array.from({ length: 5000 }, (_, i) => i * 7).join("\n"));
    const half = bytes.slice(0, bytes.length / 2);
    await expect(readFile(fileOf(half, "cut.csv.gz"))).rejects.toThrow();
  });
});

it("states the real size of the sample file", async () => {
  const csv = await run(sample, "csv", { compression: false });
  expect(sample.bytes).toBe(csv.blob.size);
});

describe("integer bit size", () => {
  const data = dataset([
    { tiny: -128, small: 128, medium: 32768, large: 2147483648, maybe: null },
    { tiny: 127, small: -32768, medium: -2147483648, large: 1, maybe: 7 },
  ]);
  const targets = (integers: ConvertOptions["integers"]) =>
    fidelityFor(data, "feather", { ...DEFAULT_OPTIONS, integers }).map((f) => f.target);

  it("uses the chosen size, or the next one that holds every value", () => {
    expect(targets(8)).toEqual(["int8", "int16", "int32", "int64", "int8"]);
    expect(targets(32)).toEqual(["int32", "int32", "int32", "int64", "int32"]);
    expect(targets(64)).toEqual(Array(5).fill("int64"));
  });

  it.each(["parquet", "feather"] as const)("keeps every value in %s", async (format) => {
    const result = await run(data, format, { integers: 8, strict: true });
    expect((await reopen(result)).rows).toEqual(data.rows);
    expect(result.applied.find((m) => m.id === "integers")?.detail).toContain("tiny 64 → 8-bit");
  });

  it("makes an Arrow file smaller", async () => {
    const ages = dataset(Array.from({ length: 5000 }, (_, i): Row => ({ age: i % 100 })));
    const wide = await run(ages, "feather", { integers: 64 });
    const narrow = await run(ages, "feather", { integers: 8 });
    expect(wide.blob.size - narrow.blob.size).toBeGreaterThan(5000 * 6);
  });
});

describe("other methods", () => {
  const rows = Array.from({ length: 3000 }, (_, i): Row => ({
    id: 100000 + i,
    status: i % 2 ? "shipped" : "pending",
    reading: i % 7 ? 20 + Math.sin(i) : null,
    empty: null,
  }));
  const data = dataset(rows);

  it.each(Object.keys(GOALS) as Goal[])("goal %s never changes a value", async (goal) => {
    expect(goalOf(GOALS[goal].preset as ConvertOptions)).toBe(goal);
    for (const format of formats) {
      const result = await run(data, format, { ...GOALS[goal].preset, strict: true });
      expect((await reopen(result)).rows).toEqual(rows);
      for (const { id } of result.applied) expect(METHODS[id].lossless).toBe(true);
    }
  });

  it("orders Parquet goals by size", async () => {
    const sizeOf = async (goal: Goal) => (await run(data, "parquet", GOALS[goal].preset)).blob.size;
    expect(await sizeOf("size")).toBeLessThan(await sizeOf("balanced"));
    expect(await sizeOf("balanced")).toBeLessThan(await sizeOf("speed"));
  });

  it("reports 32-bit decimals as a change and strict mode blocks them", async () => {
    const result = await run(data, "parquet", { decimals: 32 });
    expect(result.fidelity[2]).toMatchObject({ target: "float32" });
    expect(result.fidelity[2]?.affected).toBeGreaterThan(0);
    expect((await reopen(result)).rows[1]?.["reading"]).toBe(
      Math.fround(Number(rows[1]?.["reading"])),
    );
    await expect(run(data, "parquet", { decimals: 32, strict: true })).rejects.toThrow(/Strict/);
  });

  it("never turns an out-of-range decimal into infinity or zero", () => {
    const extremes = dataset([{ big: 1e300, tiny: 1e-300 }]);
    const report = fidelityFor(extremes, "parquet", { ...DEFAULT_OPTIONS, decimals: 32 });
    expect(report.map((f) => f.target)).toEqual(["float64", "float64"]);
  });

  it("rounds decimals in text formats and leaves the open file alone", async () => {
    const result = await run(data, "csv", { places: 2 });
    expect((await reopen(result)).rows[1]?.["reading"]).toBe(20.84);
    expect(rows[1]?.["reading"]).toBe(20 + Math.sin(1));
  });

  it("removes empty columns only when asked, and never all of them", async () => {
    expect((await reopen(await run(data, "json", { dropEmpty: true }))).columns).toEqual([
      "id",
      "status",
      "reading",
    ]);
    const blank = dataset([{ a: null }]);
    expect((await run(blank, "parquet", { dropEmpty: true })).columns).toBe(1);
  });

  it("writes readable JSON when spacing is kept", async () => {
    const text = async (compactJson: boolean) =>
      (
        await run(dataset([{ a: 1, b: "x" }]), "json", { compactJson, compression: false })
      ).blob.text();
    expect(await text(false)).toBe(JSON.stringify([{ a: 1, b: "x" }], null, 2));
    expect(await text(true)).toBe('[{"a":1,"b":"x"}]');
  });

  it("explains why a small file grew", async () => {
    const result = await run({ ...dataset([{ a: 1 }]), bytes: 4 }, "parquet");
    expect(growthReason(result)).toMatch(/very small files/);
  });
});

describe("files from other tools", () => {
  // Written by PyArrow 19 with 600 rows: n is null on every third row, s repeats 50 texts.
  it.each([
    "lz4.feather",
    "zstd.feather",
    "gzip.parquet",
    "zstd.parquet",
    "brotli.parquet",
    "lz4.parquet",
  ])("reads the compressed file %s", async (name) => {
    const data = await readFile(fileOf(readFileSync(`src/test/fixtures/${name}`), name));
    expect(data.rows).toEqual(
      Array.from({ length: 600 }, (_, i) => ({ n: i % 3 ? i : null, s: `row ${i % 50}` })),
    );
  });

  it("reads semicolon-separated CSV with decimal commas and writes both back", async () => {
    const data = await readFile(fileOf(new TextEncoder().encode("a;b\nx;1,5\n"), "eu.csv"));
    expect(data.rows).toEqual([{ a: "x", b: 1.5 }]);
    expect(await (await run(data, "csv", { compression: false })).blob.text()).toBe("a;b\nx;1,5");
  });

  it("does not split a lone column whose values merely contain a separator", () => {
    expect(parseText("note;x\nhello\n", "csv").columns).toEqual(["note;x"]);
  });

  it("keeps blank rows of a single-column file, including the last", async () => {
    const data = { ...dataset([]), ...parseText("name\nAna\n\nBo\n\n", "csv") };
    expect(data.rows).toHaveLength(4);
    expect((await reopen(await run(data, "csv"))).rows).toEqual(data.rows);
  });

  it.each(formats)("keeps the order of columns named like numbers in %s", async (format) => {
    const data = { ...dataset([{ a: 1 }]), ...parseText("2024,2023,name\n1,2,x\n", "csv") };
    const result = await run(data, format, { compression: false });
    if (format === "json" || format === "jsonl")
      expect(await result.blob.text()).toContain('"2024":1,"2023":2');
    else expect((await reopen(result)).columns).toEqual(["2024", "2023", "name"]);
  });

  it.each(["parquet", "feather", "xlsx"] as const)(
    "stores dates as dates in %s",
    async (format) => {
      const table = new Table({
        at: vectorFromArray(
          [new Date("2026-01-05T10:20:30.123Z"), new Date("1999-12-31T23:59:59.999Z")],
          new TimestampMillisecond(),
        ),
      });
      const data = await readFile(fileOf(tableToIPC(table, "file"), "dates.arrow"));
      const reopened = await reopen(await run(data, format, { strict: true }));
      expect(reopened.rows).toEqual(data.rows);
      expect(Object.keys(reopened.times ?? {})).toEqual(["at"]);
    },
  );

  it("does not let strict mode block a plain CSV to CSV compression", async () => {
    const data = { ...dataset([{ a: 1 }]), ...parseText("a,b\n1.5,true\n", "csv") };
    await expect(run(data, "csv", { strict: true })).resolves.toBeDefined();
  });

  it.each([
    ["", "empty.csv", /empty/],
    ["nope", "fake.xlsx", /Excel file could not be read/],
    ['[{"a":1,}]', "bad.json", /not valid JSON/],
    ['{"a":1}\n{oops}\n', "bad.jsonl", /Line 2 is not valid JSON/],
    ["PAR1 broken", "bad.parquet", /Parquet file could not be read/],
  ])("explains why %j cannot be opened as %s", async (content, name, message) => {
    await expect(readFile(fileOf(new TextEncoder().encode(content), name))).rejects.toThrow(
      message,
    );
  });
});
