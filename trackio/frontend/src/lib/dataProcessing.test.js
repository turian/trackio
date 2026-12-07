import { describe, expect, test } from "vitest";
import {
  computeMetricPlotData,
  computeOutlierYExtent,
  downsample,
  processRunData,
} from "./dataProcessing.js";

describe("processRunData smoothing", () => {
  test("does not fabricate values for rows that did not log the metric", () => {
    const logs = [
      { step: 0, "train/loss": 1.0 },
      { step: 0, "train/loss": 1.1 },
      { step: 0, "train/loss": 0.9 },
      { step: 0, epoch: 0, "train/avg_loss": 1.0 },
      { step: 1, "train/loss": 0.8 },
      { step: 1, "train/loss": 0.7 },
      { step: 1, "train/loss": 0.75 },
      { step: 1, epoch: 1, "train/avg_loss": 0.75 },
    ];

    const { rows } = processRunData(logs, "run-1", 10, "step", false, false);

    const epochSmoothed = rows.filter(
      (r) => r.data_type === "smoothed" && r.epoch != null,
    );
    expect(epochSmoothed.length).toBe(2);
    expect(epochSmoothed.map((r) => r.step).sort()).toEqual([0, 1]);
  });

  test("computeMetricPlotData returns one point per logged epoch", () => {
    const logs = [
      { step: 0, "train/loss": 1.0 },
      { step: 0, "train/loss": 1.1 },
      { step: 0, epoch: 0 },
      { step: 1, "train/loss": 0.8 },
      { step: 1, "train/loss": 0.7 },
      { step: 1, epoch: 1 },
      { step: 2, "train/loss": 0.6 },
      { step: 2, epoch: 2 },
    ];
    const { rows } = processRunData(logs, "run-1", 10, "step", false, false);
    const { data } = computeMetricPlotData(rows, "step", "epoch", null);
    const originals = data.filter((r) => r.data_type === "original");
    const smoothed = data.filter((r) => r.data_type === "smoothed");
    expect(originals.length).toBe(3);
    expect(smoothed.length).toBe(3);
  });

  test("dense metrics are still smoothed across all rows", () => {
    const logs = [
      { step: 0, loss: 1.0 },
      { step: 1, loss: 0.9 },
      { step: 2, loss: 0.8 },
      { step: 3, loss: 0.7 },
      { step: 4, loss: 0.6 },
    ];
    const { rows } = processRunData(logs, "run-1", 3, "step", false, false);
    const smoothed = rows.filter((r) => r.data_type === "smoothed");
    expect(smoothed.length).toBe(5);
    expect(smoothed.every((r) => typeof r.loss === "number")).toBe(true);
  });

  test("falls back to step when a requested custom x-axis is unavailable", () => {
    const logs = [
      { step: 0, loss: 1.0 },
      { step: 1, loss: 0.9 },
    ];

    const result = processRunData(
      logs,
      "run-1",
      0,
      "missing_axis",
      false,
      false,
    );

    expect(result.xColumn).toBe("step");
  });

  test("keeps downsampled bins stable as points are appended", () => {
    let previousSteps;
    for (let length = 500; length <= 504; length += 1) {
      const rows = Array.from({ length }, (_, step) => ({
        step,
        value: step,
        series_key: "run-1",
      }));
      const result = downsample(
        rows,
        "step",
        "value",
        "series_key",
        null,
      );
      const steps = new Set(result.data.map((row) => row.step));

      if (previousSteps) {
        const changed = [
          ...[...steps].filter((step) => !previousSteps.has(step)),
          ...[...previousSteps].filter((step) => !steps.has(step)),
        ];
        expect(changed.length).toBeLessThanOrEqual(2);
      }
      previousSteps = steps;
    }
  });
});

describe("processRunData log-scale time axis", () => {
  test("keeps zero and subsecond elapsed times in order", () => {
    const start = Date.UTC(2026, 0, 1);
    const logs = [0, 50, 100, 500, 1000, 10000].map((ms) => ({
      timestamp: new Date(start + ms).toISOString(),
      "cpu/utilization": 1,
    }));

    const { rows, xColumn } = processRunData(logs, "run-1", 0, "time", true, false);

    expect(xColumn).toBe("time");
    const times = rows.map((r) => r.time);
    expect(times[0]).toBe(0);
    for (let i = 1; i < times.length; i++) {
      expect(times[i]).toBeGreaterThan(times[i - 1]);
    }
    expect(times[4]).toBeCloseTo(Math.log10(2));
  });
});

