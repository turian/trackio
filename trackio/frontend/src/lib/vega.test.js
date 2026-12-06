import { field as vegaField, parse, View } from "vega";
import { compile } from "vega-lite";
import { describe, expect, test } from "vitest";

import { escapeVegaField, prepareYScale } from "./vega.js";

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
  const yLabels = [];
  const walk = (node) => {
    if (node.role === "axis") {
      for (const group of node.items || []) {
        if (group.orient === "left") {
          for (const child of group.items || []) {
            if (child.role === "axis-label") {
              for (const item of child.items || []) {
                if (item.text && item.opacity !== 0) yLabels.push(item.text);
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
  const domain = yScale.domain();
  const yAtMax = yScale(domain[1]);
  const yAtMin = yScale(domain[0]);
  const yAtMid = yScale(1);
  view.finalize();
  return { prepared, domain, yLabels, yAtMax, yAtMin, yAtMid };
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
