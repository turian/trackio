import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, unmount } from "svelte";
import * as vega from "vega";
import * as vegaLite from "vega-lite";
import LinePlot from "./LinePlot.svelte";

const { embedMock } = vi.hoisted(() => ({
  embedMock: vi.fn(),
}));

vi.mock("vega-embed", () => ({
  default: embedMock,
}));

vi.mock("../lib/chartLifecycle.js", async () => {
  const actual = await vi.importActual("../lib/chartLifecycle.js");
  return {
    ...actual,
    observeNearViewport: (_el, cb) => {
      cb(true);
      return () => {};
    },
  };
});

let component;
let target;
let viewsToFinalize = [];

function compileAndRunSpec(spec) {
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
  const view = new vega.View(vega.parse(compiled), { renderer: "none" });
  viewsToFinalize.push(view);
  return { compiled, view, warnings };
}

function getHoveredLines(view) {
  const scene = view.scenegraph().root.items[0];
  const group = scene.items.find((m) => m.name === "hover_line_pathgroup");
  return (group?.items ?? []).map((facetGroup) => {
    const lineItems = facetGroup.items[0]?.items ?? [];
    return {
      datum: lineItems[0]?.datum,
      stroke: lineItems[0]?.stroke,
      strokeDash: lineItems[0]?.strokeDash,
      pointCount: lineItems.length,
    };
  });
}

function getSceneMarkNames(view) {
  return view.scenegraph().root.items[0].items.map((m) => m.name);
}

beforeEach(() => {
  vi.clearAllMocks();
  viewsToFinalize = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("requestAnimationFrame", () => 0);

  embedMock.mockImplementation(async (_el, spec) => {
    const { compiled, view, warnings } = compileAndRunSpec(spec);
    await view.runAsync();
    return { view, spec, compiled, warnings };
  });

  target = document.createElement("div");
  document.body.appendChild(target);
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  for (const v of viewsToFinalize) {
    try {
      v.finalize();
    } catch {
      // ignore if already finalized by viewManager
    }
  }
  viewsToFinalize = [];
  target.remove();
  vi.unstubAllGlobals();
});

