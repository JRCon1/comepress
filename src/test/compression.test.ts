// @vitest-environment node
import {
  Decimal,
  Table,
  TimeMillisecond,
  TimestampMicrosecond,
  TimestampNanosecond,
  makeData,
  makeVector,
  tableFromIPC,
  tableToIPC,
  vectorFromArray,
} from "apache-arrow";
import { gzipSync } from "fflate";
import { parquetMetadata } from "hyparquet";
import { parquetWriteBuffer } from "hyparquet-writer";
import { describe, expect, it } from "vitest";

import { convert, formats, parseText, readFile, type Dataset, type Format } from "@/lib/conversion";
import { fidelityFor } from "@/lib/fidelity";
import { AUDIENCES, DEFAULT_OPTIONS, GOALS, type ConvertOptions } from "@/lib/methods";
import { sample } from "@/lib/sample";
import { formatTime, parseTime } from "@/lib/time";

const fileOf = (content: Uint8Array | string, name: string) =>
  new File(
    [typeof content === "string" ? new TextEncoder().encode(content) : new Uint8Array(content)],
    name,
  );
const run = (data: Dataset, format: Format, options: Partial<ConvertOptions> = {}) =>
  convert(data, format, { ...DEFAULT_OPTIONS, ...options });
const bytesOf = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());
const reopen = async (result: { blob: Blob; name: string }) =>
  readFile(fileOf(await bytesOf(result.blob), result.name));
const csv = (text: string) => ({
  ...parseText(text, "csv"),
  name: "in.csv",
  bytes: text.length,
  format: "csv" as const,
});
const text = async (data: Dataset, format: Format, options: Partial<ConvertOptions> = {}) =>
  (await run(data, format, { compression: false, ...options })).blob.text();
const parquetSchema = async (blob: Blob) =>
  parquetMetadata((await bytesOf(blob)).buffer).schema.slice(1);

describe("time parsing", () => {
  it.each([
    ["2026-12-01", "date", 0],
    ["2026-12-01T09:30:00", "s", 0],
    ["2026-12-01 09:30:00", "s", 0],
    ["2026-12-01T09:30:00.123Z", "ms", 0],
    ["2026-12-01T09:30:00.123456+02:00", "us", 120],
    ["2026-12-01T09:30:00.123456789-0530", "ns", -330],
  ] as const)("reads %s", (input, unit, offset) => {
    expect(parseTime(input)).toMatchObject({ unit, offset });
  });

  it.each([
    "2023-02-29",
    "2026-13-01",
    "2026-12-01T24:00:00",
    "2026-12-01T10:00:60",
    "12/01/2026",
    "2026-12-1",
  ])("rejects %s", (input) => expect(parseTime(input)).toBeNull());

  it("keeps every nanosecond, before 1970 too", () => {
    for (const input of [
      "1969-12-31T23:59:59.999999999Z",
      "1900-03-01T00:00:00.000000001Z",
      "2262-04-11T23:47:16.854775807Z",
    ]) {
      const parsed = parseTime(input);
      expect(formatTime(parsed!.ns, "ns", true)).toBe(input);
    }
  });

  it("converts offsets to the same moment in UTC", () => {
    expect(parseTime("2026-12-01T11:30:00+02:00")?.ns).toBe(parseTime("2026-12-01T09:30:00Z")?.ns);
  });
});

