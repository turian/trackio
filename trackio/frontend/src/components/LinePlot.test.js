import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { SvelteMap } from "svelte/reactivity";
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

function compileAndMountSvgView(el, spec) {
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
  const view = new vega.View(vega.parse(compiled), {
    renderer: "svg",
    container: el,
  });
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

async function hoverVoronoiPoint(container, view, predicate) {
  const svg = container.querySelector("svg");
  const voronoiPaths = [...svg.querySelectorAll(".hover_points_voronoi path")];
  const match = voronoiPaths.find((pathEl) => predicate(pathEl.__data__?.datum?.datum));
  expect(match).toBeDefined();
  match.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
  await view.runAsync();
}

async function unhoverPlot(container, view) {
  const svg = container.querySelector("svg");
  svg.dispatchEvent(new MouseEvent("pointerout", { bubbles: true }));
  await view.runAsync();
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

  embedMock.mockImplementation(async (el, spec) => {
    const { compiled, view, warnings } = compileAndMountSvgView(el, spec);
    await view.runAsync();
    return { view, spec, compiled, warnings, el };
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
  it("brings the hovered curve to front via real pointer events, supports incremental updates, and keeps CSV/rows clean", async () => {
    const initialData = [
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

    const dataBox = new SvelteMap([["data", initialData]]);

    component = mount(LinePlot, {
      target,
      props: {
        get data() {
          return dataBox.get("data");
        },
        x: "step",
        y: "loss",
        colorField: "series_key",
        colorDisplayField: "run",
        colorMap: {
          "run-a": "#ef4444",
          "run-b": "#3b82f6",
          "run-c": "#10b981",
        },
        xLim: [0, 3],
        onSelect: vi.fn(),
      },
    });

    await vi.waitFor(() => {
      expect(embedMock).toHaveBeenCalledTimes(1);
    });

    const { view, compiled, warnings, el } = await embedMock.mock.results[0].value;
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

    // Real pointerover on the first-drawn curve (run-a) brings ONLY run-a to front.
    await hoverVoronoiPoint(el, view, (d) => d?.series_key === "run-a");

    let hovered = getHoveredLines(view);
    expect(hovered).toHaveLength(1);
    expect(hovered[0].datum.series_key).toBe("run-a");
    expect(hovered[0].stroke).toBe("#ef4444");
    expect(hovered[0].pointCount).toBe(3);

    // Switching hover to run-b via real pointerover raises ONLY run-b without rebuilding.
    await hoverVoronoiPoint(el, view, (d) => d?.series_key === "run-b");

    hovered = getHoveredLines(view);
    expect(hovered).toHaveLength(1);
    expect(hovered[0].datum.series_key).toBe("run-b");
    expect(hovered[0].stroke).toBe("#3b82f6");
    expect(hovered[0].pointCount).toBe(3);

    // Real component incremental update (same structural key via fixed xLim) keeps hover_line in sync.
    dataBox.set("data", [
      ...initialData,
      { step: 3, loss: 0.25, series_key: "run-b", run: "run-b" },
    ]);
    flushSync();
    await view.runAsync();
    expect(embedMock).toHaveBeenCalledTimes(1);
    expect(getHoveredLines(view)[0].pointCount).toBe(4);

    // Real pointerout clears hover_line and restores normal z-order.
    await unhoverPlot(el, view);
    expect(getHoveredLines(view)).toEqual([]);
    expect(embedMock).toHaveBeenCalledTimes(1);

    // Caller's data objects remain clean with no synthetic hover keys.
    expect(Object.keys(initialData[0])).toEqual(["step", "loss", "series_key", "run"]);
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

    const { view, warnings, el } = await embedMock.mock.results[0].value;
    expect(warnings).toEqual([]);

    const markNames = getSceneMarkNames(view);
    expect(markNames.indexOf("original_pathgroup")).toBeLessThan(markNames.indexOf("plot_pathgroup"));
    expect(markNames.indexOf("plot_pathgroup")).toBeLessThan(markNames.indexOf("hover_line_pathgroup"));
    expect(markNames.indexOf("hover_line_pathgroup")).toBeLessThan(markNames.indexOf("hover_points_marks"));

    await hoverVoronoiPoint(el, view, (d) => d?.series_key === "run-a");

    const hovered = getHoveredLines(view);
    expect(hovered).toHaveLength(1);
    expect(hovered[0].datum.series_key).toBe("run-a");
    expect(hovered[0].datum.data_type).toBe("smoothed");
    expect(hovered[0].stroke).toBe("#f97316");

    await unhoverPlot(el, view);
    expect(getHoveredLines(view)).toEqual([]);
  });

  it("raises only the hovered (color, dash) curve on comparison charts with dotted/bracketed fields without mutating caller rows or CSV", async () => {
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

    const { view, warnings, el } = await embedMock.mock.results[0].value;
    expect(warnings).toEqual([]);

    // Dispatch a REAL pointerover event onto (run-a, gpu1)'s Voronoi cell.
    await hoverVoronoiPoint(
      el,
      view,
      (d) => d?.["run.key"] === "run-a" && d?.["dev[0]"] === "gpu1",
    );

    const hovered = getHoveredLines(view);
    expect(hovered).toHaveLength(1);
    expect(hovered[0].datum["run.key"]).toBe("run-a");
    expect(hovered[0].datum["dev[0]"]).toBe("gpu1");
    expect(hovered[0].stroke).toBe("#8b5cf6");
    expect(hovered[0].strokeDash).toEqual([12, 4]);
    expect(hovered[0].pointCount).toBe(2);

    // Caller's row objects must NOT be polluted with synthetic alias keys.
    expect(Object.keys(data[0])).toEqual(["step", "value", "run.key", "run", "dev[0]"]);

    // Verify CSV download header contains no synthetic __trackio_hover_* columns.
    const OriginalBlob = globalThis.Blob;
    let capturedCsv = "";
    vi.stubGlobal(
      "Blob",
      class MockBlob extends OriginalBlob {
        constructor(parts, options) {
          super(parts, options);
          capturedCsv = parts.join("");
        }
      },
    );
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:test"),
      revokeObjectURL: vi.fn(),
    });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const csvBtn = target.querySelector('button[aria-label*="CSV"]');
    csvBtn.click();
    clickSpy.mockRestore();

    expect(capturedCsv.split("\n")[0]).toBe("step,value,run.key,run,dev[0]");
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
