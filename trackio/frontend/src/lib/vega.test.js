import { field as vegaField, parse, View } from "vega";
import { compile } from "vega-lite";
import { describe, expect, test } from "vitest";

import { escapeVegaField, isPositiveNumber, prepareXScale } from "./vega.js";

describe("escapeVegaField", () => {
  test("leaves simple field names unchanged", () => {
    expect(escapeVegaField("train_loss")).toBe("train_loss");
  });

  test.each([
    "trainer.compute_loss",
    "metrics[0]",
    "literal\\backslash",
    'say "hi"',
    "it's",
    "profiling/Time taken: GRPOTrainer.compute_loss",
  ])("makes the literal field %s accessible to Vega", (field) => {
    const row = { [field]: 0.25 };

    expect(vegaField(escapeVegaField(field))(row)).toBe(0.25);
  });
});

describe("isPositiveNumber", () => {
  test("accepts only finite strictly positive numbers", () => {
    expect(isPositiveNumber(0.001)).toBe(true);
    expect(isPositiveNumber(1)).toBe(true);
    expect(isPositiveNumber(0)).toBe(false);
    expect(isPositiveNumber(-5)).toBe(false);
    expect(isPositiveNumber(NaN)).toBe(false);
    expect(isPositiveNumber(Infinity)).toBe(false);
    expect(isPositiveNumber("10")).toBe(false);
    expect(isPositiveNumber(null)).toBe(false);
  });
});

async function renderLogXChart(steps, xLim, logScaleX) {
  const rows = steps.map((step, i) => ({ step, loss: 1 / (i + 1) }));
  const prepared = prepareXScale(rows, "step", xLim, logScaleX);
  const spec = {
    $schema: "https://vega.github.io/schema/vega-lite/v5.json",
    width: 360,
    height: 250,
    autosize: { type: "fit", contains: "padding" },
    data: { values: prepared.data },
    mark: { type: "line", clip: true },
    encoding: {
      x: {
        field: "step",
        type: "quantitative",
        scale: prepared.scale,
        ...(prepared.axis ? { axis: prepared.axis } : {}),
      },
      y: { field: "loss", type: "quantitative" },
      tooltip: [
        { field: "step", type: "quantitative", title: "step" },
        { field: "loss", type: "quantitative", title: "loss" },
      ],
    },
  };
  const view = new View(parse(compile(spec).spec), { renderer: "none" });
  await view.runAsync();
  const xScale = view.scale("x");
  const xLabels = [];
  const walk = (node) => {
    if (node.role === "axis") {
      for (const group of node.items || []) {
        if (group.orient === "bottom") {
          for (const child of group.items || []) {
            if (child.role === "axis-label") {
              for (const item of child.items || []) {
                if (item.text && item.opacity !== 0) xLabels.push(item.text);
              }
            }
          }
        }
      }
    }
    for (const item of node.items || []) {
      if (item.items) item.items.forEach(walk);
    }
  };
  walk(view.scenegraph().root);
  const domain = xScale.domain();
  const xAtMin = xScale(domain[0]);
  const xAtMax = xScale(domain[1]);
  const xAtMid = xScale(100);
  const invertedMid = xScale.invert((xAtMin + xAtMax) / 2);
  view.finalize();
  return { prepared, domain, xLabels, xAtMin, xAtMax, xAtMid, invertedMid };
}

