import { parseText, type Dataset } from "./conversion";

// Products with prices in cents. Prices end in .49, .95 or .99, so no quantity from 1 to 5 makes
// a whole revenue and every value is written the same way after a round trip.
const PRODUCTS = [
  ["Studio headphones", "Electronics", 14999],
  ["Wireless keyboard", "Electronics", 8995],
  ["USB-C cable", "Electronics", 1299],
  ["Everyday backpack", "Accessories", 7949],
  ["Travel bottle", "Accessories", 2495],
  ["Desk lamp", "Home", 4499],
  ["Ceramic mug", "Home", 1849],
  ["Notebook set", "Stationery", 1195],
] as const;
const REGIONS = ["North America", "Europe", "Asia Pacific", "Latin America"];
const ROWS = 2000;

/** Orders over a month, as a shop's export would list them: in time order, a few returned. */
function sampleCsv(): string {
  // A small fixed generator, so the sample is the same on every visit.
  let seed = 20261201;
  const random = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)] as T;
  const lines = [
    "order_id,ordered_at,region,product,category,quantity,unit_price,revenue,returned,coupon",
  ];
  let time = Date.UTC(2026, 10, 1, 8, 0, 0);
  for (let i = 0; i < ROWS; i++) {
    time += Math.floor(random() * 1200 + 30) * 1000;
    const [product, category, cents] = pick(PRODUCTS);
    const quantity = 1 + Math.floor(random() * 5);
    const at = new Date(time).toISOString().slice(0, 19);
    const returned = random() < 0.04;
    const coupon = random() < 0.12 ? pick(["WINTER10", "WELCOME5", "BUNDLE15"]) : "";
    lines.push(
      [
        100001 + i,
        at,
        pick(REGIONS),
        product,
        category,
        quantity,
        cents / 100,
        (cents * quantity) / 100,
        returned,
        coupon,
      ].join(","),
    );
  }
  return lines.join("\n");
}

const text = sampleCsv();

/** A sales export in CSV, read the same way as a file someone opens. */
export const sample: Dataset = {
  ...parseText(text, "csv"),
  name: "sales_orders.csv",
  bytes: new TextEncoder().encode(text).length,
  format: "csv",
};
