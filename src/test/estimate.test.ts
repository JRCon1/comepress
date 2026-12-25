// @vitest-environment node
import { describe, expect, it } from "vitest";

import { size } from "@/lib/conversion";
import { duration, estimator } from "@/lib/estimate";

/** Feeds an estimator progress at these speeds (share per second), one reading every 250 ms. */
function simulate(phases: { seconds: number; speed: number }[]) {
  let clock = 0;
  const estimate = estimator(() => clock);
  let fraction = 0;
  const readings: { at: number; left: number | null; truth: number }[] = [];
  const total = phases.reduce((sum, p) => sum + p.seconds, 0);
  for (const { seconds, speed } of phases)
    for (let t = 0; t < seconds; t += 0.25) {
      clock += 250;
      fraction = Math.min(1, fraction + speed * 0.25);
      readings.push({ at: clock / 1000, left: estimate(fraction), truth: total - clock / 1000 });
    }
  return readings;
}

describe("time left", () => {
  it("isn't thrown off by a slow start", () => {
    // Ten seconds with no progress while workers load, then 1% a second.
    const readings = simulate([
      { seconds: 10, speed: 0 },
      { seconds: 100, speed: 0.01 },
    ]);
    const half = readings.find((r) => r.at === 60)!;
    expect(half.left).not.toBeNull();
    expect(Math.abs(half.left! - half.truth)).toBeLessThan(5);
  });

  it("waits for a few seconds of progress before its first estimate", () => {
    const readings = simulate([{ seconds: 10, speed: 0.01 }]);
    expect(readings.filter((r) => r.at < 3).every((r) => r.left === null)).toBe(true);
    expect(readings.at(-1)!.left).not.toBeNull();
  });

  it("follows a change of speed within half a minute", () => {
    // A quick first pass, then a slower one.
    const readings = simulate([
      { seconds: 25, speed: 0.02 },
      { seconds: 200, speed: 0.0025 },
    ]);
    const later = readings.find((r) => r.at === 25 + 35)!;
    expect(Math.abs(later.left! - later.truth) / later.truth).toBeLessThan(0.1);
  });

  it("grows while progress pauses, then counts down without going below zero", () => {
    let clock = 0;
    const estimate = estimator(() => clock);
    for (let i = 1; i <= 20; i++) {
      clock = i * 1000;
      estimate(i / 100);
    }
    const before = estimate(0.2)!;
    // A short pause slows the recent speed, so more time is left.
    clock += 5_000;
    expect(estimate(0.2)!).toBeGreaterThan(before);
    // Once nothing has moved for the whole window, it only counts down.
    for (let i = 0; i < 25; i++) {
      clock += 1000;
      estimate(0.2);
    }
    const stalled = estimate(0.2)!;
    clock += 10_000;
    expect(estimate(0.2)).toBeCloseTo(stalled - 10, 5);
    clock += 1_000_000;
    expect(estimate(0.2)).toBe(0);
  });

  it("doesn't jump on one uneven reading", () => {
    const readings = simulate([{ seconds: 60, speed: 0.01 }]);
    let clock = 60_000;
    const estimate = estimator(() => clock);
    let last = 0;
    for (const r of readings) {
      clock = r.at * 1000;
      last = estimate(Math.min(1, r.at * 0.01))!;
    }
    // A burst that looks like the job doubled its speed for a moment.
    clock += 250;
    const after = estimate(0.62)!;
    expect(Math.abs(after - last)).toBeLessThan(5);
  });
});

describe("durations in words", () => {
  it.each([
    [3, "a few seconds"],
    [42, "about 40 s"],
    [58, "about 1 min"],
    [61, "about 1 min"],
    [599, "about 10 min"],
    [3600, "about 1 h"],
    [5400, "about 1 h 30 min"],
    [7190, "about 2 h"],
  ])("%d seconds is %s", (seconds, words) => {
    expect(duration(seconds)).toBe(words);
  });
});

describe("sizes in words", () => {
  it.each([
    [512, "512 B"],
    [2048, "2.0 KB"],
    [5 * 1024 * 1024, "5.00 MB"],
    [7_200_351_811, "6.71 GB"],
  ])("%d bytes is %s", (bytes, words) => {
    expect(size(bytes)).toBe(words);
  });
});