describe("prepareXScale", () => {
  test("uses a native Vega-Lite log scale with real un-logged ticks and log pixel spacing", async () => {
    const { prepared, domain, xLabels, xAtMin, xAtMax, xAtMid, invertedMid } =
      await renderLogXChart([1, 10, 100, 1000, 10000], null, true);

    expect(prepared.useLogX).toBe(true);
    expect(prepared.scale).toEqual({ type: "log", domain: [1, 10000] });
    expect(domain).toEqual([1, 10000]);
    const numericLabels = xLabels.map((label) => Number(label.replace(/,/g, "")));
    expect(numericLabels.every((v) => v > 0)).toBe(true);
    expect(numericLabels).toContain(1);
    expect(numericLabels).toContain(100);
    expect(numericLabels).toContain(10000);
    // Logarithmic positioning puts 100 halfway between 1 and 10000.
    const ratio = (xAtMid - xAtMin) / (xAtMax - xAtMin);
    expect(ratio).toBeCloseTo(0.5, 2);
    // Brush inversion on Vega's log scale returns true step value (100), not log10(100) = 2.
    expect(invertedMid).toBeCloseTo(100, 1);
  });

  test("renders readable ticks on sub-decade positive ranges", async () => {
    const { xLabels } = await renderLogXChart([0.05, 0.1, 0.5, 0.9], null, true);

    expect(xLabels.length).toBeGreaterThanOrEqual(3);
    expect(xLabels.every((label) => Number(label) > 0)).toBe(true);
  });

  test("pads a constant positive X domain by half a decade so Vega-Lite renders surrounding ticks", async () => {
    const { prepared, domain, xLabels } = await renderLogXChart([10, 10], null, true);

    expect(prepared.useLogX).toBe(true);
    expect(domain[0]).toBeCloseTo(10 / Math.sqrt(10));
    expect(domain[1]).toBeCloseTo(10 * Math.sqrt(10));
    expect(xLabels).toContain("10");
    expect(xLabels.length).toBeGreaterThan(1);
  });

  test("filters non-positive X values without colliding step=0 with step=1", () => {
    const rows = [
      { step: -1, loss: 5.0 },
      { step: 0, loss: 4.0 },
      { step: 1, loss: 2.0 },
      { step: 100, loss: 0.5 },
    ];
    const prepared = prepareXScale(rows, "step", null, true);

    expect(prepared.useLogX).toBe(true);
    expect(prepared.data.map((r) => r.step)).toEqual([1, 100]);
    expect(prepared.scale).toEqual({ type: "log", domain: [1, 100] });
  });

  test("falls back to linear scale without dropping rows when no X values are positive", () => {
    const rows = [
      { step: -2, loss: 2.0 },
      { step: -1, loss: 1.5 },
      { step: 0, loss: 1.0 },
    ];
    const prepared = prepareXScale(rows, "step", null, true);

    expect(prepared.useLogX).toBe(false);
    expect(prepared.data).toEqual(rows);
    expect(prepared.scale).toEqual({ zero: false, domain: [-2, 0] });
    expect(prepared.axis).toBeUndefined();
  });

  test("respects positive xLim zoom window and clamps non-positive lower xLim bounds", () => {
    const rows = [
      { step: 0, loss: 5.0 },
      { step: 1, loss: 3.0 },
      { step: 10, loss: 2.0 },
      { step: 100, loss: 1.0 },
      { step: 1000, loss: 0.5 },
    ];

    // Strict positive zoom window (narrower than bridging points in rows)
    const zoomed = prepareXScale(rows, "step", [10, 100], true);
    expect(zoomed.scale).toEqual({ type: "log", domain: [10, 100] });

    // Reversed xLim is normalized
    const reversed = prepareXScale(rows, "step", [100, 10], true);
    expect(reversed.scale).toEqual({ type: "log", domain: [10, 100] });

    // Linear zoom starting at 0 clamps lower bound to min positive X
    const fromZero = prepareXScale(rows, "step", [0, 50], true);
    expect(fromZero.scale).toEqual({ type: "log", domain: [1, 50] });

    // Positive upper bound below min positive data stays strictly positive
    const belowMin = prepareXScale(rows, "step", [0, 0.5], true);
    expect(belowMin.scale.type).toBe("log");
    expect(belowMin.scale.domain[0]).toBeCloseTo(0.5 / Math.sqrt(10));
    expect(belowMin.scale.domain[1]).toBe(0.5);

    // Completely non-positive xLim falls back to positive data extent
    const allNegLim = prepareXScale(rows, "step", [-10, -1], true);
    expect(allNegLim.scale).toEqual({ type: "log", domain: [1, 1000] });
  });
});