describe("computeOutlierYExtent", () => {
  test("clips linear outlier spikes to mean ± k·std and clamps to [yMin, yMax]", () => {
    // [1, 1, 1, 1, 100]: mean = 20.8, pop std = 39.6
    const spike5 = [1, 1, 1, 1, 100];
    const k1 = computeOutlierYExtent(spike5, 1);
    expect(k1[0]).toBe(1); // clamped to yMin (never goes negative)
    expect(k1[1]).toBeCloseTo(60.4, 6);
    expect(computeOutlierYExtent(spike5, 2)).toEqual([1, 100]);
    expect(computeOutlierYExtent(spike5, 3)).toEqual([1, 100]);

    // 9 ones + 1 spike of 100: mean = 10.9, pop std = 29.7
    const spike10 = [1, 1, 1, 1, 1, 1, 1, 1, 1, 100];
    const tenK1 = computeOutlierYExtent(spike10, 1);
    const tenK2 = computeOutlierYExtent(spike10, 2);
    const tenK3 = computeOutlierYExtent(spike10, 3);
    expect(tenK1[0]).toBe(1);
    expect(tenK1[1]).toBeCloseTo(40.6, 6);
    expect(tenK2[0]).toBe(1);
    expect(tenK2[1]).toBeCloseTo(70.3, 6);
    expect(tenK3).toEqual([1, 100]);
  });

  test("treats sigma <= 0, non-finite sigma, and constant series as no-op", () => {
    const values = [1, 1, 1, 1, 100];
    expect(computeOutlierYExtent(values, 0)).toEqual([1, 100]);
    expect(computeOutlierYExtent(values, -1)).toEqual([1, 100]);
    expect(computeOutlierYExtent(values, Number.NaN)).toEqual([1, 100]);
    expect(computeOutlierYExtent([5, 5, 5, 5], 2)).toEqual([5, 5]);
  });

  test("ignores null, undefined, NaN, and Infinity values", () => {
    const values = [null, undefined, Number.NaN, Infinity, -Infinity, 1, 1, 1, 1, 100];
    const [lo, hi] = computeOutlierYExtent(values, 1);
    expect(lo).toBe(1);
    expect(hi).toBeCloseTo(60.4, 6);
    expect(computeOutlierYExtent([null, Number.NaN, Infinity], 2)).toBeUndefined();
  });

  test("computes log-scale mean ± k·std in log10 space over positive values only", () => {
    const values = [
      -5,
      0,
      0.1,
      0.12,
      0.11,
      0.1,
      0.11,
      0.1,
      0.12,
      0.11,
      0.1,
      1000,
    ];
    const pos = values.filter((v) => v > 0);
    const logs = pos.map((v) => Math.log10(v));
    const logMean = logs.reduce((a, b) => a + b, 0) / logs.length;
    const logStd = Math.sqrt(
      logs.reduce((acc, x) => acc + (x - logMean) ** 2, 0) / logs.length,
    );

    const [lo, hi] = computeOutlierYExtent(values, 2, { logScale: true });
    expect(lo).toBeCloseTo(0.1, 10);
    expect(hi).toBeCloseTo(10 ** (logMean + 2 * logStd), 6);
    expect(hi).toBeLessThan(1000);
    expect(hi).toBeGreaterThan(0.12);

    // sigma = 0 returns unclipped positive extent
    expect(computeOutlierYExtent(values, 0, { logScale: true })).toEqual([
      0.1,
      1000,
    ]);
    // constant positive series returns [c, c]
    expect(computeOutlierYExtent([0.5, 0.5, 0.5], 2, { logScale: true })).toEqual([
      0.5,
      0.5,
    ]);
    // all non-positive values returns undefined
    expect(
      computeOutlierYExtent([-10, 0, -0.5], 2, { logScale: true }),
    ).toBeUndefined();
  });
});