describe("time series", () => {
  const nanos = csv(
    "at,price\n2026-12-01T09:30:00.000000001Z,10.5\n2026-12-01T09:30:00.000000002Z,10.75\n2026-12-01T09:30:00.000000004Z,\n",
  );

  it("finds times in CSV text and keeps zones and precision", () => {
    expect(nanos.times?.["at"]).toEqual({ unit: "ns", utc: true });
    expect(csv("d\n2026-12-01\n").times?.["d"]).toEqual({ unit: "date", utc: false });
    expect(csv("t\n2026-12-01 09:30:00\n").times?.["t"]).toEqual({ unit: "s", utc: false });
  });

  it("leaves columns that mix zoned and clock times as text", () => {
    expect(csv("t\n2026-12-01T09:30:00Z\n2026-12-01T09:30:00\n").times).toEqual({});
  });

  it.each(["parquet", "feather"] as const)(
    "keeps nanoseconds exactly through %s",
    async (format) => {
      const back = await reopen(await run(nanos, format, { strict: true }));
      expect(back.rows).toEqual(nanos.rows);
      expect(back.times?.["at"]).toEqual({ unit: "ns", utc: true });
    },
  );

  it("writes Parquet timestamps with their unit and UTC flag", async () => {
    const schema = await parquetSchema((await run(nanos, "parquet")).blob);
    expect(schema[0]).toMatchObject({
      type: "INT64",
      logical_type: { type: "TIMESTAMP", unit: "NANOS", isAdjustedToUTC: true },
    });
    const clock = csv("t\n2026-12-01T09:30:00.123\n");
    const [element] = await parquetSchema((await run(clock, "parquet")).blob);
    expect(element).toMatchObject({ logical_type: { unit: "MILLIS", isAdjustedToUTC: false } });
    expect(element?.converted_type).toBeUndefined();
  });

  it("keeps clock times without a zone and Arrow zone names", async () => {
    const table = new Table({
      local: vectorFromArray([new Date(0)], new TimestampMicrosecond()),
      paris: vectorFromArray([new Date(0)], new TimestampMicrosecond("Europe/Paris")),
    });
    const data = await readFile(fileOf(tableToIPC(table, "file"), "z.arrow"));
    expect(data.times).toEqual({
      local: { unit: "us", utc: false },
      paris: { unit: "us", utc: true, zone: "Europe/Paris" },
    });
    const written = tableFromIPC(await bytesOf((await run(data, "feather")).blob));
    expect(written.schema.fields.map((f) => String(f.type))).toEqual([
      "Timestamp<MICROSECOND>",
      "Timestamp<MICROSECOND, Europe/Paris>",
    ]);
    expect(fidelityFor(data, "parquet")[1]?.note).toMatch(/no named zones/);
  });

  it("writes Arrow files without evaluating strings, which the page's security policy blocks", async () => {
    const data = csv(
      "small,wide,price,ok,city,note,empty\n1,70000,1.5,true,Paris,alpha,\n,,,,,,\n3,-5,,false,Paris,beta,\n4,8,2.25,true,,gamma,\n",
    );
    const original = globalThis.Function;
    const blocked = () => {
      throw new EvalError("Evaluating a string as JavaScript is blocked here.");
    };
    globalThis.Function = new Proxy(original, { apply: blocked, construct: blocked });
    let result;
    try {
      // The stand-in blocks what the browser blocks: Arrow's own vectorFromArray fails here.
      expect(() => vectorFromArray([1, null])).toThrow(EvalError);
      result = await run(data, "feather");
    } finally {
      globalThis.Function = original;
    }
    expect((await reopen(result)).rows).toEqual(data.rows);
  });

  it("reads Parquet nanosecond and microsecond times without rounding", async () => {
    const bytes = parquetWriteBuffer({
      columnData: [
        { name: "ns", data: [1n, 1_700_000_000_123_456_789n, null] },
        { name: "us", data: [-1n, 5n, 7n] },
      ],
      schema: [
        { name: "root", num_children: 2 },
        {
          name: "ns",
          type: "INT64",
          repetition_type: "OPTIONAL",
          logical_type: { type: "TIMESTAMP", isAdjustedToUTC: true, unit: "NANOS" },
        },
        {
          name: "us",
          type: "INT64",
          repetition_type: "OPTIONAL",
          logical_type: { type: "TIMESTAMP", isAdjustedToUTC: false, unit: "MICROS" },
        },
      ],
    });
    const data = await readFile(fileOf(new Uint8Array(bytes), "t.parquet"));
    expect(data.rows.map((r) => r["ns"])).toEqual([
      "1970-01-01T00:00:00.000000001Z",
      "2023-11-14T22:13:20.123456789Z",
      null,
    ]);
    expect(data.rows.map((r) => r["us"])).toEqual([
      "1969-12-31T23:59:59.999999",
      "1970-01-01T00:00:00.000005",
      "1970-01-01T00:00:00.000007",
    ]);
  });

  it("stores steps between times, which makes a regular axis far smaller", async () => {
    const rows = Array.from({ length: 20_000 }, (_, i) =>
      `2026-12-01T00:00:00Z`.replace("00:00:00", new Date(i * 1000).toISOString().slice(11, 19)),
    );
    const series = csv(
      "at\n" +
        rows
          .map((r, i) =>
            r.replace(
              "2026-12-01",
              new Date(Date.UTC(2026, 11, 1) + Math.floor(i / 86400) * 864e5)
                .toISOString()
                .slice(0, 10),
            ),
          )
          .join("\n"),
    );
    const plain = await run(series, "parquet", { delta: false, dictionary: false });
    const delta = await run(series, "parquet", { delta: true, dictionary: false });
    expect(delta.applied.find((m) => m.id === "delta")?.detail).toBe("at");
    expect(delta.blob.size).toBeLessThan(plain.blob.size / 10);
    expect((await reopen(delta)).rows).toEqual(series.rows);
  });

  it("stores times in the coarsest unit that holds them, and dates as dates", async () => {
    const data = csv(
      "at,day\n2026-12-01T09:30:00.000000000Z,2026-12-01T00:00:00\n2026-12-01T09:30:01.000000000Z,2026-12-02T00:00:00\n",
    );
    const plan = fidelityFor(data, "feather", { ...DEFAULT_OPTIONS, timePrecision: true });
    expect(plan.map((f) => [f.target, f.unit])).toEqual([
      ["timestamp", "s"],
      ["date", "date"],
    ]);
    const result = await run(data, "feather", { timePrecision: true, strict: true });
    expect(result.applied.find((m) => m.id === "timePrecision")?.detail).toBe(
      "at ns → s, day s → dates",
    );
    const back = await reopen(result);
    expect(back.rows).toEqual([
      { at: "2026-12-01T09:30:00Z", day: "2026-12-01" },
      { at: "2026-12-01T09:30:01Z", day: "2026-12-02" },
    ]);
  });

  it("never turns UTC moments into dates", () => {
    const data = csv("at\n2026-12-01T00:00:00Z\n");
    expect(
      fidelityFor(data, "parquet", { ...DEFAULT_OPTIONS, timePrecision: true })[0]?.target,
    ).toBe("timestamp");
  });

  it("reports times whose offset is dropped, and strict mode stops them", async () => {
    const data = csv("at\n2026-12-01T09:30:00+02:00\n2026-12-01T09:30:00Z\n");
    expect(fidelityFor(data, "parquet")[0]?.affected).toBe(1);
    await expect(run(data, "parquet", { strict: true })).rejects.toThrow(/offset/);
    expect(await text(data, "csv")).toBe("at\n2026-12-01T09:30:00+02:00\n2026-12-01T09:30:00Z");
  });

  it("sorts times as moments, whatever offset their text states", async () => {
    const data = csv("at,n\n2026-12-01T10:00:00+02:00,1\n2026-12-01T09:00:00Z,2\n");
    const back = await reopen(await run(data, "jsonl", { sortBy: "at" }));
    expect(back.rows.map((r) => r["n"])).toEqual([1, 2]);
  });

  it("writes Excel dates and times as real dates, and finer times as text", async () => {
    const data = csv("d,t,fine\n2026-12-01,2026-12-01 09:30:00,2026-12-01T09:30:00.123456\n");
    const result = await run(data, "xlsx");
    expect(result.fidelity.map((f) => f.target)).toEqual(["date", "timestamp", "string"]);
    expect((await reopen(result)).rows).toEqual([
      { d: "2026-12-01", t: "2026-12-01T09:30:00", fine: "2026-12-01T09:30:00.123456" },
    ]);
  });

  it("reads whole numbers as Unix time when asked", async () => {
    const data = csv("epoch_ms,v\n1764581400000,1\n1764581401500,2\n");
    const options = { columns: { epoch_ms: { unixTime: "ms" as const } } };
    const result = await run(data, "parquet", options);
    expect(result.fidelity[0]).toMatchObject({ target: "timestamp", unit: "ms", utc: true });
    expect((await reopen(result)).rows.map((r) => r["epoch_ms"])).toEqual([
      "2025-12-01T09:30:00.000Z",
      "2025-12-01T09:30:01.500Z",
    ]);
    await expect(run(data, "parquet", { ...options, strict: true })).rejects.toThrow(/Unix time/);
  });

  it("notes Arrow and Parquet time-of-day columns that are read as numbers", async () => {
    const table = new Table({ opens: vectorFromArray([34_200_000], new TimeMillisecond()) });
    const data = await readFile(fileOf(tableToIPC(table, "file"), "t.arrow"));
    expect(data.notice).toMatch(/“opens”/);
  });
});

