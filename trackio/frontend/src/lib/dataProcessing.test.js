import { describe, expect, test } from "vitest";
import {
  computeMetricPlotData,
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

describe("log-scale y-axis data preparation", () => {
  test("preserves raw un-logged metric values in processRunData", () => {
    const logs = [
      { step: 0, loss: 7.0 },
      { step: 1, loss: 1.0 },
      { step: 2, loss: 0.52 },
    ];
    const { rows } = processRunData(logs, "run-1", 0, "step", false, true);
    expect(rows.map((r) => r.loss)).toEqual([7.0, 1.0, 0.52]);
  });

  test("ignores hidden non-positive samples when smoothing in log-Y mode", () => {
    const logs = [
      { step: 0, metric: 0 },
      { step: 1, metric: 100 },
      { step: 2, metric: 0 },
      { step: 3, metric: 100 },
    ];
    const { rows } = processRunData(logs, "run-1", 3, "step", false, true);
    const { data, yExtent } = computeMetricPlotData(rows, "step", "metric", null, true);

    expect(data.every((r) => r.metric > 0)).toBe(true);
    const originals = data.filter((r) => r.data_type === "original");
    const smoothed = data.filter((r) => r.data_type === "smoothed");
    expect(originals.map((r) => r.metric)).toEqual([100, 100]);
    expect(smoothed.map((r) => r.metric)).toEqual([100, 100]);
    expect(yExtent).toEqual([100, 100]);
  });

  test("preserves and smooths all-non-positive metrics for linear fallback", () => {
    const logs = [
      { step: 0, delta: -2.0 },
      { step: 1, delta: -0.5 },
      { step: 2, delta: 0 },
    ];
    const { rows } = processRunData(logs, "run-1", 3, "step", false, true);
    const { data, yExtent } = computeMetricPlotData(rows, "step", "delta", null, true);

    const originals = data.filter((r) => r.data_type === "original");
    const smoothed = data.filter((r) => r.data_type === "smoothed");
    expect(originals.map((r) => r.delta)).toEqual([-2.0, -0.5, 0]);
    expect(smoothed).toHaveLength(3);
    expect(smoothed[1].delta).toBeCloseTo((-2.0 - 0.5 + 0) / 3);
    expect(yExtent).toEqual([-2.0, 0]);
  });

  test("bridges positive neighbors when xLim zooms into non-positive values in log-Y mode", () => {
    const logs = [
      { step: 0, loss: 2.0 },
      { step: 1, loss: 0 },
      { step: 2, loss: 0 },
      { step: 3, loss: 8.0 },
    ];
    const { rows } = processRunData(logs, "run-1", 0, "step", false, true);
    const { data, yExtent } = computeMetricPlotData(rows, "step", "loss", [1, 2], true);

    expect(data.map((r) => [r.step, r.loss])).toEqual([
      [0, 2.0],
      [3, 8.0],
    ]);
    expect(yExtent).toEqual([2.0, 8.0]);
  });

  test("drops an entirely non-positive run when another run has positive values", () => {
    const runA = processRunData(
      [
        { step: 0, loss: -1 },
        { step: 1, loss: 0 },
      ],
      "run-neg",
      0,
      "step",
      false,
      true,
    ).rows;
    const runB = processRunData(
      [
        { step: 0, loss: 0.5 },
        { step: 1, loss: 2.0 },
      ],
      "run-pos",
      0,
      "step",
      false,
      true,
    ).rows;
    const { data, yExtent } = computeMetricPlotData(
      [...runA, ...runB],
      "step",
      "loss",
      null,
      true,
    );

    expect(data.map((r) => r.run)).toEqual(["run-pos", "run-pos"]);
    expect(yExtent).toEqual([0.5, 2.0]);
  });
});