describe("computeMetricPlotData outlier removal", () => {
  test("clips yExtent non-destructively using original points only", () => {
    const logs = [1, 1, 1, 1, 1, 1, 1, 1, 1, 100].map((loss, step) => ({
      step,
      loss,
    }));
    const { rows } = processRunData(logs, "run-1", 5, "step", false, false);

    const unclipped = computeMetricPlotData(rows, "step", "loss", null, {
      removeOutliers: false,
      outlierSigma: 2,
    });
    expect(unclipped.yExtent).toEqual([1, 100]);

    const clipped = computeMetricPlotData(rows, "step", "loss", null, {
      removeOutliers: true,
      outlierSigma: 2,
    });
    // Exact same bounds as original values only (smoothed points do not affect std)
    expect(clipped.yExtent[0]).toBe(1);
    expect(clipped.yExtent[1]).toBeCloseTo(70.3, 6);
    // All original points (including the 100 spike) stay in plot data for CSV export & unclipped toggle
    const originals = clipped.data.filter((r) => r.data_type === "original");
    expect(originals).toHaveLength(10);
    expect(Math.max(...originals.map((r) => r.loss))).toBe(100);

    // sigma = 0 is a no-op even when removeOutliers is true
    const zeroSigma = computeMetricPlotData(rows, "step", "loss", null, {
      removeOutliers: true,
      outlierSigma: 0,
    });
    expect(zeroSigma.yExtent).toEqual([1, 100]);
  });

  test("recomputes outlier yExtent over the zoomed xLim window", () => {
    // Huge spike at step 0; calm values at steps 1..10 with a mild spike at step 10
    const logs = [
      { step: 0, loss: 10000 },
      { step: 1, loss: 2.0 },
      { step: 2, loss: 2.1 },
      { step: 3, loss: 1.9 },
      { step: 4, loss: 2.0 },
      { step: 5, loss: 2.0 },
      { step: 6, loss: 2.1 },
      { step: 7, loss: 1.9 },
      { step: 8, loss: 2.0 },
      { step: 9, loss: 2.0 },
      { step: 10, loss: 50.0 },
    ];
    const { rows } = processRunData(logs, "run-1", 0, "step", false, false);

    // Zoom into [1, 10]: step 0 (10000) is outside xLim and must not pollute mean/std
    const zoomed = computeMetricPlotData(rows, "step", "loss", [1, 10], {
      removeOutliers: true,
      outlierSigma: 2,
    });
    const expected = computeOutlierYExtent(
      [2.0, 2.1, 1.9, 2.0, 2.0, 2.1, 1.9, 2.0, 2.0, 50.0],
      2,
    );
    expect(zoomed.yExtent[0]).toBeCloseTo(expected[0], 6);
    expect(zoomed.yExtent[1]).toBeCloseTo(expected[1], 6);
    expect(zoomed.yExtent[1]).toBeLessThan(50);
  });

  test("works in log10 space with processRunData(logScaleY=true)", () => {
    const rawValues = [0.1, 0.12, 0.11, 0.1, 0.11, 0.1, 0.12, 0.11, 0.1, 1000];
    const logs = rawValues.map((loss, step) => ({ step, loss }));
    const { rows } = processRunData(logs, "run-1", 0, "step", false, true);

    const clipped = computeMetricPlotData(rows, "step", "loss", null, {
      removeOutliers: true,
      outlierSigma: 2,
    });
    const logVals = rawValues.map((v) => Math.log10(v));
    const expected = computeOutlierYExtent(logVals, 2);
    expect(clipped.yExtent[0]).toBeCloseTo(expected[0], 6);
    expect(clipped.yExtent[1]).toBeCloseTo(expected[1], 6);
    expect(clipped.yExtent[1]).toBeLessThan(Math.log10(1000));
  });

  test("ignores rows with missing custom x-axis values when computing outlier extent", () => {
    const logs = Array.from({ length: 20 }, (_, step) => ({
      step,
      ...(step >= 18 ? { epoch: step - 17 } : {}),
      loss: step < 18 ? 100 : 1,
    }));
    const { rows, xColumn } = processRunData(logs, "run-1", 0, "epoch", false, false);
    const { yExtent } = computeMetricPlotData(rows, xColumn, "loss", null, {
      removeOutliers: true,
      outlierSigma: 2,
    });
    expect(yExtent).toEqual([1, 1]);
  });

  test("preserves nonzero yExtent when zoomed tightly around a single sample", () => {
    const logs = [
      { step: 0, loss: 10 },
      { step: 1, loss: 20 },
      { step: 2, loss: 30 },
    ];
    const { rows } = processRunData(logs, "run-1", 0, "step", false, false);
    const { yExtent } = computeMetricPlotData(rows, "step", "loss", [0.75, 1.25], {
      removeOutliers: true,
      outlierSigma: 2,
    });
    expect(yExtent).toEqual([10, 30]);
  });

  test("excludes off-screen spikes on flat multi-sample zoom windows", () => {
    const logs = [
      { step: 0, loss: 10000 },
      ...Array.from({ length: 10 }, (_, i) => ({ step: i + 1, loss: 1 })),
    ];
    const { rows } = processRunData(logs, "run-1", 0, "step", false, false);
    const { yExtent } = computeMetricPlotData(rows, "step", "loss", [1, 10], {
      removeOutliers: true,
      outlierSigma: 2,
    });
    expect(yExtent).toEqual([1, 1]);
  });

  test("avoids variance and bound overflow/underflow on extreme-magnitude finite series", () => {
    const base = [1, 1, 1, 1, 1, 1, 1, 1, 1, 100];
    const huge = computeOutlierYExtent(
      base.map((v) => v * 1e198),
      2,
    );
    expect(huge[0]).toBeCloseTo(1e198, -192);
    expect(huge[1] / 1e198).toBeCloseTo(70.3, 6);

    const tiny = computeOutlierYExtent(
      base.map((v) => v * 1e-202),
      2,
    );
    expect(tiny[0] / 1e-202).toBeCloseTo(1, 6);
    expect(tiny[1] / 1e-202).toBeCloseTo(70.3, 6);

    const signed = [1, 1, 1, 1, 1, 1, 1, 1, 1, -1].map((v) => v * 1.6e308);
    const clippedSigned = computeOutlierYExtent(signed, 2);
    expect(clippedSigned[0] / 1.6e308).toBeCloseTo(-0.4, 6);
    expect(clippedSigned[1]).toBe(1.6e308);
  });

  test("keeps sparse bridging runs visible when zooming multi-run charts", () => {
    const denseLogs = Array.from({ length: 101 }, (_, step) => ({
      step,
      loss: 1 + ((step % 3) - 1) * 0.1,
    }));
    const sparseLogs = [
      { step: 0, loss: 3 },
      { step: 50, loss: 3 },
      { step: 100, loss: 3 },
    ];
    const denseRows = processRunData(denseLogs, "run-a", 0, "step", false, false).rows;
    const sparseRows = processRunData(sparseLogs, "run-b", 0, "step", false, false).rows;
    const combined = [...denseRows, ...sparseRows];

    const unclipped = computeMetricPlotData(combined, "step", "loss", [10, 40], {
      removeOutliers: false,
      outlierSigma: 2,
    });
    expect(unclipped.yExtent[0]).toBeCloseTo(0.9, 6);
    expect(unclipped.yExtent[1]).toBe(3);

    const clipped = computeMetricPlotData(combined, "step", "loss", [10, 40], {
      removeOutliers: true,
      outlierSigma: 2,
    });
    expect(clipped.yExtent[0]).toBeCloseTo(0.9, 6);
    expect(clipped.yExtent[1]).toBe(3);
  });

  test("preserves nonzero yExtent when a sloped segment crosses inside a flat zoom window", () => {
    const logs = [
      { step: 0, loss: 10000 },
      ...Array.from({ length: 10 }, (_, i) => ({ step: i + 1, loss: 1 })),
    ];
    const { rows } = processRunData(logs, "run-1", 0, "step", false, false);

    // Zooming to [0.5, 10] includes part of the slope from (0, 10000) to (1, 1)
    const partialSlope = computeMetricPlotData(rows, "step", "loss", [0.5, 10], {
      removeOutliers: true,
      outlierSigma: 2,
    });
    expect(partialSlope.yExtent[0]).toBe(1);
    expect(partialSlope.yExtent[1]).toBeGreaterThan(1);
    expect(partialSlope.yExtent[1]).toBeLessThan(10000);
  });
});