describe("LinePlot hover curve z-order", () => {
  it("renders the hovered curve on top of all other curves and restores normal order on unhover", async () => {
    const data = [
      { step: 0, loss: 1.0, series_key: "run-a", run: "run-a" },
      { step: 1, loss: 0.6, series_key: "run-a", run: "run-a" },
      { step: 2, loss: 0.4, series_key: "run-a", run: "run-a" },
      { step: 0, loss: 0.9, series_key: "run-b", run: "run-b" },
      { step: 1, loss: 0.7, series_key: "run-b", run: "run-b" },
      { step: 2, loss: 0.5, series_key: "run-b", run: "run-b" },
      { step: 0, loss: 0.8, series_key: "run-c", run: "run-c" },
      { step: 1, loss: 0.5, series_key: "run-c", run: "run-c" },
      { step: 2, loss: 0.3, series_key: "run-c", run: "run-c" },
    ];

    component = mount(LinePlot, {
      target,
      props: {
        data,
        x: "step",
        y: "loss",
        colorField: "series_key",
        colorDisplayField: "run",
        colorMap: {
          "run-a": "#ef4444",
          "run-b": "#3b82f6",
          "run-c": "#10b981",
        },
        onSelect: vi.fn(),
      },
    });

    await vi.waitFor(() => {
      expect(embedMock).toHaveBeenCalledTimes(1);
    });

    const { view, compiled, warnings } = await embedMock.mock.results[0].value;
    expect(warnings).toEqual([]);

    // Single shared Voronoi mark for both point tooltip and curve z-order.
    const voronoiMarks = compiled.marks.filter((m) => m.name?.includes("voronoi"));
    expect(voronoiMarks.map((m) => m.name)).toEqual(["hover_points_voronoi"]);

    // Non-interactive overlay line layer sits strictly after plot and before hover_points.
    const hoverLineGroupSpec = compiled.marks.find((m) => m.name === "hover_line_pathgroup");
    expect(hoverLineGroupSpec.marks[0].interactive).toBe(false);

    const markNames = getSceneMarkNames(view);
    const plotIdx = markNames.indexOf("plot_pathgroup");
    const hoverLineIdx = markNames.indexOf("hover_line_pathgroup");
    const hoverPointsIdx = markNames.indexOf("hover_points_marks");
    expect(plotIdx).toBeGreaterThanOrEqual(0);
    expect(hoverLineIdx).toBeGreaterThan(plotIdx);
    expect(hoverPointsIdx).toBeGreaterThan(hoverLineIdx);

    // Before hovering, nothing is painted in the top overlay layer.
    expect(getHoveredLines(view)).toEqual([]);

    // Hover the first-drawn curve (run-a, otherwise painted beneath run-b and run-c).
    const fields = view.signal("hover_series_tuple_fields");
    view.signal("hover_series_tuple", {
      unit: "hover_points",
      fields,
      values: ["run-a"],
    });
    await view.runAsync();

    let hovered = getHoveredLines(view);
    expect(hovered).toHaveLength(1);
    expect(hovered[0].datum.series_key).toBe("run-a");
    expect(hovered[0].stroke).toBe("#ef4444");
    expect(hovered[0].pointCount).toBe(3);

    // Switch hover to run-b without rebuilding the view.
    view.signal("hover_series_tuple", {
      unit: "hover_points",
      fields,
      values: ["run-b"],
    });
    await view.runAsync();

    hovered = getHoveredLines(view);
    expect(hovered).toHaveLength(1);
    expect(hovered[0].datum.series_key).toBe("run-b");
    expect(hovered[0].stroke).toBe("#3b82f6");
    expect(hovered[0].pointCount).toBe(3);

    // Incremental data update keeps the top hovered curve in sync without rebuilding the view.
    const updatedData = [
      ...data,
      { step: 3, loss: 0.25, series_key: "run-b", run: "run-b" },
    ];
    view.change("data_plot", vega.changeset().remove(vega.truthy).insert(updatedData));
    await view.runAsync();
    expect(getHoveredLines(view)[0].pointCount).toBe(4);

    // Clearing hover restores normal z-order (0 overlay lines).
    view.signal("hover_series_tuple", null);
    await view.runAsync();
    expect(getHoveredLines(view)).toEqual([]);
    expect(embedMock).toHaveBeenCalledTimes(1);
  });

  it("raises the hovered smoothed curve above all other curves when smoothing is active", async () => {
    const data = [
      { step: 0, loss: 1.2, series_key: "run-a", run: "run-a", data_type: "original" },
      { step: 1, loss: 0.8, series_key: "run-a", run: "run-a", data_type: "original" },
      { step: 0, loss: 1.0, series_key: "run-a", run: "run-a", data_type: "smoothed" },
      { step: 1, loss: 0.9, series_key: "run-a", run: "run-a", data_type: "smoothed" },
      { step: 0, loss: 0.9, series_key: "run-b", run: "run-b", data_type: "original" },
      { step: 1, loss: 0.5, series_key: "run-b", run: "run-b", data_type: "original" },
      { step: 0, loss: 0.85, series_key: "run-b", run: "run-b", data_type: "smoothed" },
      { step: 1, loss: 0.65, series_key: "run-b", run: "run-b", data_type: "smoothed" },
    ];

    component = mount(LinePlot, {
      target,
      props: {
        data,
        x: "step",
        y: "loss",
        colorField: "series_key",
        colorDisplayField: "run",
        colorMap: { "run-a": "#f97316", "run-b": "#06b6d4" },
      },
    });

    await vi.waitFor(() => {
      expect(embedMock).toHaveBeenCalledTimes(1);
    });

    const { view, warnings } = await embedMock.mock.results[0].value;
    expect(warnings).toEqual([]);

    const markNames = getSceneMarkNames(view);
    expect(markNames.indexOf("original_pathgroup")).toBeLessThan(markNames.indexOf("plot_pathgroup"));
    expect(markNames.indexOf("plot_pathgroup")).toBeLessThan(markNames.indexOf("hover_line_pathgroup"));
    expect(markNames.indexOf("hover_line_pathgroup")).toBeLessThan(markNames.indexOf("hover_points_marks"));

    const fields = view.signal("hover_series_tuple_fields");
    view.signal("hover_series_tuple", {
      unit: "hover_points",
      fields,
      values: ["run-a"],
    });
    await view.runAsync();

    const hovered = getHoveredLines(view);
    expect(hovered).toHaveLength(1);
    expect(hovered[0].datum.series_key).toBe("run-a");
    expect(hovered[0].datum.data_type).toBe("smoothed");
    expect(hovered[0].stroke).toBe("#f97316");

    view.signal("hover_series_tuple", null);
    await view.runAsync();
    expect(getHoveredLines(view)).toEqual([]);
  });

  it("raises only the hovered (color, dash) curve on comparison charts and supports dotted field names", async () => {
    const data = [
      { step: 0, value: 40, "run.key": "run-a", run: "run-a", "dev[0]": "gpu0" },
      { step: 1, value: 50, "run.key": "run-a", run: "run-a", "dev[0]": "gpu0" },
      { step: 0, value: 60, "run.key": "run-a", run: "run-a", "dev[0]": "gpu1" },
      { step: 1, value: 70, "run.key": "run-a", run: "run-a", "dev[0]": "gpu1" },
      { step: 0, value: 30, "run.key": "run-b", run: "run-b", "dev[0]": "gpu1" },
      { step: 1, value: 35, "run.key": "run-b", run: "run-b", "dev[0]": "gpu1" },
    ];

    component = mount(LinePlot, {
      target,
      props: {
        data,
        x: "step",
        y: "value",
        colorField: "run.key",
        colorDisplayField: "run",
        dashField: "dev[0]",
        colorMap: { "run-a": "#8b5cf6", "run-b": "#14b8a6" },
      },
    });

    await vi.waitFor(() => {
      expect(embedMock).toHaveBeenCalledTimes(1);
    });

    const { view, compiled, warnings } = await embedMock.mock.results[0].value;
    expect(warnings).toEqual([]);

    // Verify compiled hover_series_tuple reads the synthetic alias fields, not broken escaped keys.
    const tupleSignal = compiled.signals.find((s) => s.name === "hover_series_tuple");
    expect(tupleSignal.on[0].update).toContain("__trackio_hover_color");
    expect(tupleSignal.on[0].update).toContain("__trackio_hover_dash");

    const fields = view.signal("hover_series_tuple_fields");
    view.signal("hover_series_tuple", {
      unit: "hover_points",
      fields,
      values: ["run-a", "gpu1"],
    });
    await view.runAsync();

    const hovered = getHoveredLines(view);
    expect(hovered).toHaveLength(1);
    expect(hovered[0].datum["run.key"]).toBe("run-a");
    expect(hovered[0].datum["dev[0]"]).toBe("gpu1");
    expect(hovered[0].stroke).toBe("#8b5cf6");
    expect(hovered[0].strokeDash).toEqual([12, 4]);
    expect(hovered[0].pointCount).toBe(2);
  });

  it("omits hover_line when neither colorField nor dashField is present", async () => {
    const data = [
      { step: 0, loss: 1.0 },
      { step: 1, loss: 0.5 },
    ];

    component = mount(LinePlot, {
      target,
      props: {
        data,
        x: "step",
        y: "loss",
        colorField: "",
      },
    });

    await vi.waitFor(() => {
      expect(embedMock).toHaveBeenCalledTimes(1);
    });

    const { spec, warnings } = await embedMock.mock.results[0].value;
    expect(warnings).toEqual([]);
    expect(spec.layer.map((l) => l.name)).toEqual(["plot", "hover_points"]);
  });
});