describe("decimals", () => {
  const prices = csv("price,qty\n19.99,1\n5.25,2\n120.5,3\n-0.01,4\n");

  it("stores exact decimals when asked, and reads them back exactly", async () => {
    const result = await run(prices, "parquet", { exactDecimals: true, strict: true });
    expect(result.fidelity[0]).toMatchObject({ target: "decimal", precision: 5, scale: 2 });
    const [element] = await parquetSchema(result.blob);
    expect(element).toMatchObject({
      type: "INT32",
      converted_type: "DECIMAL",
      precision: 5,
      scale: 2,
    });
    expect((await reopen(result)).rows).toEqual(prices.rows);
  });

  it("keeps a decimal column a decimal column, with every digit", async () => {
    const big = [123456789012345678901234567890123456n, -1n, null];
    const bytes = parquetWriteBuffer({
      columnData: [{ name: "amount", data: big }],
      schema: [
        { name: "root", num_children: 1 },
        {
          name: "amount",
          type: "FIXED_LEN_BYTE_ARRAY",
          type_length: 16,
          repetition_type: "OPTIONAL",
          converted_type: "DECIMAL",
          precision: 38,
          scale: 4,
        },
      ],
    });
    const data = await readFile(fileOf(new Uint8Array(bytes), "d.parquet"));
    expect(data.rows.map((r) => r["amount"])).toEqual([
      "12345678901234567890123456789012.3456",
      -0.0001,
      null,
    ]);
    const arrow = tableFromIPC(await bytesOf((await run(data, "feather")).blob));
    expect(String(arrow.schema.fields[0]?.type)).toMatch(/Decimal/);
    expect((await reopen(await run(data, "feather"))).rows).toEqual(data.rows);
  });

  it("reads Arrow decimals", async () => {
    const vector = makeVector(
      makeData({
        type: new Decimal(2, 10, 128),
        length: 2,
        nullCount: 0,
        data: new Uint32Array([1999, 0, 0, 0, 0xffffffff, 0xffffffff, 0xffffffff, 0xffffffff]),
      }),
    );
    const data = await readFile(
      fileOf(tableToIPC(new Table({ price: vector }), "file"), "p.arrow"),
    );
    expect(data.rows).toEqual([{ price: 19.99 }, { price: -0.01 }]);
    expect(data.decimals).toEqual({ price: { precision: 10, scale: 2 } });
  });

  it("writes whole values in decimal columns as 1.0, so readers keep them decimal", async () => {
    const data = csv("x\n1.0\n2.5\n");
    expect(await text(data, "csv")).toBe("x\n1.0\n2.5");
    expect(await text(data, "json")).toBe('[{"x":1.0},{"x":2.5}]');
    expect(fidelityFor(data, "parquet")[0]?.target).toBe("float64");
  });

  it("tries adaptive decimal packing only when asked, and reads it back", async () => {
    const readings = csv(
      "t\n" + Array.from({ length: 3000 }, (_, i) => (20 + (i % 97) / 100).toFixed(2)).join("\n"),
    );
    const result = await run(readings, "parquet", { alp: true, dictionary: false });
    expect((await reopen(result)).rows).toEqual(readings.rows);
    expect(fidelityFor(readings, "parquet")[0]?.encodings).not.toContain("ALP");
  });
});

