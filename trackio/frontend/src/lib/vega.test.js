import * as vega from "vega";
import { field as vegaField } from "vega";
import * as vegaLite from "vega-lite";
import { describe, expect, test } from "vitest";

import {
  HOVER_COLOR_FIELD,
  HOVER_DASH_FIELD,
  buildHoverSeriesConfig,
  escapeVegaField,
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

describe("buildHoverSeriesConfig", () => {
  test("returns empty config when neither color nor dash field is provided", () => {
    expect(buildHoverSeriesConfig()).toEqual({ transforms: [], fields: [] });
  });

  test("builds calculate transforms and selection fields for color and dash fields", () => {
    const config = buildHoverSeriesConfig({
      colorField: "run.key",
      dashField: "device[0]",
    });

    expect(config).toEqual({
      transforms: [
        { calculate: 'datum["run.key"]', as: HOVER_COLOR_FIELD },
        { calculate: 'datum["device[0]"]', as: HOVER_DASH_FIELD },
      ],
      fields: [HOVER_COLOR_FIELD, HOVER_DASH_FIELD],
    });
  });

  test("works cleanly with a native Vega-Lite log Y scale", async () => {
    const data = [
      { step: 0, loss: 10, series_key: "run-a" },
      { step: 1, loss: 1, series_key: "run-a" },
      { step: 0, loss: 5, series_key: "run-b" },
      { step: 1, loss: 0.5, series_key: "run-b" },
    ];
    const hoverSeries = buildHoverSeriesConfig({ colorField: "series_key" });
    const yEnc = {
      field: "loss",
      type: "quantitative",
      scale: { type: "log", domain: [0.5, 10] },
    };
    const xEnc = { field: "step", type: "quantitative" };
    const colorEnc = {
      color: {
        field: "series_key",
        type: "nominal",
        scale: { domain: ["run-a", "run-b"], range: ["#ff0000", "#0000ff"] },
        legend: null,
      },
    };
    const dataSpec = { data: { name: "data_plot", values: data } };
    const spec = {
      $schema: "https://vega.github.io/schema/vega-lite/v5.json",
      width: 300,
      height: 200,
      layer: [
        {
          ...dataSpec,
          mark: { type: "line", clip: true, strokeWidth: 2.25 },
          encoding: { x: xEnc, y: yEnc, ...colorEnc },
          name: "plot",
        },
        {
          ...dataSpec,
          transform: [
            ...hoverSeries.transforms,
            { filter: { param: "hover_series", empty: false } },
          ],
          mark: { type: "line", clip: true, strokeWidth: 2.25, tooltip: null },
          encoding: { x: xEnc, y: yEnc, ...colorEnc },
          name: "hover_line",
        },
        {
          ...dataSpec,
          transform: hoverSeries.transforms,
          mark: { type: "circle", clip: true, size: 60, opacity: 0 },
          encoding: {
            x: xEnc,
            y: yEnc,
            ...colorEnc,
            opacity: {
              condition: { param: "hover", empty: false, value: 1 },
              value: 0,
            },
          },
          params: [
            {
              name: "hover",
              select: { type: "point", on: "pointerover", nearest: true, clear: "pointerout" },
            },
            {
              name: "hover_series",
              select: {
                type: "point",
                fields: hoverSeries.fields,
                on: "pointerover",
                nearest: true,
                clear: "pointerout",
                toggle: false,
              },
            },
          ],
          name: "hover_points",
        },
      ],
    };

    const warnings = [];
    const logger = {
      level: () => {},
      warn: (...args) => warnings.push(args.join(" ")),
      info: () => {},
      debug: () => {},
      error: (...args) => {
        throw new Error(args.join(" "));
      },
    };
    const compiled = vegaLite.compile(spec, { logger }).spec;
    expect(warnings).toEqual([]);

    const view = new vega.View(vega.parse(compiled), { renderer: "none" });
    await view.runAsync();

    const marks = view.scenegraph().root.items[0].items.map((m) => m.name);
    expect(marks.indexOf("plot_pathgroup")).toBeLessThan(marks.indexOf("hover_line_pathgroup"));
    expect(marks.indexOf("hover_line_pathgroup")).toBeLessThan(marks.indexOf("hover_points_marks"));

    const getHoveredSeries = () => {
      const group = view
        .scenegraph()
        .root.items[0].items.find((m) => m.name === "hover_line_pathgroup");
      return (group?.items ?? []).map((g) => ({
        run: g.items[0].items[0].datum.series_key,
        stroke: g.items[0].items[0].stroke,
        points: g.items[0].items.length,
        ys: g.items[0].items.map((p) => p.y),
      }));
    };

    expect(getHoveredSeries()).toEqual([]);

    const fields = view.signal("hover_series_tuple_fields");
    view.signal("hover_series_tuple", {
      unit: "hover_points",
      fields,
      values: ["run-a"],
    });
    await view.runAsync();

    const hovered = getHoveredSeries();
    expect(hovered).toHaveLength(1);
    expect(hovered[0].run).toBe("run-a");
    expect(hovered[0].stroke).toBe("#ff0000");
    expect(hovered[0].points).toBe(2);
    expect(hovered[0].ys.every((y) => Number.isFinite(y))).toBe(true);

    view.signal("hover_series_tuple", null);
    await view.runAsync();
    expect(getHoveredSeries()).toEqual([]);

    view.finalize();
  });
});
