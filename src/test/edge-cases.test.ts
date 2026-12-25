// @vitest-environment node
import {
  Float32,
  Float64,
  Int32,
  Table,
  tableFromIPC,
  tableToIPC,
  vectorFromArray,
} from "apache-arrow";
import { Workbook } from "exceljs";
import { parquetMetadata } from "hyparquet";
import { parquetWriteBuffer } from "hyparquet-writer";
import { describe, expect, it } from "vitest";

import {
  convert,
  formats,
  parseText,
  readFile,
  type Dataset,
  type Format,
  type Row,
} from "@/lib/conversion";
import { fidelityFor } from "@/lib/fidelity";
import { DEFAULT_OPTIONS, type ConvertOptions } from "@/lib/methods";

const fileOf = (content: Uint8Array | string, name: string) =>
  new File(
    [typeof content === "string" ? new TextEncoder().encode(content) : new Uint8Array(content)],
    name,
  );
const run = (data: Dataset, format: Format, options: Partial<ConvertOptions> = {}) =>
  convert(data, format, { ...DEFAULT_OPTIONS, ...options });
const reopen = async (result: { blob: Blob; name: string }) =>
  readFile(fileOf(new Uint8Array(await result.blob.arrayBuffer()), result.name));
const csv = (text: string, name = "in.csv") => readFile(fileOf(text, name));
const dataset = (columns: string[], rows: Row[], format: Format = "csv"): Dataset => ({
  name: `data.${format}`,
  bytes: 1,
  format,
  columns,
  rows,
});

describe("every format to every other format", () => {
  // Values that each format can hold exactly, chosen to stress quoting, encoding and types.
  const rows: Row[] = [
    { id: 1, name: "plain", score: 1.5, flag: true, code: "007", note: "a, b; c\td" },
    { id: -2, name: "Ünïcödé 名前 🎉", score: -0.25, flag: false, code: "08", note: 'say "hi"' },
    { id: 30000, name: "line\nbreak", score: 1e-7, flag: null, code: "x9", note: null },
    { id: null, name: "  spaced  ", score: 123456.789, flag: true, code: "0", note: "'quote" },
  ];
  const source = dataset(["id", "name", "score", "flag", "code", "note"], rows);
  const options = { compression: false, escapeFormulas: false, strict: true };

  for (const first of formats)
    it(`${first} → every format keeps every value`, async () => {
      const middle = await reopen(await run(source, first, options));
      expect(middle.rows).toEqual(rows);
      for (const second of formats) {
        const last = await reopen(await run(middle, second, { ...options, strict: false }));
        expect(last.columns, `${first} → ${second}`).toEqual(source.columns);
        expect(last.rows, `${first} → ${second}`).toEqual(rows);
      }
    }, 30_000);

  it.each(formats)("writes %s with and without compression", async (format) => {
    for (const compression of [true, false]) {
      const result = await run(source, format, { compression, escapeFormulas: false });
      expect((await reopen(result)).rows).toEqual(rows);
    }
  });
});

describe("numbers read from text", () => {
  it("keeps digits a double cannot hold as text", async () => {
    const data = await csv("pi,n\n3.14159265358979323846,1\n");
    expect(data.rows[0]).toEqual({ pi: "3.14159265358979323846", n: 1 });
    const text = await (await run(data, "csv", { compression: false })).blob.text();
    expect(text).toContain("3.14159265358979323846");
  });

  it("still reads ordinary decimals and exponents as numbers", () => {
    const { rows } = parseText("a,b,c,d\n1.50,1e5,0.30000000000000004,-1.25E-3\n", "csv");
    expect(rows[0]).toEqual({ a: 1.5, b: 100000, c: 0.30000000000000004, d: -0.00125 });
  });

  it("keeps the sign of -0", async () => {
    const data = await csv("n\n-0\n1\n");
    expect(await (await run(data, "csv", { compression: false })).blob.text()).toBe("n\n-0\n1");
    expect(Object.is((await reopen(await run(data, "json"))).rows[0]?.["n"], -0)).toBe(true);
  });

  it("keeps JSON numbers with too many digits as text", () => {
    const { rows } = parseText(
      '[{"a":12345678901234567890.0,"b":0.12345678901234567890123,"c":0.1}]',
      "json",
    );
    expect(rows[0]).toEqual({
      a: "12345678901234567890.0",
      b: "0.12345678901234567890123",
      c: 0.1,
    });
  });
});

describe("column names", () => {
  it("says which column has no name", async () => {
    await expect(csv(",a\n0,1\n")).rejects.toThrow("Column 1 has no name");
  });

  it("says which name is repeated", async () => {
    await expect(csv("a,b,a\n0,1,2\n")).rejects.toThrow("“a” is used more than once");
  });

  it.each(formats)("keeps a column named __proto__ through %s", async (format) => {
    const data = await csv("__proto__,b\n1,2\n");
    const back = await reopen(await run(data, format));
    expect(back.columns).toEqual(["__proto__", "b"]);
    // A literal { __proto__: 1 } would set the prototype instead of a field.
    expect(back.rows).toEqual([JSON.parse('{"__proto__":1,"b":2}')]);
  });
});