describe("true and false", () => {
  it.each([
    ["True", "False"],
    ["TRUE", "FALSE"],
  ])("reads %s and %s and writes them back the same way", async (t, f) => {
    const data = csv(`flag\n${t}\n${f}\n`);
    expect(data.rows).toEqual([{ flag: true }, { flag: false }]);
    expect(await text(data, "csv")).toBe(`flag\n${t}\n${f}`);
  });

  it("stores long runs of the same value compactly in Parquet", async () => {
    const data = csv(
      "returned\n" +
        Array.from({ length: 5000 }, (_, i) => (i % 1000 === 0 ? "true" : "false")).join("\n"),
    );
    const runs = await run(data, "parquet", { runs: true, dictionary: false });
    const bits = await run(data, "parquet", { runs: false, dictionary: false });
    expect(runs.applied.find((m) => m.id === "runs")?.detail).toBe("returned");
    expect(runs.blob.size).toBeLessThan(bits.blob.size);
    expect((await reopen(runs)).rows).toEqual(data.rows);
  });
});

describe("missing values and special numbers in text", () => {
  it("reads R's NA, NaN and Inf in a numeric column, and writes them back", async () => {
    const data = csv("x\n1.5\nNA\nNaN\nInf\n-Inf\n");
    expect(data.rows.map((r) => r["x"])).toEqual([1.5, null, NaN, Infinity, -Infinity]);
    expect(await text(data, "csv")).toBe("x\n1.5\nNA\nNaN\nInf\n-Inf");
  });

  it("keeps NA as text in a text column, where it may be a code", () => {
    expect(csv("region\nNA\nEU\n").rows).toEqual([{ region: "NA" }, { region: "EU" }]);
    expect(csv("region\nNA\n").rows).toEqual([{ region: "NA" }]);
  });

  it("treats a column with two spellings of missing as text, so nothing is rewritten", () => {
    expect(csv("x\n1\nNA\nNULL\n").rows.map((r) => r["x"])).toEqual(["1", "NA", "NULL"]);
  });

  it("stores NaN and infinity in Parquet and Arrow", async () => {
    const data = csv("x\n1.5\nNaN\nInf\n");
    for (const format of ["parquet", "feather"] as const)
      expect((await reopen(await run(data, format))).rows.map((r) => r["x"])).toEqual([
        1.5,
        NaN,
        Infinity,
      ]);
  });
});

