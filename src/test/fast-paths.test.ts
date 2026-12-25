// @vitest-environment node
// The hand-written checks that read every cell of a large file must agree exactly with the
// patterns they replace.
import { describe, expect, it } from "vitest";

import { isExact } from "@/lib/numbers";
import { addCell, emptyStats } from "@/lib/stats";
import { parseNumber } from "@/lib/text";

import { rng } from "./datasets";

const NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** parseNumber as it was written with patterns, for decimal points. */
function reference(text: string): number | undefined {
  if (!NUMBER.test(text)) return undefined;
  const n = Number(text);
  if (!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n))) return undefined;
  return isExact(text, n) ? n : undefined;
}

function texts(alphabet: string, count: number, longest: number, seed: number) {
  const random = rng(seed);
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    let text = "";
    const length = Math.floor(random() * (longest + 1));
    for (let j = 0; j < length; j++) text += alphabet[Math.floor(random() * alphabet.length)];
    out.push(text);
  }
  return out;
}

describe("reading numbers a character at a time", () => {
  it("agrees with the number pattern on random text", () => {
    const cases = [
      ...texts("-+0123456789.eE", 200_000, 8, 1),
      ...texts("-019.eE ,x", 50_000, 6, 2),
      "",
      "-",
      "0",
      "-0",
      "00",
      "01",
      "1.",
      ".5",
      "1e",
      "1e+",
      "1e-5",
      "1E5",
      "-0.0e-0",
      "12345678901234567890",
      "9007199254740993",
      "1.0000000000000001",
      "١٢",
      "1\n",
    ];
    for (const text of cases) expect(parseNumber(text), JSON.stringify(text)).toBe(reference(text));
  });
});

describe("text totals without patterns", () => {
  it("count capitals, UUIDs and formula-like text as the patterns did", () => {
    const random = rng(5);
    const uuid = () =>
      [8, 4, 4, 4, 12]
        .map((n) =>
          Array.from(
            { length: n },
            () => "0123456789abcdefABCDEFg"[Math.floor(random() * 23)],
          ).join(""),
        )
        .join("-");
    const cases = [
      ...texts("aZ=+-@\t\r 1é ÉßİΣ", 50_000, 6, 7),
      ...Array.from({ length: 5_000 }, uuid),
      "",
      "123e4567-e89b-12d3-a456-426614174000",
      "123E4567-E89B-12D3-A456-426614174000",
    ];
    const stats = emptyStats();
    let upper = 0;
    let nonUuid = 0;
    let formulas = 0;
    for (const text of cases) {
      addCell(stats, text);
      if (text !== text.toLowerCase()) upper++;
      if (!UUID.test(text)) nonUuid++;
      if (/^[=+\-@\t\r]/.test(text)) formulas++;
    }
    expect({ upper: stats.upper, nonUuid: stats.nonUuid, formulas: stats.formulas }).toEqual({
      upper,
      nonUuid,
      formulas,
    });
  });

  it("count the digits of whole numbers as their text does", () => {
    const random = rng(9);
    const values = [0, -0, 1, 9, 10, 99, 100, 1e15 - 1, 1e15, Number.MAX_SAFE_INTEGER];
    for (let i = 0; i < 20_000; i++)
      values.push(Math.round((random() - 0.5) * 10 ** Math.floor(random() * 16)));
    for (const value of values) {
      const stats = emptyStats();
      addCell(stats, value);
      expect(stats.whole, String(value)).toBe(Math.max(1, String(Math.abs(value)).length));
    }
  });
});
