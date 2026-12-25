/**
 * Exact dates and times. JavaScript dates hold milliseconds and parse text in the local time zone,
 * so times are kept here as whole numbers of nanoseconds and the calendar is computed directly.
 */

/** How finely a column records time. "date" holds calendar days with no time of day. */
export type TimeUnit = "date" | "s" | "ms" | "us" | "ns";

export interface TimeColumn {
  /** The unit the source declares, or the finest one its text uses. */
  unit: TimeUnit;
  /** Whether values are instants in UTC. Otherwise they are wall-clock times with no zone. */
  utc: boolean;
  /** A named zone from an Arrow file, such as "Europe/Paris", kept when Arrow is written again. */
  zone?: string;
}

export interface ParsedTime {
  /** Nanoseconds since 1970-01-01T00:00:00, in UTC for zoned text. */
  ns: bigint;
  /** The finest unit the text needs. */
  unit: TimeUnit;
  zoned: boolean;
  /** Minutes east of UTC that the text states. */
  offset: number;
}

export const UNITS: TimeUnit[] = ["date", "s", "ms", "us", "ns"];
export const NS_PER: Record<TimeUnit, bigint> = {
  date: 86_400_000_000_000n,
  s: 1_000_000_000n,
  ms: 1_000_000n,
  us: 1_000n,
  ns: 1n,
};
export const UNIT_NAMES: Record<TimeUnit, string> = {
  date: "days",
  s: "seconds",
  ms: "milliseconds",
  us: "microseconds",
  ns: "nanoseconds",
};
const FRACTION_DIGITS: Record<TimeUnit, number> = { date: 0, s: 0, ms: 3, us: 6, ns: 9 };

/** Rounds toward negative infinity, so that times before 1970 fall in the right second. */
export function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b < 0n ? q - 1n : q;
}

// Days from 1970-01-01 to a date in the proleptic Gregorian calendar (Howard Hinnant's method).
export function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146_097 + doe - 719_468;
}

export function civilFromDays(days: number): [number, number, number] {
  const z = days + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
  );
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  return [yoe + era * 400 + (month <= 2 ? 1 : 0), month, day];
}

// A date, optionally followed by a time and a zone. "T" or a space separates them, as pandas,
// SQL exports and spreadsheets write them. Leap seconds and 24:00 are not accepted.
const ISO =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?(?:\s?(Z|[+-]\d{2}(?::?\d{2})?))?)?$/;

export function parseTime(text: string): ParsedTime | null {
  const match = ISO.exec(text);
  if (!match) return null;
  const [, y, mo, d, h, mi, s, fraction = "", zone] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const days = daysFromCivil(year, month, day);
  const [cy, cm, cd] = civilFromDays(days);
  if (cy !== year || cm !== month || cd !== day) return null; // Such as 2023-02-29.
  if (h === undefined)
    return { ns: BigInt(days) * NS_PER.date, unit: "date", zoned: false, offset: 0 };

  const hour = Number(h);
  const minute = Number(mi);
  const second = Number(s ?? 0);
  if (hour > 23 || minute > 59 || second > 59) return null;
  let offset = 0;
  if (zone && zone !== "Z") {
    const sign = zone.startsWith("-") ? -1 : 1;
    const [oh = "0", om = "0"] = zone.slice(1).replace(":", "").match(/\d{2}/g) ?? [];
    if (Number(oh) > 18 || Number(om) > 59) return null;
    offset = sign * (Number(oh) * 60 + Number(om));
  }
  const unit: TimeUnit = !fraction
    ? "s"
    : fraction.length <= 3
      ? "ms"
      : fraction.length <= 6
        ? "us"
        : "ns";
  const seconds = BigInt(days) * 86_400n + BigInt(hour * 3600 + minute * 60 + second - offset * 60);
  const ns = seconds * NS_PER.s + BigInt(fraction.padEnd(9, "0") || "0");
  return { ns, unit, zoned: zone !== undefined, offset };
}

const pad = (n: number | bigint, width = 2) => String(n).padStart(width, "0");

export interface TimeStyle {
  /** What separates the date from the time. */
  separator: "T" | " ";
  /** Whether UTC values end in Z. */
  zone: boolean;
}
export const ISO_STYLE: TimeStyle = { separator: "T", zone: true };

/** Writes nanoseconds as ISO 8601 text, with as many decimals as the given unit has. */
export function formatTime(ns: bigint, unit: TimeUnit, utc: boolean, style = ISO_STYLE): string {
  const days = floorDiv(ns, NS_PER.date);
  const [y, m, d] = civilFromDays(Number(days));
  const date = `${y < 0 ? "-" : ""}${pad(Math.abs(y), 4)}-${pad(m)}-${pad(d)}`;
  if (unit === "date") return date;
  const rest = ns - days * NS_PER.date;
  const second = rest / NS_PER.s;
  const digits = FRACTION_DIGITS[unit];
  const fraction = digits ? "." + pad(rest % NS_PER.s, 9).slice(0, digits) : "";
  const clock = `${pad(second / 3600n)}:${pad((second / 60n) % 60n)}:${pad(second % 60n)}`;
  return `${date}${style.separator}${clock}${fraction}${utc && style.zone ? "Z" : ""}`;
}

/** The coarsest unit that holds every one of these times exactly. Dates only for wall-clock times. */
export function coarsestUnit(values: Iterable<bigint>, allowDate: boolean): TimeUnit {
  let unit: TimeUnit = allowDate ? "date" : "s";
  for (const ns of values) {
    while (unit !== "ns" && ns % NS_PER[unit] !== 0n) unit = UNITS[UNITS.indexOf(unit) + 1]!;
    if (unit === "ns") break;
  }
  return unit;
}

export const finer = (a: TimeUnit, b: TimeUnit) => (UNITS.indexOf(a) >= UNITS.indexOf(b) ? a : b);

/**
 * Whether every value of a text column is a date or time, and how. Columns that mix zoned and
 * wall-clock times are left as text, since no single type holds both.
 */
export function detectTimes(values: readonly (string | null)[]): TimeColumn | undefined {
  let unit: TimeUnit = "date";
  let zoned: boolean | undefined;
  let filled = 0;
  for (const value of values) {
    if (value === null) continue;
    const parsed = parseTime(value);
    if (!parsed) return undefined;
    if (parsed.unit !== "date") {
      if (zoned !== undefined && zoned !== parsed.zoned) return undefined;
      zoned = parsed.zoned;
    }
    unit = finer(unit, parsed.unit);
    filled++;
  }
  if (!filled) return undefined;
  return { unit, utc: zoned ?? false };
}

/** A time that a Parquet reader returned in its declared unit, before it is written as text. */
export class RawTime {
  constructor(
    readonly value: bigint,
    readonly unit: TimeUnit,
  ) {}
  get ns(): bigint {
    return this.value * NS_PER[this.unit];
  }
}