describe("where the file will be used", () => {
  const data = csv(
    "id,score,ok,note,at\n1,1.5,true,,2026-12-01T09:30:00Z\n2,,false,hi,2026-12-01T09:31:00Z\n",
  );

  it("spells values for R", async () => {
    expect(await text(data, "csv", { audience: "r" })).toBe(
      "id,score,ok,note,at\n1,1.5,TRUE,NA,2026-12-01T09:30:00Z\n2,NA,FALSE,hi,2026-12-01T09:31:00Z",
    );
  });

  it("spells values for Python", async () => {
    expect(await text(data, "csv", { audience: "python" })).toContain("1,1.5,True,,");
  });

  it("writes text Excel opens correctly, and says the zone is lost", async () => {
    const result = await run(data, "csv", { audience: "excel", compression: false });
    const bytes = await bytesOf(result.blob);
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const out = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
    expect(out.startsWith("\uFEFFid,score")).toBe(true);
    expect(out).toContain("TRUE,,2026-12-01 09:30:00");
    expect(fidelityFor(data, "csv", { ...DEFAULT_OPTIONS, audience: "excel" })[4]?.affected).toBe(
      2,
    );
  });

  it("notes what pandas does with whole numbers that have gaps", () => {
    const gaps = csv("n\n1\n\n3\n");
    expect(
      fidelityFor(gaps, "parquet", { ...DEFAULT_OPTIONS, audience: "python" })[0]?.note,
    ).toMatch(/dtype_backend/);
  });

  it("gives Spark microseconds when every time fits, and warns about names", async () => {
    const fine = csv("Order Date,order date\n2026-12-01T09:30:00.000001000Z,1\n");
    const plan = fidelityFor(fine, "parquet", { ...DEFAULT_OPTIONS, audience: "spark" });
    expect(plan[0]?.unit).toBe("us");
    expect(plan[0]?.note).toMatch(/Spark can’t write names/);
    expect(plan[1]?.note).toMatch(/differs only in capitals/);
    const nanos = csv("at\n2026-12-01T09:30:00.000000001Z\n");
    const kept = fidelityFor(nanos, "parquet", { ...DEFAULT_OPTIONS, audience: "spark" })[0];
    expect(kept?.unit).toBe("ns");
    expect(kept?.note).toMatch(/kept so that no time changes/);
  });

  it("applies each audience's lossless preset without changing a value", async () => {
    for (const [audience, info] of Object.entries(AUDIENCES))
      for (const format of formats) {
        const options = { ...info.preset, audience: audience as ConvertOptions["audience"] };
        const result = await run(sample, format, options);
        if (
          format === "parquet" ||
          format === "feather" ||
          format === "xlsx" ||
          format === "json" ||
          format === "jsonl"
        )
          expect((await reopen(result)).rows, `${audience} ${format}`).toEqual(sample.rows);
      }
  }, 60_000);
});

