/** Exact handling of decimal numbers, which doubles only approximate. */

/** The digits and the decimal point position of a number's text, so "1.50" matches "1.5e0". */
function significand(text: string): { digits: string; point: number } {
  const [mantissa = "", exponent = "0"] = text.replace(/^[-+]/, "").toLowerCase().split("e");
  const [whole = "", fraction = ""] = mantissa.split(".");
  const trimmed = (whole + fraction).replace(/0+$/, "");
  const digits = trimmed.replace(/^0+/, "");
  return { digits, point: Number(exponent) + whole.length - (trimmed.length - digits.length) };
}

const key = (text: string) => {
  const { digits, point } = significand(text);
  return digits ? `${digits}e${point}` : "0";
};

/** Digits in plain decimal text such as -12.50, or Infinity for text with an exponent. */
function plainDigits(text: string): number {
  let digits = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 48 && c <= 57) digits++;
    else if (c !== 45 && c !== 46 && c !== 43) return Infinity; // Not -, . or +.
  }
  return digits;
}

/** Whether a number read from text keeps every digit of it. Doubles hold about 16 digits. */
export const isExact = (text: string, n: number) =>
  // Any decimal of 15 digits or fewer survives the trip through a double; longer ones are checked.
  plainDigits(text) <= 15 || key(text) === key(String(n));

/**
 * The fixed-point form of a number read exactly from plain decimal text, such as "12.50", without
 * writing the number out again. Text with an exponent gives null.
 */
export function fixedPointOfText(text: string): { precision: number; scale: number } | null {
  let start = text.charCodeAt(0) === 45 || text.charCodeAt(0) === 43 ? 1 : 0;
  const dot = text.indexOf(".");
  let end = dot < 0 ? text.length : dot;
  for (let i = start; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c < 48 || c > 57) && i !== dot) return null;
  }
  while (start < end && text.charCodeAt(start) === 48) start++;
  const whole = end - start;
  let last = text.length;
  if (dot >= 0) while (last > dot + 1 && text.charCodeAt(last - 1) === 48) last--;
  const scale = dot < 0 ? 0 : last - dot - 1;
  end = whole + scale;
  if (!end) return { precision: 1, scale: 0 };
  return { precision: Math.max(1, end), scale };
}

/** Whether text is a plain decimal number, as exact decimals too long for a double are held. */
export const isDecimalText = (text: string) => /^-?\d+(?:\.\d+)?$/.test(text);

/** Digits in all and after the point that a number needs as a fixed-point decimal. */
export function fixedPoint(value: number): { precision: number; scale: number } | null {
  if (!Number.isFinite(value)) return null;
  const { digits, point } = significand(String(value));
  if (!digits) return { precision: 1, scale: 0 };
  const scale = Math.max(0, digits.length - point);
  return { precision: Math.max(1, Math.max(point, 0) + scale), scale };
}

/** A number or decimal text as a whole number of 10^-scale steps, or null if it has more places. */
export function unscaled(value: number | string, scale: number): bigint | null {
  const text = typeof value === "number" ? String(value) : value;
  const { digits, point } = significand(text);
  if (!digits) return 0n;
  const places = digits.length - point;
  if (places > scale) return null;
  const magnitude = BigInt(digits) * 10n ** BigInt(scale - places);
  return text.startsWith("-") ? -magnitude : magnitude;
}

/** Decimal text of a whole number of 10^-scale steps. */
export function decimalText(steps: bigint, scale: number): string {
  const negative = steps < 0n;
  const digits = (negative ? -steps : steps).toString().padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const fraction = scale ? `.${digits.slice(-scale)}` : "";
  return `${negative ? "-" : ""}${whole}${fraction}`;
}

/** Reads a two's-complement integer from little-endian 32-bit words, as Arrow stores decimals. */
export function fromWords(words: Uint32Array): bigint {
  let value = 0n;
  for (let i = words.length - 1; i >= 0; i--) value = (value << 32n) | BigInt(words[i] ?? 0);
  const bits = BigInt(words.length * 32);
  return value >= 1n << (bits - 1n) ? value - (1n << bits) : value;
}

/** Writes an integer as little-endian 32-bit words in two's complement. */
export function toWords(value: bigint, count: number): number[] {
  let rest = BigInt.asUintN(count * 32, value);
  return Array.from({ length: count }, () => {
    const word = Number(rest & 0xffffffffn);
    rest >>= 32n;
    return word;
  });
}
