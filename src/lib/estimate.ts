/** Recent progress the speed is measured over, in milliseconds. */
const WINDOW = 20_000;
/** How long progress must have moved before a first estimate, in milliseconds. */
const FIRST_SPAN = 3_000;
/** How quickly a new reading replaces the shown estimate, in milliseconds. */
const SETTLE = 5_000;

/**
 * Seconds left in a long job. Speed is measured over the last 20 seconds rather than since the
 * start, so slow first steps (workers loading) and earlier passes at another speed don't skew
 * it. Each new reading is blended in over a few seconds and the estimate counts down in
 * between, so it doesn't jump. Returns null until there is enough to go by.
 */
export function estimator(now: () => number = () => performance.now()) {
  const samples: { at: number; fraction: number }[] = [];
  let left: number | null = null;
  let updated = 0;
  return (fraction: number): number | null => {
    const at = now();
    // The clock starts at the first progress, so time spent before it isn't counted as speed.
    if (fraction <= 0 && !samples.length) return null;
    samples.push({ at, fraction });
    while (samples.length > 2 && at - samples[1]!.at >= WINDOW) samples.shift();
    const first = samples[0]!;
    const span = at - first.at;
    const moved = fraction - first.fraction;
    const counted = left === null ? null : Math.max(0, left - (at - updated) / 1000);
    if (span < FIRST_SPAN || moved <= 0) return counted;
    const reading = (((1 - fraction) / moved) * span) / 1000;
    const weight = counted === null ? 1 : 1 - Math.exp(-(at - updated) / SETTLE);
    left = counted === null ? reading : counted + (reading - counted) * weight;
    updated = at;
    return left;
  };
}

/** A length of time in words, such as "about 4 min". */
export function duration(seconds: number): string {
  if (seconds < 10) return "a few seconds";
  if (seconds < 55) return `about ${Math.round(seconds / 5) * 5} s`;
  if (seconds < 3570) return `about ${Math.max(1, Math.round(seconds / 60))} min`;
  const minutes = Math.round(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `about ${hours} h ${minutes % 60} min` : `about ${hours} h`;
}