describe("compact IDs and shared prefixes", () => {
  const ids = csv(
    "id,url\n" +
      Array.from(
        { length: 500 },
        (_, i) =>
          `${i.toString(16).padStart(8, "0")}-e89b-12d3-a456-426614174000,https://shop.example/item/${10000 + i}`,
      ).join("\n"),
  );

  // These IDs and links differ only in a few characters, which Zstandard compresses almost away
  // as text, so the encodings are compared under Snappy.
  it("stores UUIDs in 16 bytes", async () => {
    const result = await run(ids, "parquet", { uuid: true, strict: true, codec: "snappy" });
    expect(result.fidelity[0]?.target).toBe("uuid");
    const [element] = await parquetSchema(result.blob);
    expect(element).toMatchObject({ type: "FIXED_LEN_BYTE_ARRAY", type_length: 16 });
    expect((await reopen(result)).rows).toEqual(ids.rows);
    expect(result.blob.size).toBeLessThan(
      (await run(ids, "parquet", { codec: "snappy" })).blob.size,
    );
  });

  it("stores random UUIDs smaller than their text under Zstandard", async () => {
    let seed = 7;
    const hex = (n: number) =>
      Array.from({ length: n }, () => {
        seed = (seed * 1103515245 + 12345) >>> 0;
        return (seed >>> 16).toString(16).slice(-1);
      }).join("");
    const random = csv(
      "id\n" +
        Array.from(
          { length: 2000 },
          () => `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`,
        ).join("\n"),
    );
    const compact = await run(random, "parquet", { uuid: true, codec: "zstd" });
    expect(compact.fidelity[0]?.target).toBe("uuid");
    expect((await reopen(compact)).rows).toEqual(random.rows);
    expect(compact.blob.size).toBeLessThan(
      (await run(random, "parquet", { uuid: false, codec: "zstd" })).blob.size,
    );
  });

  it("reports IDs written in lowercase", () => {
    const upper = csv("id\n123E4567-E89B-12D3-A456-426614174000\n");
    expect(fidelityFor(upper, "parquet", { ...DEFAULT_OPTIONS, uuid: true })[0]?.affected).toBe(1);
  });

  it("shares text prefixes where that is smaller", async () => {
    const result = await run(ids, "parquet", { prefix: true, dictionary: false, codec: "snappy" });
    expect(result.applied.find((m) => m.id === "prefix")?.detail).toContain("url");
    expect(result.blob.size).toBeLessThan(
      (await run(ids, "parquet", { prefix: false, dictionary: false, codec: "snappy" })).blob.size,
    );
    expect((await reopen(result)).rows).toEqual(ids.rows);
  });
});

describe("choices for single columns", () => {
  const data = csv(
    "at,price\n" +
      Array.from(
        { length: 2000 },
        (_, i) =>
          `2026-12-01T09:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z,${(100 + Math.sin(i)).toFixed(4)}`,
      ).join("\n"),
  );

  it("leaves one column as is: plain, uncompressed and unrounded", async () => {
    const options = { places: 1, columns: { at: { mode: "keep" as const } } };
    const result = await run(data, "parquet", options);
    expect(result.fidelity[0]).toMatchObject({ encodings: ["PLAIN"], compress: false });
    expect(result.fidelity[1]?.note).toMatch(/rounded/);
    const meta = parquetMetadata((await bytesOf(result.blob)).buffer);
    const codecs = meta.row_groups[0]?.columns.map((c) => c.meta_data?.codec);
    expect(codecs).toEqual(["UNCOMPRESSED", "ZSTD"]);
    expect((await reopen(result)).rows.map((r) => r["at"])).toEqual(data.rows.map((r) => r["at"]));
  });

  it("keeps lossless-only columns away from rounding and 32-bit decimals", () => {
    const plan = fidelityFor(data, "parquet", {
      ...DEFAULT_OPTIONS,
      places: 0,
      decimals: 32,
      columns: { price: { mode: "lossless" } },
    });
    expect(plan[1]).toMatchObject({ target: "float64", affected: 0 });
  });

  it("uses a chosen encoding, and picks one when it doesn't suit the type", async () => {
    const chosen = await run(data, "parquet", { columns: { price: { encoding: "split" } } });
    expect(chosen.applied.find((m) => m.id === "split")?.detail).toBe("price");
    const unsuitable = fidelityFor(data, "parquet", {
      ...DEFAULT_OPTIONS,
      columns: { price: { encoding: "delta" } },
    });
    expect(unsuitable[1]?.note).toMatch(/doesn’t suit/);
  });
});

