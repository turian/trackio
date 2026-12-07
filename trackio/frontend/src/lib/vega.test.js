import { field as vegaField, parse, View } from "vega";
import { compile } from "vega-lite";
import { describe, expect, test } from "vitest";

import {
  escapeVegaField,
  isPositiveNumber,
  preparePlotScales,
  prepareXScale,
  prepareYScale,
  resolveEffectiveXLim,
} from "./vega.js";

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

function collectAxisLabels(root, orient) {
  const labels = [];
  const walk = (node) => {
    if (node.role === "axis") {
      for (const group of node.items || []) {
        if (group.orient === orient) {
          for (const child of group.items || []) {
            if (child.role === "axis-label") {
              for (const item of child.items || []) {
                if (item.text && item.opacity !== 0) labels.push(item.text);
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
  walk(root);
  return labels;
}

async function renderLogYChart(values, yExtent, logScaleY) {
  const rows = values.map((v, i) => ({ step: i * 100, loss: v }));
  const prepared = prepareYScale(rows, "loss", yExtent, logScaleY);
  const spec = {
    $schema: "https://vega.github.io/schema/vega-lite/v5.json",
    width: 360,
    height: 250,
    autosize: { type: "fit", contains: "padding" },
    data: { values: prepared.data },
    mark: "line",
    encoding: {
      x: { field: "step", type: "quantitative" },
      y: {
        field: "loss",
        type: "quantitative",
        ...(prepared.scale ? { scale: prepared.scale } : {}),
        ...(prepared.axis ? { axis: prepared.axis } : {}),
      },
      tooltip: [
        { field: "step", type: "quantitative", title: "step" },
        { field: "loss", type: "quantitative", title: "loss" },
      ],
    },
  };
  const view = new View(parse(compile(spec).spec), { renderer: "none" });
  await view.runAsync();
  const yScale = view.scale("y");
  const yLabels = collectAxisLabels(view.scenegraph().root, "left");
  const domain = yScale.domain();
  const yAtMax = yScale(domain[1]);
  const yAtMin = yScale(domain[0]);
  const yAtMid = yScale(1);
  view.finalize();
  return { prepared, domain, yLabels, yAtMax, yAtMin, yAtMid };
}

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
  const xLabels = collectAxisLabels(view.scenegraph().root, "bottom");
  const domain = xScale.domain();
  const xAtMin = xScale(domain[0]);
  const xAtMax = xScale(domain[1]);
  const xAtMid = xScale(100);
  const invertedMid = xScale.invert((xAtMin + xAtMax) / 2);
  view.finalize();
  return { prepared, domain, xLabels, xAtMin, xAtMax, xAtMid, invertedMid };
}

describe("prepareYScale", () => {
  test("uses a native Vega-Lite log scale with un-logged ticks for positive values", async () => {
    const { prepared, domain, yLabels, yAtMax, yAtMin, yAtMid } =
      await renderLogYChart([7.0, 3.5, 1.4, 0.52], [0.52, 7.0], true);

    expect(prepared.useLogY).toBe(true);
    expect(prepared.scale).toEqual({ type: "log", domain: [0.52, 7.0] });
    expect(domain).toEqual([0.52, 7.0]);
    expect(yLabels.every((label) => Number(label) > 0)).toBe(true);
    expect(yLabels).toContain("1");
    expect(yLabels).toContain("5");
    // Logarithmic positioning places 1 closer to 0.52 than to 7.0.
    const ratio = (yAtMid - yAtMax) / (yAtMin - yAtMax);
    const expectedRatio =
      (Math.log10(7.0) - Math.log10(1)) / (Math.log10(7.0) - Math.log10(0.52));
    expect(ratio).toBeCloseTo(expectedRatio, 2);
  });

  test("renders readable ticks on narrow sub-decade positive ranges", async () => {
    const { yLabels } = await renderLogYChart([0.9, 0.8, 0.7, 0.6], [0.6, 0.9], true);

    expect(yLabels).toEqual(["0.6", "0.7", "0.8", "0.9"]);

    const narrowSmall = await renderLogYChart(
      [0.089, 0.085, 0.081],
      [0.081, 0.089],
      true,
    );
    expect(narrowSmall.domain).toEqual([0.081, 0.089]);
    expect(narrowSmall.yLabels.length).toBeGreaterThanOrEqual(2);
    expect(
      narrowSmall.yLabels.every((label) => {
        const n = Number(label);
        return Number.isFinite(n) && n >= 0.081 && n <= 0.089;
      }),
    ).toBe(true);

    const narrowLarge = await renderLogYChart([88, 84, 80], [80, 88], true);
    expect(narrowLarge.domain).toEqual([80, 88]);
    expect(narrowLarge.yLabels.length).toBeGreaterThanOrEqual(2);
    expect(
      narrowLarge.yLabels.every((label) => {
        const n = Number(label);
        return Number.isFinite(n) && n >= 80 && n <= 88;
      }),
    ).toBe(true);
  });

  test("pads a constant positive domain so Vega-Lite renders surrounding ticks", async () => {
    const { prepared, domain, yLabels } = await renderLogYChart(
      [100, 100, 100],
      [100, 100],
      true,
    );

    expect(prepared.useLogY).toBe(true);
    expect(domain[0]).toBeCloseTo(100 / Math.sqrt(10));
    expect(domain[1]).toBeCloseTo(100 * Math.sqrt(10));
    expect(yLabels).toContain("100");
    expect(yLabels.length).toBeGreaterThan(1);
  });

  test("filters non-positive values and clamps domain to positive bounds when log scale is enabled", () => {
    const rows = [
      { step: 0, loss: -1 },
      { step: 1, loss: 0 },
      { step: 2, loss: 0.5 },
      { step: 3, loss: 5.0 },
    ];
    const prepared = prepareYScale(rows, "loss", [-1, 5.0], true);

    expect(prepared.useLogY).toBe(true);
    expect(prepared.data.map((r) => r.loss)).toEqual([0.5, 5.0]);
    expect(prepared.scale).toEqual({ type: "log", domain: [0.5, 5.0] });
  });

  test("falls back to linear scale without dropping rows when no values are positive", () => {
    const rows = [
      { step: 0, advantage: -2 },
      { step: 1, advantage: -0.5 },
      { step: 2, advantage: 0 },
    ];
    const prepared = prepareYScale(rows, "advantage", [-2, 0], true);

    expect(prepared.useLogY).toBe(false);
    expect(prepared.data).toEqual(rows);
    expect(prepared.scale).toEqual({ domain: [-2, 0] });
  });
});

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

  test("renders readable ticks on narrow sub-decade log zoom ranges like [80, 88] and [0.081, 0.089]", async () => {
    const subDecadeSmall = await renderLogXChart([0.05, 0.1, 0.5, 0.9], null, true);
    expect(subDecadeSmall.xLabels.length).toBeGreaterThanOrEqual(3);
    expect(subDecadeSmall.xLabels.every((label) => Number(label) > 0)).toBe(true);

    const zoom80 = await renderLogXChart(
      [1, 50, 80, 84, 88, 100],
      [80, 88],
      true,
    );
    expect(zoom80.domain).toEqual([80, 88]);
    expect(zoom80.xLabels.length).toBeGreaterThanOrEqual(2);
    expect(
      zoom80.xLabels.every((label) => {
        const n = Number(label);
        return Number.isFinite(n) && n >= 80 && n <= 88;
      }),
    ).toBe(true);

    const zoomTiny = await renderLogXChart(
      [0.05, 0.081, 0.085, 0.089, 0.1],
      [0.081, 0.089],
      true,
    );
    expect(zoomTiny.domain).toEqual([0.081, 0.089]);
    expect(zoomTiny.xLabels.length).toBeGreaterThanOrEqual(2);
    expect(
      zoomTiny.xLabels.every((label) => {
        const n = Number(label);
        return Number.isFinite(n) && n >= 0.081 && n <= 0.089;
      }),
    ).toBe(true);
  });

  test("pads constant positive X domains safely, including extreme float boundaries", async () => {
    const { prepared, domain, xLabels } = await renderLogXChart([10, 10], null, true);

    expect(prepared.useLogX).toBe(true);
    expect(domain[0]).toBeCloseTo(10 / Math.sqrt(10));
    expect(domain[1]).toBeCloseTo(10 * Math.sqrt(10));
    expect(xLabels).toContain("10");
    expect(xLabels.length).toBeGreaterThan(1);

    const huge = prepareXScale([{ step: 1e308, loss: 1 }], "step", null, true);
    expect(huge.useLogX).toBe(true);
    expect(Number.isFinite(huge.scale.domain[0])).toBe(true);
    expect(Number.isFinite(huge.scale.domain[1])).toBe(true);
    expect(huge.scale.domain[0]).toBeGreaterThan(0);
    expect(huge.scale.domain[0]).toBeLessThan(huge.scale.domain[1]);
    expect(huge.scale.domain[1]).toBe(1e308);

    const tiny = prepareXScale(
      [{ step: Number.MIN_VALUE, loss: 1 }],
      "step",
      null,
      true,
    );
    expect(tiny.useLogX).toBe(true);
    expect(tiny.scale.domain[0]).toBe(Number.MIN_VALUE);
    expect(Number.isFinite(tiny.scale.domain[1])).toBe(true);
    expect(tiny.scale.domain[1]).toBeGreaterThan(tiny.scale.domain[0]);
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

    // Linear zoom [0, 1] where minVal === hi preserves explicit upper bound 1 by padding downward
    const atMinBound = prepareXScale(rows, "step", [0, 1], true);
    expect(atMinBound.scale.type).toBe("log");
    expect(atMinBound.scale.domain[0]).toBeCloseTo(1 / Math.sqrt(10));
    expect(atMinBound.scale.domain[1]).toBe(1);

    // Positive upper bound below min positive data stays strictly positive and preserves hi
    const belowMin = prepareXScale(rows, "step", [0, 0.5], true);
    expect(belowMin.scale.type).toBe("log");
    expect(belowMin.scale.domain[0]).toBeCloseTo(0.5 / Math.sqrt(10));
    expect(belowMin.scale.domain[1]).toBe(0.5);

    // Completely non-positive xLim falls back to positive data extent
    const allNegLim = prepareXScale(rows, "step", [-10, -1], true);
    expect(allNegLim.scale).toEqual({ type: "log", domain: [1, 1000] });
    expect(resolveEffectiveXLim([-10, 0], true)).toBeUndefined();
    expect(resolveEffectiveXLim([-10, 0], false)).toEqual([-10, 0]);
  });
});

describe("preparePlotScales combined logScaleX and logScaleY", () => {
  test("filters rows with x<=0 or y<=0 and produces native log scales on both axes", () => {
    const rows = [
      { step: 0, loss: 5.0 },
      { step: 1, loss: 0 },
      { step: 10, loss: 2.0 },
      { step: 1000, loss: 0.5 },
    ];
    const prepared = preparePlotScales(
      rows,
      "step",
      "loss",
      null,
      [0.5, 2.0],
      true,
      true,
    );

    expect(prepared.x.useLogX).toBe(true);
    expect(prepared.y.useLogY).toBe(true);
    expect(prepared.data).toEqual([
      { step: 10, loss: 2.0 },
      { step: 1000, loss: 0.5 },
    ]);
    expect(prepared.x.scale).toEqual({ type: "log", domain: [10, 1000] });
    expect(prepared.y.scale).toEqual({ type: "log", domain: [0.5, 2.0] });
  });

  test("falls back safely to linear Y when positive X rows have no positive Y values", () => {
    const rows = [
      { step: 0, loss: 5.0 },
      { step: 1, loss: 0 },
      { step: 10, loss: -1.0 },
    ];
    const prepared = preparePlotScales(
      rows,
      "step",
      "loss",
      null,
      [-1.0, 0],
      true,
      true,
    );

    expect(prepared.x.useLogX).toBe(true);
    expect(prepared.y.useLogY).toBe(false);
    expect(prepared.data.map((r) => r.step)).toEqual([1, 10]);
    expect(prepared.x.scale).toEqual({ type: "log", domain: [1, 10] });
    expect(prepared.y.scale).toEqual({ domain: [-1.0, 0] });
  });
});