describe("Excel limits", () => {
  it("cuts text longer than a cell holds, and reports it", async () => {
    const data = dataset(["s"], [{ s: "x".repeat(40_000) }, { s: "short" }]);
    const result = await run(data, "xlsx");
    expect(result.fidelity[0]?.affected).toBe(1);
    expect(String((await reopen(result)).rows[0]?.["s"])).toHaveLength(32_767);
    await expect(run(data, "xlsx", { strict: true })).rejects.toThrow(/Strict/);
  });

  it("says when only the first sheet of a workbook was opened", async () => {
    const book = new Workbook();
    book.addWorksheet("Orders").addRows([["a"], [1]]);
    book.addWorksheet("Notes").addRows([["b"], [2]]);
    const data = await readFile(fileOf(new Uint8Array(await book.xlsx.writeBuffer()), "two.xlsx"));
    expect(data.notice).toBe(
      "Only the first sheet, “Orders”, was opened. This workbook has 2 sheets.",
    );
    expect(data.rows).toEqual([{ a: 1 }]);
  });
});

describe("number types declared by typed files", () => {
  it("keeps a whole-number DOUBLE Parquet column as DOUBLE", async () => {
    const bytes = parquetWriteBuffer({
      columnData: [{ name: "price", data: [1, 2, 3], type: "DOUBLE" }],
    });
    const data = await readFile(fileOf(new Uint8Array(bytes), "p.parquet"));
    const result = await run(data, "parquet");
    const types = parquetMetadata(await result.blob.arrayBuffer()).schema.slice(1);
    expect(types.map((s) => s.type)).toEqual(["DOUBLE"]);
    expect(result.fidelity[0]?.note).toBe("Values preserved");
  });

  it("keeps whole-number Arrow decimals as decimals and says when a width grows", async () => {
    const table = new Table({
      f64: vectorFromArray([1, 2], new Float64()),
      f32: vectorFromArray([1, 2.5], new Float32()),
      i32: vectorFromArray([1, 2], new Int32()),
    });
    const data = await readFile(fileOf(tableToIPC(table, "file"), "a.arrow"));
    const result = await run(data, "feather");
    const written = tableFromIPC(new Uint8Array(await result.blob.arrayBuffer()));
    expect(written.schema.fields.map((f) => String(f.type))).toEqual([
      "Float64",
      "Float64",
      "Int64",
    ]);
    expect(result.fidelity[1]?.note).toMatch(/original file used 32/);
    expect(result.fidelity[2]?.note).toMatch(/original file used 32/);
    expect(result.fidelity.every((f) => f.affected === 0)).toBe(true);
  });
});

describe("sorting", () => {
  const data = dataset(
    ["a", "e"],
    [
      { a: 2, e: null },
      { a: 1, e: null },
    ],
  );

  it("does not claim to sort by a column that was removed", async () => {
    const result = await run(data, "json", { dropEmpty: true, sortBy: "e" });
    expect(result.applied.map((m) => m.id)).not.toContain("sort");
    expect(JSON.parse(result.schema).rowOrder).toBe("preserved");
  });

  it("ignores a sort column that is not in the file", async () => {
    const result = await run(data, "json", { sortBy: "missing" });
    expect(result.applied.map((m) => m.id)).not.toContain("sort");
  });
});

describe("formula protection", () => {
  const data = dataset(
    ["s"],
    [
      { s: "=SUM(A1)" },
      { s: "+1" },
      { s: "-x" },
      { s: "@x" },
      { s: "\t=cmd" },
      { s: "\r=cmd" },
      { s: "ok" },
    ],
    "json",
  );

  it.each(["csv", "tsv"] as const)("escapes every risky start in %s", async (format) => {
    const back = await reopen(await run(data, format, { compression: false }));
    expect(back.rows.map((r) => String(r["s"]).startsWith("'"))).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      false,
    ]);
  });

  it("reports and can skip escaping", async () => {
    expect(fidelityFor(data, "csv")[0]?.affected).toBe(6);
    const back = await reopen(await run(data, "csv", { escapeFormulas: false }));
    expect(back.rows).toEqual(data.rows);
  });
});

describe("damaged input", () => {
  it("explains a .gz file that is not gzip", async () => {
    await expect(readFile(fileOf("a\n1\n", "x.csv.gz"))).rejects.toThrow(/not a valid gzip file/);
  });

  it.each([
    ["a,b\n1,2,3\n", "Row 2 has 3 fields; expected 2."],
    ["a,b\n1\n", "Row 2 has 1 field; expected 2."],
    ["[1,2]", "Row 1 must be an object."],
    ['{"a":1}', "JSON must contain an array of objects."],
    ["[]", "This file has no rows, so there is nothing to convert."],
    ['[{"a":{"b":1}}]', "Nested data in “a” is not supported in this browser version."],
  ])("explains %j", async (content, message) => {
    const name = content.startsWith("[") || content.startsWith("{") ? "x.json" : "x.csv";
    await expect(readFile(fileOf(content, name))).rejects.toThrow(message);
  });

  it("names the supported formats for an unknown file", async () => {
    await expect(readFile(fileOf("x", "data.xls"))).rejects.toThrow(/Supported inputs/);
  });

  it("refuses files over the row limit", async () => {
    const text = "n\n" + Array.from({ length: 100_001 }, (_, i) => i).join("\n");
    await expect(csv(text)).rejects.toThrow(/100,000 rows/);
  });
});

describe("header-only files", () => {
  it.each(formats)("converts a CSV with no rows to %s", async (format) => {
    const result = await run(await csv("a,b\n"), format);
    expect(result.rows).toBe(0);
    expect(result.columns).toBe(2);
  });
});