describe("Parquet page index", () => {
  it("adds column indexes only when asked, to columns of more than one page", async () => {
    const data = csv(
      "note\n" + Array.from({ length: 30_000 }, (_, i) => `${i}-${"x".repeat(40)}`).join("\n"),
    );
    const options = {
      dictionary: false,
      prefix: false,
      columns: { note: { mode: "keep" as const } },
    };
    const withIndex = parquetMetadata(
      (await bytesOf((await run(data, "parquet", { ...options, pageIndex: true })).blob)).buffer,
    );
    const without = parquetMetadata(
      (await bytesOf((await run(data, "parquet", { ...options, pageIndex: false })).blob)).buffer,
    );
    expect(withIndex.row_groups[0]?.columns[0]?.column_index_offset).toBeDefined();
    expect(without.row_groups[0]?.columns[0]?.column_index_offset).toBeUndefined();
  });
});

describe("the sample", () => {
  it("is large enough to show real savings in Parquet", async () => {
    for (const goal of ["balanced", "size"] as const) {
      const result = await run(sample, "parquet", GOALS[goal].preset);
      expect(result.blob.size).toBeLessThan(sample.bytes / 3);
    }
  });

  it("holds a time axis, decimals, true and false, and gaps", () => {
    expect(sample.times?.["ordered_at"]).toEqual({ unit: "s", utc: false });
    expect(fidelityFor(sample, "parquet").map((f) => f.source)).toEqual([
      "int64",
      "timestamp",
      "string",
      "string",
      "string",
      "int64",
      "float64",
      "float64",
      "boolean",
      "string",
    ]);
  });
});

describe("archives and limits", () => {
  it("reads a gzip file followed by zero padding", async () => {
    const bytes = new Uint8Array([
      ...gzipSync(new TextEncoder().encode("a\n1\n")),
      0,
      0,
      0,
      0,
      0,
      0,
    ]);
    expect((await readFile(fileOf(bytes, "padded.csv.gz"))).rows).toEqual([{ a: 1 }]);
  });

  it("refuses more columns than Excel holds", async () => {
    const columns = Array.from({ length: 16_385 }, (_, i) => `c${i}`);
    const wide: Dataset = {
      name: "w.csv",
      bytes: 1,
      format: "csv",
      columns,
      rows: [Object.fromEntries(columns.map((c) => [c, 1]))],
    };
    await expect(run(wide, "xlsx")).rejects.toThrow(/16,384 columns/);
  });

  it("notes numbers Excel would cut to 15 digits", () => {
    const data = csv("id\n1234567890123456\n");
    expect(fidelityFor(data, "xlsx")[0]?.note).toMatch(/only 15/);
  });

  it("converts 100,000 rows with a time axis and every lossless method quickly", async () => {
    const rows = Array.from(
      { length: 100_000 },
      (_, i) =>
        `${new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString()},${(i % 500) / 4},${i % 3 === 0}`,
    );
    const data = csv("at,v,flag\n" + rows.join("\n"));
    const start = performance.now();
    const result = await run(data, "parquet", { ...GOALS.size.preset });
    expect(result.rows).toBe(100_000);
    expect(performance.now() - start).toBeLessThan(15_000);
  }, 30_000);
});

describe("timestamp vectors", () => {
  it("writes Arrow nanosecond times from exact values", async () => {
    const data = csv("at\n2026-12-01T09:30:00.123456789Z\n");
    const table = tableFromIPC(await bytesOf((await run(data, "feather")).blob));
    expect(table.schema.fields[0]?.type).toMatchObject({ unit: new TimestampNanosecond().unit });
    expect(table.getChildAt(0)?.data[0]?.values[0]).toBe(
      parseTime("2026-12-01T09:30:00.123456789Z")?.ns,
    );
  });
});
