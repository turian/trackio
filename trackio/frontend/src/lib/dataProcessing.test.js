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

describe("log-scale x-axis data preparation", () => {
  test("preserves raw un-logged elapsed times in order in processRunData and filters t=0 in plot data", () => {
    const start = Date.UTC(2026, 0, 1);
    const logs = [0, 50, 100, 500, 1000, 10000].map((ms) => ({
      timestamp: new Date(start + ms).toISOString(),
      "cpu/utilization": 1,
    }));

    const { rows, xColumn } = processRunData(logs, "run-1", 0, "time", true, false);

    expect(xColumn).toBe("time");
    expect(rows.map((r) => r.time)).toEqual([0, 0.05, 0.1, 0.5, 1, 10]);

    const { data } = computeMetricPlotData(rows, "time", "cpu/utilization", null, true);
    expect(data.map((r) => r.time)).toEqual([0.05, 0.1, 0.5, 1, 10]);
  });

  test("preserves raw step and custom x-axis values without colliding step=0 and step=1", () => {
    const logs = [
      { step: 0, tokens: 0, loss: 5.0 },
      { step: 1, tokens: 128, loss: 2.0 },
      { step: 100, tokens: 12800, loss: 0.5 },
    ];

    const byStep = processRunData(logs, "run-1", 0, "step", true, false);
    expect(byStep.rows.map((r) => r.step)).toEqual([0, 1, 100]);

    const byTokens = processRunData(logs, "run-1", 0, "tokens", true, false);
    expect(byTokens.xColumn).toBe("tokens");
    expect(byTokens.rows.map((r) => r.tokens)).toEqual([0, 128, 12800]);
  });

  test("excludes hidden non-positive x samples from smoothing and yExtent in log-X mode", () => {
    const logs = [
      { step: 0, loss: 100 },
      { step: 1, loss: 1 },
      { step: 2, loss: 1 },
      { step: 3, loss: 1 },
    ];
    const { rows } = processRunData(logs, "run-1", 3, "step", true, false);
    const { data, yExtent } = computeMetricPlotData(rows, "step", "loss", null, true);

    expect(data.every((r) => r.step > 0)).toBe(true);
    const originals = data.filter((r) => r.data_type === "original");
    const smoothed = data.filter((r) => r.data_type === "smoothed");
    expect(originals.map((r) => r.step)).toEqual([1, 2, 3]);
    expect(smoothed.map((r) => r.loss)).toEqual([1, 1, 1]);
    // Step 0 spike (100) is excluded so yExtent matches visible points.
    expect(yExtent).toEqual([1, 1]);
  });

  test("preserves and smooths all-non-positive-x metrics for linear fallback", () => {
    const logs = [
      { step: -2, warmup_loss: 3.0 },
      { step: -1, warmup_loss: 2.0 },
      { step: 0, warmup_loss: 1.0 },
      { step: 1, train_loss: 0.5 },
    ];
    const { rows } = processRunData(logs, "run-1", 3, "step", true, false);
    const { data, yExtent } = computeMetricPlotData(
      rows,
      "step",
      "warmup_loss",
      null,
      true,
    );

    const originals = data.filter((r) => r.data_type === "original");
    const smoothed = data.filter((r) => r.data_type === "smoothed");
    expect(originals.map((r) => r.step)).toEqual([-2, -1, 0]);
    expect(smoothed).toHaveLength(3);
    expect(smoothed[1].warmup_loss).toBeCloseTo(2.0);
    expect(yExtent).toEqual([1.0, 3.0]);
  });

  test("bridges positive neighbors on xLim zoom without pulling in step=0", () => {
    const logs = [
      { step: 0, loss: 50.0 },
      { step: 1, loss: 4.0 },
      { step: 10, loss: 2.0 },
      { step: 100, loss: 1.0 },
      { step: 1000, loss: 0.5 },
    ];
    const { rows } = processRunData(logs, "run-1", 0, "step", true, false);
    const { data, yExtent } = computeMetricPlotData(rows, "step", "loss", [1, 10], true);

    expect(data.map((r) => r.step)).toEqual([1, 10, 100]);
    expect(yExtent).toEqual([1.0, 4.0]);
  });

  test("preserves full positive extent when xLim is completely non-positive in log-X mode", () => {
    const logs = [
      { step: 0, loss: 50.0 },
      { step: 1, loss: 4.0 },
      { step: 10, loss: 2.0 },
      { step: 100, loss: 1.0 },
    ];
    const { rows } = processRunData(logs, "run-1", 0, "step", true, false);
    const { data, yExtent } = computeMetricPlotData(rows, "step", "loss", [-10, 0], true);

    expect(data.map((r) => r.step)).toEqual([1, 10, 100]);
    expect(yExtent).toEqual([1.0, 4.0]);
  });

  test("drops an entirely non-positive-x run when another run has positive x values", () => {
    const runNonPos = processRunData(
      [
        { step: -1, loss: 10 },
        { step: 0, loss: 8 },
      ],
      "run-nonpos",
      0,
      "step",
      true,
      false,
    ).rows;
    const runPos = processRunData(
      [
        { step: 1, loss: 2.0 },
        { step: 10, loss: 1.0 },
      ],
      "run-pos",
      0,
      "step",
      true,
      false,
    ).rows;
    const { data, yExtent } = computeMetricPlotData(
      [...runNonPos, ...runPos],
      "step",
      "loss",
      null,
      true,
    );

    expect(data.map((r) => r.run)).toEqual(["run-pos", "run-pos"]);
    expect(yExtent).toEqual([1.0, 2.0]);
  });

  test("downsamples in log-x space while preserving raw x values across decades", () => {
    const rows = Array.from({ length: 10000 }, (_, i) => ({
      step: i + 1,
      loss: Math.sin(i / 5) + 2,
      series_key: "run-1",
    }));

    const linearOut = downsample(rows, "step", "loss", "series_key", null, [], false);
    const logOut = downsample(rows, "step", "loss", "series_key", null, [], true);

    // Raw step values are preserved (integers in [1, 10000], not log10 exponents).
    expect(logOut.data.every((r) => Number.isInteger(r.step) && r.step >= 1)).toBe(true);

    // Under linear binning, steps 1..100 collapse into bin 0 (at most 2 points).
    // Under log binning, early decades keep detailed resolution.
    const linearEarly = linearOut.data.filter((r) => r.step <= 100);
    const logDecade1 = logOut.data.filter((r) => r.step >= 1 && r.step <= 10);
    const logDecade2 = logOut.data.filter((r) => r.step > 10 && r.step <= 100);
    const logDecade3 = logOut.data.filter((r) => r.step > 100 && r.step <= 1000);
    const logDecade4 = logOut.data.filter((r) => r.step > 1000 && r.step <= 10000);

    expect(linearEarly.length).toBeLessThanOrEqual(2);
    expect(logDecade1.length).toBeGreaterThanOrEqual(8);
    expect(logDecade2.length).toBeGreaterThanOrEqual(16);
    expect(logDecade3.length).toBeGreaterThanOrEqual(16);
    expect(logDecade4.length).toBeGreaterThanOrEqual(16);
  });

  test("keeps log-x downsampled bins stable as points are appended", () => {
    let previousSteps;
    for (let length = 500; length <= 504; length += 1) {
      const rows = Array.from({ length }, (_, i) => ({
        step: i + 1,
        value: i + 1,
        series_key: "run-1",
      }));
      const result = downsample(
        rows,
        "step",
        "value",
        "series_key",
        null,
        [],
        true,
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
    const { data, yExtent } = computeMetricPlotData(rows, "step", "metric", null, false, true);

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
    const { data, yExtent } = computeMetricPlotData(rows, "step", "delta", null, false, true);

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
    const { data, yExtent } = computeMetricPlotData(rows, "step", "loss", [1, 2], false, true);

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
      false,
      true,
    );

    expect(data.map((r) => r.run)).toEqual(["run-pos", "run-pos"]);
    expect(yExtent).toEqual([0.5, 2.0]);
  });

  test("filters both x<=0 and y<=0 cleanly when logScaleX and logScaleY are both enabled", () => {
    const logs = [
      { step: 0, loss: 100.0 },
      { step: 1, loss: 0 },
      { step: 10, loss: 4.0 },
      { step: 100, loss: 4.0 },
      { step: 1000, loss: 4.0 },
    ];
    const { rows } = processRunData(logs, "run-1", 3, "step", true, true);
    const { data, yExtent } = computeMetricPlotData(
      rows,
      "step",
      "loss",
      null,
      true,
      true,
    );

    const originals = data.filter((r) => r.data_type === "original");
    const smoothed = data.filter((r) => r.data_type === "smoothed");
    expect(originals.map((r) => [r.step, r.loss])).toEqual([
      [10, 4.0],
      [100, 4.0],
      [1000, 4.0],
    ]);
    // Hidden step=0 (100.0) and loss=0 rows do not distort smoothing or yExtent.
    expect(smoothed.map((r) => r.loss)).toEqual([4.0, 4.0, 4.0]);
    expect(yExtent).toEqual([4.0, 4.0]);
  });
});
