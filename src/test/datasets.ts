// Seeded datasets shared by the compression tests.
import { parseText, type Dataset } from "@/lib/conversion";
import { sample } from "@/lib/sample";

export function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const fromCsv = (name: string, text: string): Dataset => ({
  ...parseText(text, "csv"),
  name: `${name}.csv`,
  bytes: new TextEncoder().encode(text).length,
  format: "csv",
});
const lines = (header: string, n: number, row: (i: number) => string) =>
  `${header}\n${Array.from({ length: n }, (_, i) => row(i)).join("\n")}\n`;
const iso = (ms: number) => new Date(ms).toISOString();
const WORDS =
  "data file column value table row export report order customer total price shipped returned pending archive region sales".split(
    " ",
  );

/** CSV texts that each stress a different kind of column, by name. */
export function datasetTexts(): [string, string][] {
  const r = rng(7);
  const pick = <T>(items: readonly T[]) => items[Math.floor(r() * items.length)] as T;
  const t0 = Date.UTC(2026, 0, 1);
  let temp = 20;
  let status = "ok";
  const sensor = lines("at,temp_c,humidity,status,alarm", 5_000, (i) => {
    temp = Math.round((temp + (r() - 0.5) * 0.2) * 100) / 100;
    if (r() < 0.01) status = status === "ok" ? "warn" : "ok";
    return `${iso(t0 + i * 1000)},${temp.toFixed(2)},${40 + Math.floor(i / 500)},${status},${r() < 0.01}`;
  });
  let ns = BigInt(t0) * 1_000_000n;
  let price = 101.25;
  const ticks = lines("ts,price,size,side", 3_000, () => {
    ns += BigInt(Math.floor(r() * 5_000_000));
    price = Math.round((price + (r() - 0.5) * 0.04) * 10_000) / 10_000;
    const fraction = (ns % 1_000_000_000n).toString().padStart(9, "0");
    return `${iso(Number(ns / 1_000_000n)).slice(0, 19)}.${fraction}Z,${price.toFixed(4)},${1 + Math.floor(r() * 500)},${pick(["buy", "sell"])}`;
  });
  const wide = lines(
    Array.from({ length: 16 }, (_, i) => (i < 8 ? `f${i}` : `i${i}`)).join(","),
    1_000,
    () =>
      Array.from({ length: 16 }, (_, k) =>
        k < 8 ? (r() * 1000).toFixed(6) : Math.floor(r() * 10 ** (1 + (k % 9))),
      ).join(","),
  );
  const text = lines("id,url,comment,country", 1_500, (i) => {
    const id = [8, 4, 4, 4, 12]
      .map((n) => Array.from({ length: n }, () => Math.floor(r() * 16).toString(16)).join(""))
      .join("-");
    const words = Array.from({ length: 5 + Math.floor(r() * 10) }, () => pick(WORDS));
    return `${id},https://shop.example.com/item/${100000 + i},"${words.join(" ")}",${pick(["US", "DE", "JP"])}`;
  });
  // About a third of these rows are entirely empty, which Excel must keep in place.
  const sparse = lines("c0,c1,c2,c3,c4,c5", 3_000, () =>
    Array.from({ length: 6 }, (_, k) =>
      r() < 0.85 ? "" : k % 2 ? String(Math.floor(r() * 1000)) : pick(WORDS),
    ).join(","),
  );
  const flags = lines("a,b,c,d,category", 5_000, (i) =>
    [
      r() < 0.5,
      r() < 0.1,
      r() < 0.01,
      i % 1000 < 500,
      ["red", "green"][Math.floor(i / 2000) % 2],
    ].join(","),
  );
  const prices = lines("sku,price,qty,discount,currency", 2_000, (i) => {
    const base = [4.99, 9.99, 19.99, 24.5, 99.0, 149.95][i % 6] as number;
    return `SKU-${String(1000 + Math.floor(r() * 400)).padStart(6, "0")},${base.toFixed(2)},${1 + Math.floor(r() * 12)},${(Math.floor(r() * 31) / 100).toFixed(2)},USD`;
  });
  const local = lines("day,at,amount", 1_500, (i) => {
    const day = Date.UTC(2025, 0, 1) + Math.floor(i / 10) * 86_400_000;
    const at = iso(day + (i % 10) * 3_600_000)
      .slice(0, 19)
      .replace("T", " ");
    return `${iso(day).slice(0, 10)},${at},${(r() * 500).toFixed(2)}`;
  });
  return [
    ["sensor", sensor],
    ["ticks", ticks],
    ["wide", wide],
    ["text", text],
    ["sparse", sparse],
    ["flags", flags],
    ["prices", prices],
    ["local", local],
  ];
}

/** The sample data and each of the texts above, read. */
export const DATASETS: Dataset[] = [
  { ...sample, name: "sales.csv" },
  ...datasetTexts().map(([name, text]) => fromCsv(name, text)),
];
